import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { outline } from '../helpers.js'
import { startStub } from './stub.js'
import { openTerminal } from './terminal.js'

/**
 * Runs the real Claude Code or Codex, with the plugin installed from this
 * repository, against a stub of the model. Then it reads the runs back from a
 * real mcpd. Usage: MCPD_TEST_ENDPOINT=... node test/e2e/run.js claude|codex
 */

const run = promisify(execFile)
const isWindows = process.platform === 'win32'
/** On Windows, the folder of the .exe must be on the PATH: Node starts no .cmd file. @param {string} name */
const fileOf = (name) => (isWindows ? `${name}.exe` : name)
const REPO = join(import.meta.dirname, '..', '..')
const tool = process.argv[2]
const endpoint = process.env['MCPD_TEST_ENDPOINT']
if ((tool !== 'claude' && tool !== 'codex') || endpoint === undefined) {
  throw new Error('Usage: MCPD_TEST_ENDPOINT=http://localhost:4317 node test/e2e/run.js claude|codex')
}

// The space finds a path that lacks its quotes.
const folder = await realpath(await mkdtemp(join(tmpdir(), 'mcpd e2e-')))
const project = join(folder, 'pedal-hire')
const home = join(folder, 'home')
await mkdir(join(project, 'src'), { recursive: true })
await mkdir(join(project, 'test'))
await mkdir(home)
await writeFile(
  join(project, 'src', 'invoice.js'),
  `/** The amount a customer pays, over all of their rentals. */
export const total = (rentals) => {
  const [first] = rentals
  return first.days * first.rate
}
`,
)
await writeFile(
  join(project, 'test', 'invoice.test.js'),
  `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { total } from '../src/invoice.js'

test('adds up every rental', () => {
  assert.equal(total([{ days: 2, rate: 12 }, { days: 3, rate: 12 }]), 60)
})
`,
)
await writeFile(
  join(project, 'package.json'),
  '{ "name": "pedal-hire", "private": true, "type": "module" }\n',
)
await writeFile(
  join(project, 'README.md'),
  '# Pedal Hire\n\nLate returns cost 5 a day. The first hour is free.\n',
)
await run('git', ['init', '--quiet', project])

const stub = await startStub(project)
const name = `e2e-${tool}-${Date.now()}`
/** Nothing of the machine's own setup may reach the tool. */
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC|CODEX|OPENAI|OTEL|MCPD)/.test(key)),
  ),
  MCPD_ENDPOINT: endpoint,
  MCPD_PROJECT: name,
}

/**
 * A span as mcpd gives it back, with the price it worked out.
 *
 * @typedef {import('../../plugins/mcpd/recorder/types.js').Span & { cost?: { total_cost: number } }} PricedSpan
 */

/** @param {string} path @returns {Promise<{ traces?: { trace_id: string }[], spans?: PricedSpan[] }>} */
const get = async (path) => {
  const response = await fetch(`${endpoint}/v1/api/${path}`)
  if (!response.ok) throw new Error(`${path} answered ${response.status}`)
  return /** @type {{ traces?: { trace_id: string }[], spans?: PricedSpan[] }} */ (await response.json())
}

/**
 * Waits for the run that has this in its prompt, with at least so many spans.
 *
 * @param {string} words
 * @param {number} least
 */
const runWith = async (words, least) => {
  for (let n = 0; n < 60; n += 1) {
    for (const { trace_id: id } of (await get(`traces?project=${name}`)).traces ?? []) {
      const spans = (await get(`traces/${id}?project=${name}`)).spans ?? []
      const root = spans.find((span) => span.is_root)
      if (root !== undefined && String(root.input).includes(words) && spans.length >= least)
        return { root, spans }
    }
    await sleep(1_000)
  }
  for (const { trace_id: id } of (await get(`traces?project=${name}`)).traces ?? []) {
    const spans = (await get(`traces/${id}?project=${name}`)).spans ?? []
    console.error(
      `${String(spans.find((span) => span.is_root)?.input).slice(0, 80)}\n${outline(spans).join('\n')}`,
    )
  }
  console.error(
    (await readdir(home, { recursive: true })).filter((file) => /agent-|rollout-/.test(file)).join('\n'),
  )
  throw new Error(`mcpd has no run with "${words}" and ${least} spans.`)
}

/** @param {{ kind: string, name: string }[]} spans @param {string} kind */
const count = (spans, kind) => spans.filter((span) => span.kind === kind).length

const FIX = 'The invoice total is wrong when a customer has two rentals. Find out why and fix it.'
const FEE = 'What does a late fee cost? Use a sub-agent.'

