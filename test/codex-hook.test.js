import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { text } from 'node:stream/consumers'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = join(import.meta.dirname, '..', 'plugins', 'mcpd')
const ROLLOUT = join(
  import.meta.dirname,
  'fixtures/codex/invoice/2026/12/30',
  'rollout-2026-12-30T20-28-59-01a2c7c8-8ce8-76f3-958b-9d2ef104a719.jsonl',
)

const isWindows = process.platform === 'win32'

/** The command that `hooks.json` names for this system. @type {[string, string[]]} */
const HOOK = isWindows ? ['node', [join(ROOT, 'codex', 'hook.js')]] : ['sh', [join(ROOT, 'codex', 'hook.sh')]]

/** What a program needs to start at all. Node opens no socket on Windows without the system folder. */
const SYSTEM = { PATH: process.env['PATH'], ...(isWindows && { SystemRoot: process.env['SystemRoot'] }) }

let home = ''
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'mcpd-codex-'))
})
after(() => rm(home, { recursive: true, force: true }))

/**
 * Runs the hook as Codex does.
 *
 * @param {string} name a folder of its own for this test
 * @param {Record<string, unknown>} event
 * @param {Record<string, string>} [env]
 */
const runHook = async (name, event, env = {}) => {
  const data = join(home, name)
  await mkdir(data, { recursive: true })
  const child = spawn(...HOOK, {
    env: { ...SYSTEM, PLUGIN_ROOT: ROOT, PLUGIN_DATA: data, CODEX_HOME: data, ...env },
  })
  child.stdin.end(JSON.stringify({ session_id: 's1', transcript_path: ROLLOUT, ...event }))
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

test('hands the turn to a process of its own, which reads the settings file', async () => {
  /** @type {{ key: string | undefined, spans: { correlation: { project: string } }[] }[]} */
  const got = []
  const server = createServer(async (request, response) => {
    got.push({ key: request.headers.authorization, ...JSON.parse(await text(request)) })
    response.end('{"accepted":1,"rejected":0,"duplicate":0}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  await mkdir(join(home, 'works'), { recursive: true })
  await writeFile(
    join(home, 'works', 'mcpd.json'),
    JSON.stringify({ endpoint: `http://127.0.0.1:${address.port}`, api_key: 'k', project: 'bikes' }),
  )
  assert.equal(await runHook('works', { hook_event_name: 'SessionStart', source: 'startup' }), '')
  await until(() =>
    readFile(join(home, 'works', 'sessions', 's1.json')).then(
      () => true,
      () => false,
    ),
  )
  assert.equal(await runHook('works', { hook_event_name: 'Stop' }), '')
  await until(() => got.length > 0)
  server.close()
  assert.equal(got[0]?.key, 'Bearer k')
  assert.equal(got[0]?.spans.length, 12)
  assert.equal(got[0]?.spans[0]?.correlation.project, 'bikes')
})

test('tells once in a session that mcpd cannot be reached', async () => {
  const env = { MCPD_ENDPOINT: 'http://127.0.0.1:9' }
  await runHook('dead', { hook_event_name: 'SessionStart', source: 'startup' }, env)
  await until(() =>
    readFile(join(home, 'dead', 'sessions', 's1.json')).then(
      () => true,
      () => false,
    ),
  )
  await runHook('dead', { hook_event_name: 'Stop' }, env)
  await until(() =>
    readFile(join(home, 'dead', 'notice.json')).then(
      () => true,
      () => false,
    ),
  )
  const told = await runHook('dead', { hook_event_name: 'UserPromptSubmit' }, env)
  assert.match(JSON.parse(told).systemMessage, /^mcpd: cannot reach http:\/\/127\.0\.0\.1:9\./)
  assert.equal(await runHook('dead', { hook_event_name: 'UserPromptSubmit' }, env), '')
})

test('starts nothing for a model request that went well', async () => {
  assert.equal(await runHook('quiet', { hook_event_name: 'PostModelRequest', status: 'completed' }), '')
  await sleep(300)
  await assert.rejects(readFile(join(home, 'quiet', 'sessions', 's1.json')))
})

// On Windows the hook is Node itself, so Codex reports a missing one.
test('says what is missing when there is no Node', { skip: isWindows }, async () => {
  const bin = join(home, 'bin')
  await mkdir(bin)
  await symlink('/bin/cat', join(bin, 'cat'))
  const child = spawn('/bin/sh', [join(ROOT, 'codex', 'hook.sh')], { env: { PATH: bin, PLUGIN_ROOT: ROOT } })
  child.stdin.end('{"hook_event_name":"SessionStart"}')
  assert.match(JSON.parse(await text(child.stdout)).systemMessage, /needs Node\.js 20/)
})
