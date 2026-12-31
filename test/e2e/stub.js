import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * Stands in for the Anthropic Messages API and the OpenAI Responses API. It
 * answers from a script, so the real tools run without a model and without cost.
 *
 * @typedef {import('../../plugins/mcpd/recorder/types.js').JsonObject} JsonObject
 * @typedef {{ say?: string, run?: string[], edit?: true, agent?: string, script?: string, wait?: true, slow?: true }} Step
 */

const BROKEN = 'const [first] = rentals\n  return first.days * first.rate'
const FIXED = 'return rentals.reduce((sum, rental) => sum + rental.days * rental.rate, 0)'
const TASK = 'SUBTASK: read README.md and list the rules for late fees.'

/** What the model does, by a word in the prompt. @type {{ word: RegExp, steps: Step[] }[]} */
const PLANS = [
  {
    word: /<task-notification>|FINAL_ANSWER/,
    steps: [{ say: 'The sub-agent is back. A late return costs 5 a day.' }],
  },
  {
    word: /SUBTASK/,
    steps: [{ run: ['cat README.md'] }, { say: 'Late fees: 5 a day. The first hour is free.' }],
  },
  {
    word: /late fee/,
    steps: [
      { say: 'I give the search to a sub-agent.', agent: TASK },
      { wait: true },
      { say: 'A late return costs 5 a day, and the first hour is free.' },
    ],
  },
  {
    word: /invoice/,
    steps: [
      {
        say: 'I will read the invoice code and its test.',
        run: ['cat src/invoice.js', 'cat test/invoice.test.js'],
      },
      { say: 'The total uses the first rental only. I run the test to confirm it.', run: ['node --test'] },
      { say: 'The test fails with 24 in place of 60. I sum every rental.', edit: true },
      { run: ['node --test'] },
      { say: 'The invoice counted the first rental and ignored the others. It now adds up every rental.' },
    ],
  },
  { word: /slowly/, steps: [{ say: 'word '.repeat(300), slow: true }] },
]

/**
 * @param {string} prompt
 * @param {number} done how many steps of this turn are behind us
 * @param {boolean} canWait Codex has a tool that waits for a sub-agent
 * @returns {Step}
 */
const stepFor = (prompt, done, canWait) => {
  const plan = PLANS.find(({ word }) => word.test(prompt))?.steps ?? [{ say: 'Hello from the stub.' }]
  const steps = plan.filter((step) => canWait || !step.wait)
  return steps[Math.min(done, steps.length - 1)] ?? {}
}

/** @param {unknown} content @returns {string} */
const wordsOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
      : ''

