import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readClaude } from '../plugins/mcpd/recorder/claude.js'
import { DeliveryError } from '../plugins/mcpd/recorder/client.js'
import { createRecorder } from '../plugins/mcpd/recorder/recorder.js'
import { settingsFrom } from '../plugins/mcpd/recorder/settings.js'
import { createHost, SETTINGS } from './helpers.js'

const PATH = '/home/dev/sessions/s1.jsonl'
const DAY = 24 * 60 * 60 * 1_000

/** @param {Record<string, unknown>} row */
const line = (row) => `${JSON.stringify(row)}\n`
/** @param {number} n */
const asks = (n) =>
  line({
    type: 'user',
    uuid: `ask-${n}`,
    promptId: `p${n}`,
    timestamp: `2026-12-30T10:00:${String(n * 2).padStart(2, '0')}.000Z`,
    message: { role: 'user', content: `Question ${n}` },
  })
/** @param {number} n */
const answers = (n) =>
  line({
    type: 'assistant',
    uuid: `answer-${n}`,
    timestamp: `2026-12-30T10:00:${String(n * 2 + 1).padStart(2, '0')}.000Z`,
    message: {
      id: `msg-${n}`,
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: `Answer ${n} \u{1F6B2}` }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  })

/** @param {Record<string, string>} files */
const setUp = (files) => {
  const world = createHost(files)
  return { ...world, recorder: createRecorder(world.host, readClaude, SETTINGS) }
}

test('sends each turn once, with the key', async () => {
  const { recorder, files, spans, requests } = setUp({ [PATH]: asks(1) + answers(1) })
  await recorder.follow('s1', PATH, true)
  assert.equal((await recorder.record('s1', false)).sent, 2)
  assert.equal((await recorder.record('s1', false)).sent, 0)
  files[PATH] += asks(2) + answers(2)
  assert.equal((await recorder.record('s1', false)).sent, 2)
  assert.deepEqual(
    spans.filter((span) => span.is_root).map((span) => span.input),
    ['Question 1', 'Question 2'],
  )
  assert.equal(requests[0]?.url, 'http://mcpd.test/v1/ingest')
  assert.equal(requests[0]?.headers['authorization'], 'Bearer ingest-key')
})

test('waits for the end of a turn, and for the end of a line', async () => {
  const answer = answers(1)
  const { recorder, files, spans } = setUp({ [PATH]: asks(1) })
  await recorder.follow('s1', PATH, true)
  assert.equal((await recorder.record('s1', false)).sent, 0)
  files[PATH] += answer.slice(0, 60)
  assert.equal((await recorder.record('s1', false)).sent, 0)
  files[PATH] += answer.slice(60)
  assert.equal((await recorder.record('s1', false)).sent, 2)
  assert.equal(spans[0]?.output, 'Answer 1 \u{1F6B2}')
})

test('leaves out what was said before the plugin came', async () => {
  const { recorder, files, spans } = setUp({ [PATH]: asks(1) + answers(1) })
  await recorder.follow('s1', PATH, false)
  files[PATH] += asks(2) + answers(2)
  await recorder.record('s1', false)
  assert.deepEqual(
    spans.filter((span) => span.is_root).map((span) => span.input),
    ['Question 2'],
  )
})

test('counts the turn that is under way when it first sees a session', async () => {
  const { recorder, files, spans } = setUp({ [PATH]: asks(1) + answers(1) + asks(2) })
  await recorder.follow('s1', PATH, false)
  files[PATH] += answers(2)
  await recorder.record('s1', false)
  assert.equal(spans[0]?.input, 'Question 2')
})

test('keeps a turn in the file until mcpd is back', async () => {
  const { recorder, spans, mcpd, host } = setUp({ [PATH]: asks(1) + answers(1) })
  await recorder.follow('s1', PATH, true)
  const works = mcpd.answer
  mcpd.answer = () => {
    throw new Error('ECONNREFUSED')
  }
  await assert.rejects(recorder.record('s1', false), /cannot reach http:\/\/mcpd\.test/)
  assert.equal((await host.loadState('s1'))?.offset, 0)
  for (const status of [401, 403, 429, 503]) {
    mcpd.answer = () => ({ status, text: '' })
    await assert.rejects(recorder.record('s1', false), DeliveryError)
  }
  assert.equal(spans.length, 0)
  mcpd.answer = works
  assert.equal((await recorder.record('s1', false)).sent, 2)
})

