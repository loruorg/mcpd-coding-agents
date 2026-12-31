import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readClaude } from '../plugins/mcpd/recorder/claude.js'
import { createRecorder } from '../plugins/mcpd/recorder/recorder.js'
import { createHost, loadFixture, outline, pathWhere, recordAll, SETTINGS } from './helpers.js'

/** @param {string} name @param {{ content?: boolean, project?: string }} [settings] */
const record = async (name, settings) => {
  const files = await loadFixture(`claude/${name}`)
  return recordAll(
    readClaude,
    files,
    pathWhere(files, (path) => !path.includes('/subagents/')),
    settings,
  )
}

test('records a turn as an agent with its model calls and tool calls', async () => {
  const spans = await record('invoice')
  assert.deepEqual(outline(spans), [
    'claude-code agent_run ok',
    '  chat claude-opus-5-5 model_generation ok',
    '  Read tool_call ok',
    '  Bash tool_call ok',
    '  chat claude-opus-5-5 model_generation ok',
    '  Bash tool_call failed',
    '  chat claude-opus-5-5 model_generation ok',
    '  Edit tool_call ok',
    '  chat claude-opus-5-5 model_generation ok',
    '  Bash tool_call ok',
    '  chat claude-opus-5-5 model_generation ok',
  ])
  const [root, first] = spans
  assert.equal(root?.input, 'The invoice total is wrong, please fix it')
  assert.match(String(root?.output), /adds up every rental/)
  assert.equal(root?.is_root, true)
  assert.equal(new Set(spans.map((span) => span.trace_id)).size, 1)
  assert.equal(new Set(spans.map((span) => span.span_id)).size, spans.length)
  assert.equal(first?.finish_reason, 'tool_use')
})

test('counts each token of the prompt once, with the cached ones apart', async () => {
  const calls = (await record('invoice')).filter((span) => span.kind === 'model_generation')
  for (const { usage } of calls) {
    // mcpd adds up the price of every count, so two that overlap cost twice.
    const counts = Object.values(usage?.input_details ?? {})
    assert.equal(
      counts.reduce((sum, count) => sum + count, 0),
      usage?.input_tokens,
    )
  }
  assert.equal(calls[0]?.usage?.input_details?.cache_read, 18_000)
  assert.ok((calls[0]?.usage?.input_details?.cache_write_5m ?? 0) > 0)
})

test('starts a model call when the request went out, not when the answer came', async () => {
  const spans = await record('invoice')
  for (const span of spans) {
    assert.ok(span.start_time <= span.end_time, `${span.name} ends before it starts`)
    if (span.kind === 'model_generation') {
      assert.ok(Date.parse(span.end_time) - Date.parse(span.start_time) > 400)
    }
  }
})

test('puts the failed command into the error of its tool call', async () => {
  const failed = (await record('invoice')).find((span) => span.error !== undefined)
  assert.equal(failed?.error?.kind, 'tool_error')
  assert.match(failed?.error?.message ?? '', /Exit code 1/)
})

test('gives the same ids each time, and others in another project', async () => {
  const ids = (await record('invoice')).map((span) => span.span_id)
  assert.deepEqual(
    (await record('invoice')).map((span) => span.span_id),
    ids,
  )
  const others = (await record('invoice', { project: 'other' })).map((span) => span.span_id)
  assert.equal(
    others.some((id) => ids.includes(id)),
    false,
  )
})

test('hangs a sub-agent under the call that started it, also when it ends later', async () => {
  const spans = await record('agent')
  assert.deepEqual(outline(spans), [
    'claude-code agent_run ok',
    '  chat claude-opus-5-5 model_generation ok',
    '  Agent tool_call ok',
    '    general-purpose agent_run ok',
    '      chat claude-opus-5-5 model_generation ok',
    '      Read tool_call ok',
    '      chat claude-opus-5-5 model_generation ok',
    '  chat claude-opus-5-5 model_generation ok',
    'claude-code agent_run ok',
    '  chat claude-opus-5-5 model_generation ok',
  ])
  const woken = spans.filter((span) => span.is_root)[1]
  assert.match(String(woken?.input), /^Agent "Find late fee rules"/)
  assert.equal(woken?.metadata?.['started_by'], 'task-notification')
})

test('waits for the last rows of a sub-agent that is marked as finished', async () => {
  const files = await loadFixture('claude/agent')
  const path = pathWhere(files, (file) => !file.includes('/subagents/'))
  const agent = pathWhere(files, (file) => file.includes('/subagents/') && file.endsWith('.jsonl'))
  const whole = files[agent] ?? ''
  files[agent] = whole.split('\n').slice(0, -2).join('\n')
  const { host, spans, mcpd } = createHost(files)
  mcpd.now = Date.parse('2026-12-30T10:49:50.600Z')
  const recorder = createRecorder(host, readClaude, SETTINGS)
  await recorder.follow('s1', path, true)
  assert.equal((await recorder.record('s1', false)).isSettled, false)
  assert.equal(outline(spans).includes('    general-purpose agent_run ok'), false)
  files[agent] = whole
  assert.deepEqual(await recorder.record('s1', false), { sent: 4, isSettled: true })
  assert.equal(
    spans.find((span) => span.name === 'general-purpose')?.output,
    'Late fees: 5 for each day. The first hour is free.',
  )
})