/** @param {import('node:http').ServerResponse} response */
const streamTo = (response) => {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  /** @param {string} type @param {Record<string, unknown>} data */
  return (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
}

let count = 0
let isTalking = false

/**
 * @param {{ model: string, tools?: unknown[], messages: { role: string, content: unknown }[] }} request
 * @param {import('node:http').ServerResponse} response
 * @param {string} project
 */
const answerAnthropic = async (request, response, project) => {
  const { messages } = request
  const isResult = (/** @type {unknown} */ content) =>
    Array.isArray(content) && content.some((block) => block.type === 'tool_result')
  const last = messages.findLastIndex(({ role, content }) => role === 'user' && !isResult(content))
  const done = messages.slice(last + 1).filter(({ role }) => role === 'assistant').length
  // Requests without tools are for a title or a check.
  const step = request.tools?.length
    ? stepFor(wordsOf(messages[last]?.content), done, false)
    : { say: 'Pedal Hire' }
  count += 1
  /** @type {{ name: string, input: Record<string, string> }[]} */
  const tools = (step.run ?? []).map((command) => ({
    name: 'Bash',
    input: { command, description: 'Run it' },
  }))
  if (step.edit) {
    tools.push({
      name: 'Edit',
      input: { file_path: `${project}/src/invoice.js`, old_string: BROKEN, new_string: FIXED },
    })
  }
  if (step.agent) {
    const input = { description: 'Find late fee rules', prompt: step.agent, subagent_type: 'general-purpose' }
    tools.push({ name: 'Agent', input })
  }
  const send = streamTo(response)
  const usage = {
    input_tokens: 12,
    cache_creation_input_tokens: 900,
    cache_read_input_tokens: 18_000 + done * 900,
    output_tokens: 1,
    cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 0 },
  }
  const message = {
    id: `msg_${count}_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: request.model,
  }
  await sleep(200)
  send('message_start', {
    message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage },
  })
  let index = 0
  if (step.say) {
    send('content_block_start', { index, content_block: { type: 'text', text: '' } })
    if (step.slow) isTalking = true
    for (const word of step.say.split(/(?<=\s)/)) {
      if (response.destroyed) return
      send('content_block_delta', { index, delta: { type: 'text_delta', text: word } })
      await sleep(step.slow ? 100 : 5)
    }
    send('content_block_stop', { index })
    index += 1
  }
  for (const { name, input } of tools) {
    const id = `toolu_${count}_${index}_${Date.now()}`
    send('content_block_start', { index, content_block: { type: 'tool_use', id, name, input: {} } })
    send('content_block_delta', {
      index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
    })
    send('content_block_stop', { index })
    index += 1
  }
  const stop = tools.length > 0 ? 'tool_use' : 'end_turn'
  send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 80 } })
  send('message_stop', {})
  response.end()
}

/**
 * @param {{ model: string, input: { type?: string, role?: string, content?: unknown }[] }} request
 * @param {import('node:http').ServerResponse} response
 */
const answerOpenAI = async (request, response) => {
  const { input } = request
  const last = input.findLastIndex(
    (item) =>
      (item.type === 'agent_message' && !wordsOf(item.content).includes('FINAL_ANSWER')) ||
      (item.role === 'user' && !/^\s*(<environment|<user|# AGENTS)/.test(wordsOf(item.content))),
  )
  const later = input.slice(last + 1)
  const isCall = (/** @type {{ type?: string } | undefined} */ item) => item?.type?.endsWith('_call') === true
  const done = later.filter((item, index) => isCall(item) && !isCall(later[index - 1])).length
  const step = stepFor(JSON.stringify(input[last] ?? ''), done, true)
  count += 1
  /** @type {Record<string, unknown>[]} */
  const output = []
  if (step.say) {
    const content = [{ type: 'output_text', text: step.say, annotations: [] }]
    output.push({ type: 'message', id: `msg_${count}`, role: 'assistant', status: 'completed', content })
  }
  /** @param {string} name @param {Record<string, unknown>} args @param {string} [namespace] */
  const call = (name, args, namespace) => {
    const id = `${count}_${output.length}`
    output.push({
      ...{ type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, status: 'completed', name },
      ...(namespace === undefined ? {} : { namespace }),
      arguments: JSON.stringify(args),
    })
  }
  if (step.run !== undefined && step.run.length > 1) {
    const commands = step.run.map((cmd) => `tools.exec_command(${JSON.stringify({ cmd })})`)
    const script = `for (const { output } of await Promise.all([${commands.join(', ')}])) text(output)`
    const ids = { id: `ct_${count}`, call_id: `call_${count}_script` }
    output.push({ type: 'custom_tool_call', ...ids, status: 'completed', name: 'exec', input: script })
  } else {
    for (const cmd of step.run ?? []) call('exec_command', { cmd })
  }
  if (step.edit) {
    const lines = [
      ...BROKEN.split('\n').map((line, index) => `-${index === 0 ? '  ' : ''}${line}`),
      `+  ${FIXED}`,
    ].join('\n')
    const patch = `*** Begin Patch\n*** Update File: src/invoice.js\n@@\n${lines}\n*** End Patch`
    call('exec_command', { cmd: `apply_patch <<'EOF'\n${patch}\nEOF` })
  }
  if (step.agent)
    call('spawn_agent', { message: step.agent, task_name: 'late_fees', fork_turns: 'none' }, 'collaboration')
  if (step.wait) call('wait_agent', { timeout_ms: 20_000 }, 'collaboration')
  const usage = {
    input_tokens: 9_000 + input.length * 150,
    input_tokens_details: { cached_tokens: 8_000 },
    output_tokens: 80,
    output_tokens_details: { reasoning_tokens: 12 },
    total_tokens: 9_080 + input.length * 150,
  }
  const send = streamTo(response)
  const base = { id: `resp_${count}_${Date.now()}`, object: 'response', model: request.model }
  await sleep(200)
  send('response.created', { response: { ...base, status: 'in_progress', output: [] } })
  for (const [index, item] of output.entries()) {
    send('response.output_item.added', { output_index: index, item })
    send('response.output_item.done', { output_index: index, item })
  }
  send('response.completed', { response: { ...base, status: 'completed', output, usage } })
  response.end()
}

/**
 * @param {string} project the folder that the agent works in
 * @returns {Promise<{ url: string, isTalking: () => boolean, close: () => void }>} `isTalking` tells that
 *   the slow answer has started
 */
export const startStub = async (project) => {
  const server = createServer(async (request, response) => {
    const body = await text(request)
    const path = request.url?.split('?', 1)[0] ?? ''
    if (request.method === 'POST' && path.endsWith('/messages')) {
      await answerAnthropic(JSON.parse(body), response, project)
    } else if (request.method === 'POST' && path.endsWith('/responses')) {
      await answerOpenAI(JSON.parse(body), response)
    } else {
      response.writeHead(404, { 'content-type': 'application/json' }).end('{}')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const address = server.address()
  if (address === null || typeof address !== 'object') throw new Error('The stub has no port.')
  return {
    url: `http://127.0.0.1:${address.port}`,
    isTalking: () => isTalking,
    close: () => server.close(),
  }
}
