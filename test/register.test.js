import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHost, loadFixture, outline } from './helpers.js'

/**
 * @typedef {import('claude-code').EngineInterface} EngineInterface
 * @typedef {($: EngineInterface, e: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => unknown} Hook
 */

const SESSION = '9d4cf13a-6fce-4423-95f2-5d4d52442337'
const UNIX = { root: '/work/pedal-hire', env: { HOME: '/home/dev' } }
let copies = 0

/**
 * Loads a fresh copy of the module and stands in for Claude Code.
 *
 * @param {Record<string, string>} files
 * @param {Record<string, string | boolean>} [options]
 * @param {{ root: string, env: Record<string, string> }} [machine]
 */
const start = async (files, options = {}, machine = UNIX) => {
  const world = createHost(files)
  /** @type {Map<string, unknown>} */
  const store = new Map()
  /** @type {string[]} */
  const logs = []
  /** @type {Map<string, Hook>} */
  const hooks = new Map()
  let sessionId = SESSION
  let timers = 0
  let lastCall = performance.now()
  /** @type {EngineInterface} */
  const engine = {
    clock: {
      // The waits are seconds long. A test does not need them.
      after: (ms, fn) => {
        timers += 1
        const timer = setTimeout(() => {
          timers -= 1
          fn()
        }, ms / 100)
        return { cancel: () => clearTimeout(timer) }
      },
    },
    env: {
      get: async (name) => {
        lastCall = performance.now()
        return machine.env[name]
      },
    },
    fs: {
      exists: async (path) => files[path] !== undefined,
      list: async (path) => (await world.host.list(path)).map((name) => ({ name })),
      read: async (path, { offset, length }) => ({
        base64: Buffer.from(await world.host.read(path, offset, length)).toString('base64'),
      }),
      stat: async (path) => {
        const size = await world.host.size(path)
        if (size === undefined) throw new Error('ENOENT')
        return { size }
      },
    },
    http: { fetch: async (url, init) => world.host.post(url, init.headers, init.body) },
    session: { id: async () => sessionId, root: async () => machine.root },
    store: {
      get: async (key) => {
        lastCall = performance.now()
        return store.get(key)
      },
      set: async (key, value) => {
        lastCall = performance.now()
        store.set(key, JSON.parse(JSON.stringify(value)))
      },
      delete: async (key) => store.delete(key),
      keys: async () => [...store.keys()],
    },
    ui: { log: (text) => logs.push(text) },
  }
  copies += 1
  const module = await import(`../plugins/mcpd/hooks/register.js?copy=${copies}`)
  module.register((/** @type {string} */ event, /** @type {Hook} */ hook) => hooks.set(event, hook), options)
  return {
    ...world,
    logs,
    /** @param {string} id */
    switchTo: (id) => {
      sessionId = id
    },
    /** @param {string} event @param {Record<string, unknown>} [e] */
    fire: async (event, e = {}) => {
      const hook = hooks.get(event)
      assert.ok(hook, `no hook on ${event}`)
      const result = {}
      assert.equal(await hook(engine, e, async () => result), result, 'the hook changes nothing')
      // The module works on after the hook returned. Wait until it is quiet.
      while (timers > 0 || performance.now() - lastCall < 100) await sleep(10)
    },
  }
}

const turn = async () => Object.values(await loadFixture('claude/invoice'))[0] ?? ''
const path = `/home/dev/.claude/projects/-work-pedal-hire/${SESSION}.jsonl`

test('records a turn after it ended, and only once', async () => {
  /** @type {Record<string, string>} */
  const files = {}
  const world = await start(files)
  await world.fire('session.start')
  await world.fire('turn.start', { turnId: 't1' })
  files[path] = await turn()
  await world.fire('turn.complete', { turnId: 't1' })
  assert.equal(outline(world.spans).length, 11)
  await world.fire('session.end', { reason: 'prompt_input_exit', sessionId: SESSION })
  assert.equal(world.spans.length, 11)
  assert.deepEqual(world.logs, [])
})

test('records at the end of the session what the turn did not', async () => {
  /** @type {Record<string, string>} */
  const files = {}
  const world = await start(files)
  await world.fire('session.start')
  files[path] = await turn()
  await world.fire('session.end', { reason: 'other', sessionId: SESSION })
  assert.equal(world.spans.length, 11)
})

test('follows the new session after /clear, and finds a file in another folder', async () => {
  /** @type {Record<string, string>} */
  const files = {}
  const world = await start(files)
  await world.fire('session.start')
  world.switchTo('next')
  await world.fire('turn.start', { turnId: 't2' })
  files['/home/dev/.claude/projects/-elsewhere/next.jsonl'] = await turn()
  await world.fire('turn.complete', { turnId: 't2' })
  assert.equal(world.spans[0]?.correlation.session_id, 'next')
})

test('finds the file on Windows, also when HOME is another folder', async () => {
  const env = { OS: 'Windows_NT', HOME: 'H:\\unix', USERPROFILE: 'C:\\Users\\Zoë Bell' }
  const file = `${env.USERPROFILE}/.claude/projects/C--work-pedal-hire/${SESSION}.jsonl`
  /** @type {Record<string, string>} */
  const files = {}
  const world = await start(files, {}, { root: 'C:\\work\\pedal-hire', env })
  await world.fire('session.start')
  files[file] = await turn()
  await world.fire('turn.complete', { turnId: 't1' })
  assert.equal(world.spans.length, 11)
})

test('says once what is wrong, and goes on', async () => {
  const files = { [path]: '' }
  const world = await start(files, { endpoint: 'http://wrong', content: false })
  world.mcpd.answer = () => ({ status: 401, text: '' })
  await world.fire('session.start')
  files[path] = await turn()
  await world.fire('turn.complete', { turnId: 't1' })
  await world.fire('turn.complete', { turnId: 't2' })
  assert.deepEqual(world.logs, [
    'http://wrong refused the key (401). Set an ingest key of this mcpd. Turns wait in the session file.',
  ])
})