const claude = async () => {
  const settings = {
    hasCompletedOnboarding: true,
    theme: 'dark',
    projects: { [project.replaceAll(sep, '/')]: { hasTrustDialogAccepted: true } },
  }
  await writeFile(join(home, '.claude.json'), JSON.stringify(settings))
  Object.assign(env, {
    // Windows programs that come from Unix set HOME to a folder that Claude Code does not use.
    HOME: isWindows ? project : home,
    USERPROFILE: home,
    ANTHROPIC_BASE_URL: stub.url,
    ANTHROPIC_AUTH_TOKEN: 'stub',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
  })
  await run(fileOf('claude'), ['plugin', 'marketplace', 'add', REPO], { env })
  await run(fileOf('claude'), ['plugin', 'install', 'mcpd@mcpd'], { env })
  const settled = ['--model', 'claude-sonnet-5-5', '--permission-mode', 'acceptEdits']
  const args = [...settled, '--allowedTools', 'Bash(node --test)', 'Bash(cat:*)']
  const terminal = openTerminal(fileOf('claude'), args, { cwd: project, env })
  const say = async (/** @type {string} */ words) => {
    terminal.press(words)
    await sleep(500)
    terminal.press('\r')
  }
  try {
    await terminal.see('accept edits on')
    await sleep(1_000)
    await say(FIX)
    await runWith('invoice total', 11)
    await say(FEE)
    await runWith('late fee', 8)
    await say('Please answer slowly.')
    // On Windows, Claude Code shows no words before the answer is complete.
    for (let n = 0; n < 60 && !stub.isTalking(); n += 1) await sleep(1_000)
    await sleep(1_000)
    // The first press can close the pane with the changed files.
    for (let n = 0; n < 5 && !terminal.read().includes('Interrupted'); n += 1) {
      terminal.press('\x1b')
      await sleep(1_500)
    }
    await terminal.see('Interrupted')
    await runWith('slowly', 1)
  } catch (error) {
    console.error(terminal.read())
    throw error
  } finally {
    await terminal.close()
  }
}

const codex = async () => {
  Object.assign(env, { CODEX_HOME: home, STUB_KEY: 'stub' })
  await writeFile(
    join(home, 'config.toml'),
    `model = "gpt-6-astra"
model_provider = "stub"
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.stub]
name = "Stub"
base_url = "${stub.url}/v1"
wire_api = "responses"
env_key = "STUB_KEY"
[projects.${JSON.stringify(project)}]
trust_level = "trusted"
`,
  )
  await run(fileOf('codex'), ['plugin', 'marketplace', 'add', REPO], { env })
  await run(fileOf('codex'), ['plugin', 'add', 'mcpd@mcpd'], { env })
  for (const words of [FIX, FEE]) {
    // Nobody is there to review the hooks, and they are this repository's own.
    const args = ['exec', '--dangerously-bypass-hook-trust', words]
    const child = spawn(fileOf('codex'), args, { cwd: project, env, stdio: ['ignore', 'inherit', 'inherit'] })
    assert.deepEqual(await once(child, 'exit'), [0, null])
  }
}

try {
  await (tool === 'claude' ? claude() : codex())
  const fix = await runWith('invoice total', 11)
  assert.equal(fix.root.status, 'ok')
  assert.equal(count(fix.spans, 'model_generation'), 5)
  assert.equal(fix.spans.filter((span) => span.error?.message.includes('adds up every rental')).length, 1)
  for (const span of fix.spans.filter(({ kind }) => kind === 'model_generation')) {
    assert.ok((span.usage?.input_details?.cache_read ?? 0) >= 8_000)
    assert.ok((span.cost?.total_cost ?? 0) > 0)
    assert.ok(
      Date.parse(span.end_time) - Date.parse(span.start_time) >= 150,
      'a model call takes its real time',
    )
  }
  const fee = await runWith('late fee', 8)
  const helper = fee.spans.find((span) => span.kind === 'agent_run' && !span.is_root)
  const caller = fee.spans.find((span) => span.span_id === helper?.parent_span_id)
  assert.match(caller?.name ?? '', /^(Agent|spawn_agent)$/)
  assert.ok(fee.spans.some((span) => span.parent_span_id === helper?.span_id && span.kind === 'tool_call'))
  if (tool === 'claude') assert.equal((await runWith('slowly', 1)).root.status, 'cancelled')
  const { stdout } = await run(fileOf(tool), ['--version'], { env })
  console.log(`${stdout.trim()}: every run is in mcpd as expected.`)
} finally {
  stub.close()
}