test('moves on from a turn that mcpd will never take', async () => {
  const { recorder, files, mcpd } = setUp({ [PATH]: asks(1) + answers(1) })
  await recorder.follow('s1', PATH, true)
  const works = mcpd.answer
  mcpd.answer = () => ({ status: 400, text: 'bad batch' })
  await assert.rejects(recorder.record('s1', false), /answered 400: bad batch/)
  mcpd.answer = () => ({ status: 200, text: '{"rejected":1,"errors":[{"message":"over the plan"}]}' })
  files[PATH] += asks(2) + answers(2)
  await assert.rejects(recorder.record('s1', false), /over the plan/)
  mcpd.answer = works
  files[PATH] += asks(3) + answers(3)
  assert.equal((await recorder.record('s1', false)).sent, 2)
})

test('records a turn that was cut off when the session is over', async () => {
  const { recorder, spans } = setUp({ [PATH]: asks(1) + answers(1).replace('end_turn', 'tool_use') })
  await recorder.follow('s1', PATH, true)
  assert.equal((await recorder.record('s1', true)).sent, 2)
  assert.equal(spans[0]?.status, 'cancelled')
})

test('catches up on other sessions, and forgets the ones that are over', async () => {
  const { recorder, spans, mcpd, host, files } = setUp({ [PATH]: asks(1) + answers(1) + asks(2) })
  await recorder.follow('s1', PATH, true)
  await recorder.catchUp('s2')
  assert.equal(spans.length, 0, 'another terminal may be about to record it')
  mcpd.now += 2 * 60 * 1_000
  assert.equal(await recorder.catchUp('s2'), 2)
  files[PATH] += answers(2).replace('end_turn', 'tool_use')
  mcpd.now += 2 * DAY
  await recorder.catchUp('s2')
  assert.equal(spans.at(-2)?.status, 'cancelled')
  assert.deepEqual(await host.listStates(), [])
})

test('splits a long turn into requests of a size that mcpd takes', async () => {
  const text = 'x'.repeat(50_000)
  const long = Array.from({ length: 80 }, (_, n) =>
    answers(n + 1)
      .replace('end_turn', n === 79 ? 'end_turn' : 'tool_use')
      .replace(`Answer ${n + 1}`, text),
  )
  const { recorder, requests, spans } = setUp({ [PATH]: asks(1) + long.join('') })
  await recorder.follow('s1', PATH, true)
  await recorder.record('s1', false)
  assert.ok(requests.length > 1)
  assert.equal(spans.length, 81)
})

test('sends a step without its texts when it is too large for a request', async () => {
  const blocks = Array.from({ length: 70 }, () => ({ type: 'text', text: 'x'.repeat(50_000) }))
  const huge = answers(1).replace(/"content":\[.*?\]/, () => `"content":${JSON.stringify(blocks)}`)
  const { recorder, spans } = setUp({ [PATH]: asks(1) + huge })
  await recorder.follow('s1', PATH, true)
  await recorder.record('s1', false)
  const call = spans.find((span) => span.kind === 'model_generation')
  assert.equal(call?.output, undefined)
  assert.match(String(call?.metadata?.['left_out']), /^input and output, \d+ characters$/)
  assert.ok(call?.usage !== undefined)
})

test('takes the settings of the plugin before those of the environment', () => {
  const env = { MCPD_ENDPOINT: 'http://env', MCPD_API_KEY: 'env-key', MCPD_PROJECT: 'env-project' }
  assert.deepEqual(settingsFrom({ env: {} }), {
    endpoint: 'http://localhost:4317',
    apiKey: undefined,
    project: 'default',
    content: true,
  })
  assert.equal(settingsFrom({ env }).endpoint, 'http://env')
  const own = settingsFrom({ endpoint: ' http://own ', apiKey: '', project: 'own', content: false, env })
  assert.deepEqual(own, { endpoint: 'http://own', apiKey: 'env-key', project: 'own', content: false })
})
