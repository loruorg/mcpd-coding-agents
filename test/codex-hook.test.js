import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { text } from 'node:stream/consumers'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = join(import.meta.dirname, '..', 'plugins', 'mcpd')
/** A session with a sub-agent, which has a file of its own. */
const SESSIONS = join(import.meta.dirname, 'fixtures', 'codex', 'agent')
const ROLLOUT = 'rollout-2026-12-30T20-30-06-01a2c7c9-94a2-7150-8fab-001d63dda387.jsonl'

const isWindows = process.platform === 'win32'

const { hooks } = JSON.parse(await readFile(join(ROOT, 'codex', 'hooks.json'), 'utf8'))
const [{ command, commandWindows }] = hooks.Stop[0].hooks

/**
 * The shells that Codex can run the command in. On Windows it is the shell of
 * the session, or cmd when Codex does not know one.
 *
 * @type {{ name: string, file: string, args: string[], windowsVerbatimArguments?: true }[]}
 */
const SHELLS = isWindows
  ? [
      { name: 'PowerShell', file: 'powershell.exe', args: ['-NoProfile', '-Command', commandWindows] },
      {
        name: 'cmd',
        file: 'cmd.exe',
        args: ['/C', `"${commandWindows}"`],
        windowsVerbatimArguments: true,
      },
    ]
  : [{ name: 'sh', file: 'sh', args: ['-c', command] }]

/** What a program needs to start at all. Without the last two, PowerShell finds no program and Node no socket. */
const SYSTEM = {
  PATH: process.env['PATH'],
  ...(isWindows && { PATHEXT: process.env['PATHEXT'], SystemRoot: process.env['SystemRoot'] }),
}

let home = ''
/** Both are in a folder with a space and an accent, as in the home folder of many people. */
let plugin = ''
let rollout = ''
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'mcpd-codex-'))
  plugin = join(home, 'Zoë Bell', 'plugin')
  rollout = join(home, 'Zoë Bell', 'sessions', '2026', '12', '30', ROLLOUT)
  await cp(ROOT, plugin, { recursive: true })
  await cp(SESSIONS, join(home, 'Zoë Bell', 'sessions'), { recursive: true })
})
after(() => rm(home, { recursive: true, force: true }))

/**
 * Runs the hook as Codex does.
 *
 * @param {(typeof SHELLS)[number]} shell
 * @param {string} name a folder of its own for this test
 * @param {Record<string, unknown>} event
 * @param {Record<string, string>} [env]
 */
const runHook = async ({ file, args, ...options }, name, event, env = {}) => {
  const data = join(home, name)
  await mkdir(data, { recursive: true })
  const child = spawn(file, args, {
    ...options,
    env: { ...SYSTEM, PLUGIN_ROOT: plugin, PLUGIN_DATA: data, CODEX_HOME: data, ...env },
  })
  child.stdin.end(JSON.stringify({ session_id: 's1', transcript_path: rollout, ...event }))
  const [output] = await Promise.all([text(child.stdout), once(child, 'exit')])
  return output
}

/** @param {() => Promise<boolean> | boolean} isDone */
const until = async (isDone) => {
  for (let n = 0; n < 100; n += 1) {
    if (await isDone()) return
    await sleep(100)
  }
  throw new Error('It did not happen in ten seconds.')
}

for (const shell of SHELLS) {
  test(`${shell.name}: hands the turn to a process of its own, which reads the settings file`, async (t) => {
    const name = `works-${shell.name}`
    /** @type {{ key: string | undefined, spans: { kind: string, correlation: { project: string } }[] }[]} */
    const got = []
    const server = createServer(async (request, response) => {
      got.push({ key: request.headers.authorization, ...JSON.parse(await text(request)) })
      response.end('{"accepted":1,"rejected":0,"duplicate":0}')
    })
    server.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    await mkdir(join(home, name), { recursive: true })
    await writeFile(
      join(home, name, 'mcpd.json'),
      JSON.stringify({ endpoint: `http://127.0.0.1:${address.port}`, api_key: 'k', project: 'bikes' }),
    )
    assert.equal(await runHook(shell, name, { hook_event_name: 'SessionStart', source: 'startup' }), '')
    await until(() =>
      readFile(join(home, name, 'sessions', 's1.json')).then(
        () => true,
        () => false,
      ),
    )
    assert.equal(await runHook(shell, name, { hook_event_name: 'Stop' }), '')
    await until(() => got.length > 0)
    assert.equal(got[0]?.key, 'Bearer k')
    assert.equal(got[0]?.spans.filter(({ kind }) => kind === 'agent_run').length, 2)
    assert.equal(got[0]?.spans[0]?.correlation.project, 'bikes')
  })

  test(`${shell.name}: tells once in a session that mcpd cannot be reached`, async () => {
    const name = `dead-${shell.name}`
    const env = { MCPD_ENDPOINT: 'http://127.0.0.1:9' }
    await runHook(shell, name, { hook_event_name: 'SessionStart', source: 'startup' }, env)
    await until(() =>
      readFile(join(home, name, 'sessions', 's1.json')).then(
        () => true,
        () => false,
      ),
    )
    await runHook(shell, name, { hook_event_name: 'Stop' }, env)
    await until(() =>
      readFile(join(home, name, 'notice.json')).then(
        () => true,
        () => false,
      ),
    )
    const told = await runHook(shell, name, { hook_event_name: 'UserPromptSubmit' }, env)
    assert.match(JSON.parse(told).systemMessage, /^mcpd: cannot reach http:\/\/127\.0\.0\.1:9\./)
    assert.equal(await runHook(shell, name, { hook_event_name: 'UserPromptSubmit' }, env), '')
  })

  test(`${shell.name}: starts nothing for a model request that went well`, async () => {
    const name = `quiet-${shell.name}`
    assert.equal(await runHook(shell, name, { hook_event_name: 'PostModelRequest', status: 'completed' }), '')
    await sleep(300)
    await assert.rejects(readFile(join(home, name, 'sessions', 's1.json')))
  })
}

// On Windows the hook is Node itself, so Codex reports a missing one.
test('says what is missing when there is no Node', { skip: isWindows }, async () => {
  const bin = join(home, 'bin')
  await mkdir(bin)
  await symlink('/bin/cat', join(bin, 'cat'))
  const child = spawn('/bin/sh', [join(ROOT, 'codex', 'hook.sh')], { env: { PATH: bin, PLUGIN_ROOT: ROOT } })
  child.stdin.end('{"hook_event_name":"SessionStart"}')
  assert.match(JSON.parse(await text(child.stdout)).systemMessage, /needs Node\.js 20/)
})
