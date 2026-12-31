import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readCodex } from '../plugins/mcpd/recorder/codex.js'
import { loadFixture, outline, pathWhere, recordAll } from './helpers.js'

/** @param {string} name @param {{ content?: boolean }} [settings] */
const record = async (name, settings) => {
  const files = await loadFixture(`codex/${name}`)
  return recordAll(
    readCodex,
    files,
    pathWhere(files, (path) => !(files[path] ?? '').split('\n', 1)[0]?.includes('parent_thread_id')),
    settings,
  )
}

test('records a turn, with the commands of a script under the script', async () => {
  const spans = await record('invoice')
  assert.deepEqual(outline(spans), [
    'codex agent_run ok',
    '  chat gpt-6-astra model_generation ok',
    '  chat gpt-6-astra model_generation ok',
    '  chat gpt-6-astra model_generation ok',
    '  chat gpt-6-astra model_generation ok',
    '  chat gpt-6-astra model_generation ok',
    '  exec tool_call ok',
    '    exec_command tool_call ok',
    '    exec_command tool_call ok',
    '  exec_command tool_call failed',
    '  exec_command tool_call ok',
    '  exec_command tool_call ok',
  ])
  const [root, first] = spans
  assert.match(String(root?.input), /^The invoice total is wrong/)
  assert.match(String(root?.output), /adds up every rental/)
  assert.deepEqual(first?.usage?.input_details, { text: 2_010, cache_read: 8_040, cache_write: 0 })
  assert.equal(first?.usage?.input_tokens, 10_050)
  assert.equal(first?.usage?.output_details?.reasoning, 12)
  assert.equal(spans.find((span) => span.error !== undefined)?.error?.kind, 'exit_code_1')
})

test('hangs a sub-agent under the call that started it', async () => {
  assert.deepEqual(outline(await record('agent')), [
    'codex agent_run ok',
    '  chat gpt-6-astra model_generation ok',
    '  chat gpt-6-astra model_generation ok',
    '  chat gpt-6-astra model_generation ok',
    '  spawn_agent tool_call ok',
    '    late_fees agent_run ok',
    '      chat gpt-6-astra model_generation ok',
    '      chat gpt-6-astra model_generation ok',
    '      exec_command tool_call ok',
    '  wait_agent tool_call ok',
  ])
})

test('marks a turn that the user stopped, and one whose request failed', async () => {
  const spans = await record('cut')
  assert.deepEqual(outline(spans), ['codex agent_run cancelled', 'codex agent_run error'])
  assert.match(spans[1]?.error?.message ?? '', /The stub refuses this request/)
})

test('leaves out every text and path when content is off', async () => {
  for (const name of ['invoice', 'agent', 'cut']) {
    const spans = await record(name, { content: false })
    assert.ok(spans.length > 0)
    const text = JSON.stringify(spans)
    for (const word of ['pedal-hire', 'invoice', 'rental', 'README', 'late', 'slowly', 'stub refuses']) {
      assert.equal(text.includes(word), false, `${name} holds "${word}"`)
    }
  }
})

test('reads the count that older versions wrote after the tools', async () => {
  const path = '/home/dev/sessions/2026/12/30/rollout-s1.jsonl'
  const rows = [
    { type: 'session_meta', payload: { id: 's1', cli_version: '0.100.0', model_provider: 'openai' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
    { type: 'turn_context', payload: { model: 'gpt-5.5' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Hello' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'Hi' }] } },
    {
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 7, output_tokens: 3 } } },
    },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Hi' } },
  ]
  const text = rows
    .map((row, n) => `${JSON.stringify({ timestamp: `2026-12-30T10:00:0${n}.000Z`, ...row })}\n`)
    .join('')
  const spans = await recordAll(readCodex, { [path]: text }, path)
  assert.deepEqual(outline(spans), ['codex agent_run ok', '  chat gpt-5.5 model_generation ok'])
  assert.deepEqual(spans[1]?.usage, { input_tokens: 7, output_tokens: 3, input_details: { text: 7 } })
})