test('marks a turn that the user stopped, and one whose request failed', async () => {
  const spans = await record('cut')
  assert.deepEqual(outline(spans), [
    'claude-code agent_run cancelled',
    '  chat claude-opus-5-5 model_generation cancelled',
    'claude-code agent_run error',
  ])
  assert.deepEqual(spans.at(-1)?.error, {
    message: 'API Error: 400 The stub refuses this request.',
    kind: 'api_error',
  })
})

test('keeps the total of the cache writes when Claude Code does not split it', async () => {
  const row = answers('Hi')
  const usage = { input_tokens: 1, cache_creation_input_tokens: 5, output_tokens: 2 }
  const spans = await recordRows([
    says('Hello', { promptId: 'p1' }),
    { ...row, message: { ...row.message, usage } },
  ])
  assert.deepEqual(spans[1]?.usage?.input_details, { text: 1, cache_write: 5 })
})

test('says who denied a tool call', async () => {
  const denied = (await record('denied')).find((span) => span.name === 'Bash')
  assert.equal(denied?.status, 'ok', 'a refusal does not fail the turn')
  assert.match(denied?.error?.kind ?? '', /^denied_by_/)
})

test('leaves out every text and path when content is off', async () => {
  for (const name of ['invoice', 'agent', 'cut', 'denied']) {
    const spans = await record(name, { content: false })
    assert.ok(spans.length > 0)
    const text = JSON.stringify(spans)
    for (const word of [
      'pedal-hire',
      'invoice',
      'rental',
      'README',
      'late fee',
      'slowly',
      'stub refuses',
      'touch',
    ]) {
      assert.equal(text.includes(word), false, `${name} holds "${word}"`)
    }
    assert.equal(
      spans.some((span) => span.input !== undefined || span.output !== undefined),
      false,
    )
  }
})

/** @param {Record<string, unknown>[]} rows */
const recordRows = (rows) => {
  const path = '/home/dev/sessions/s1.jsonl'
  const lines = rows.map((row, index) =>
    JSON.stringify({
      uuid: `row-${index}`,
      timestamp: new Date(Date.parse('2026-12-30T10:00:00Z') + index * 1_000).toISOString(),
      ...row,
    }),
  )
  return recordAll(readClaude, { [path]: `${lines.join('\n')}\n` }, path)
}
/** @param {string} content @param {Record<string, unknown>} [more] */
const says = (content, more) => ({ type: 'user', message: { role: 'user', content }, ...more })
/** @param {string} text @param {string} stop */
const answers = (text, stop = 'end_turn') => ({
  type: 'assistant',
  message: {
    id: `msg-${text}`,
    model: 'claude-opus-5-5',
    role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: stop,
    usage: { input_tokens: 1, output_tokens: 2 },
  },
})

test('leaves out a slash command that asks nothing of the model', async () => {
  const spans = await recordRows([
    says('<command-name>/model</command-name>\n<command-args></command-args>', { promptId: 'p1' }),
    says('<command-name>/review</command-name>\n<command-args>src</command-args>', { promptId: 'p2' }),
    says('Read every file and say what is wrong.', { promptId: 'p2', isMeta: true }),
    answers('All good.'),
  ])
  assert.deepEqual(outline(spans), ['claude-code agent_run ok', '  chat claude-opus-5-5 model_generation ok'])
  assert.equal(spans[0]?.input, '/review src')
})

test('takes a message sent during a turn as part of the turn', async () => {
  const spans = await recordRows([
    says('Begin', { promptId: 'p1' }),
    answers('First', 'tool_use'),
    { type: 'attachment', attachment: { type: 'queued_command', prompt: 'And hurry' } },
    answers('Second'),
  ])
  assert.equal(spans.filter((span) => span.is_root).length, 1)
  assert.deepEqual(spans.at(-1)?.input, [{ role: 'user', content: 'And hurry' }])
})

test('records what Claude does after a Stop hook sent it back to work', async () => {
  const path = '/home/dev/sessions/s1.jsonl'
  const at = '2026-12-30T10:00:00.000Z'
  const first = [says('Begin', { promptId: 'p1' }), answers('Done')]
  const more = [
    says('Stop hook feedback: run the tests', { promptId: 'p1', isMeta: true }),
    answers('Tests pass'),
  ]
  /** @param {Record<string, unknown>[]} rows */
  const lines = (rows) =>
    rows.map((row, n) => `${JSON.stringify({ uuid: `${n}`, timestamp: at, ...row })}\n`).join('')
  const spans = await recordAll(readClaude, { [path]: lines(more) }, path)
  assert.equal(outline(spans)[0], 'claude-code agent_run ok')
  assert.equal((await recordAll(readClaude, { [path]: lines([...first, ...more]) }, path)).length, 3)
})

test('records a compaction with its size before and after', async () => {
  const spans = await recordRows([
    says('Begin', { promptId: 'p1' }),
    {
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'auto', preTokens: 180_000, postTokens: 9_000, durationMs: 500 },
    },
    says('The summary', { promptId: 'p1', isCompactSummary: true }),
    answers('Done'),
  ])
  const compaction = spans.find((span) => span.name === 'compaction')
  assert.deepEqual(compaction?.attributes, { trigger: 'auto', tokens_before: 180_000, tokens_after: 9_000 })
})
