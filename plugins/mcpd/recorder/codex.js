import { readAgents } from './agents.js'
import { idOf } from './ids.js'
import { asCount, asObject, asObjects, asString, compact, parseObject } from './json.js'
import { clip, tidy } from './payload.js'
import { earliest, latest } from './times.js'

/**
 * Reads a Codex rollout: one JSON object per line, in the order things
 * happened. `task_started` and `task_complete` mark a turn, and a usage record
 * follows each answer of the model.
 *
 * @typedef {import('./types.js').JsonObject} JsonObject
 * @typedef {import('./types.js').Json} Json
 * @typedef {import('./types.js').Row} Row
 * @typedef {import('./types.js').Span} Span
 * @typedef {import('./types.js').Agents} Agents
 * @typedef {import('./types.js').Context} Context
 * @typedef {{ id: string, rootId: string, rows: JsonObject[], start: number, isEnded: boolean }} Turn
 * @typedef {{ version: string | undefined, provider: string }} Origin
 * @typedef {{ items: JsonObject[], input: Json[], start: string, end: string, usage: JsonObject | undefined,
 *   id: string | undefined, model: string | undefined }} Call
 */

const SERVICE = 'codex'
/** A tool's result is on the tool's own span. The model call shows its start. */
const PREVIEW = 2_000

/** @param {JsonObject} row */
const payloadOf = (row) => asObject(row['payload']) ?? {}

/** @param {JsonObject} row @param {string} type @returns {JsonObject | undefined} */
const eventOf = (row, type) => {
  const payload = payloadOf(row)
  return row['type'] === 'event_msg' && payload['type'] === type ? payload : undefined
}

/** @param {JsonObject} row */
const timeOf = (row) => asString(row['timestamp'])

/** @param {Json | undefined} milliseconds */
const timeFrom = (milliseconds) => {
  const count = asCount(milliseconds)
  return count === undefined ? undefined : new Date(count).toISOString()
}

/** @param {Json | undefined} content @returns {string} */
const textOf = (content) =>
  typeof content === 'string'
    ? content
    : asObjects(content)
        .flatMap((part) => asString(part['text']) ?? [])
        .join('\n')

/** Codex sends its own notes as messages of the user. @param {JsonObject} item */
const isFromUser = (item) => {
  if (item['type'] === 'agent_message') return true
  if (item['type'] !== 'message' || item['role'] !== 'user') return false
  const kinds = asObject(item['internal_chat_message_metadata_passthrough'])?.['content_item_kinds']
  if (Array.isArray(kinds)) return kinds.some((kind) => typeof kind === 'string' && kind.startsWith('user.'))
  return !/^\s*(<|# AGENTS\.md)/.test(textOf(item['content']))
}

/** What the model wrote, as opposed to what it was sent. @param {JsonObject} item */
const isFromModel = (item) => {
  const type = asString(item['type']) ?? ''
  return (
    type === 'reasoning' || type.endsWith('_call') || (type === 'message' && item['role'] === 'assistant')
  )
}

/** @param {JsonObject} item */
const isToolCall = (item) => item['type'] === 'function_call' || item['type'] === 'custom_tool_call'

/** @param {Row[]} rows @returns {Turn[]} */
const splitTurns = (rows) => {
  /** @type {Turn[]} */
  const turns = []
  for (const { value, start } of rows) {
    const started = eventOf(value, 'task_started')
    if (started !== undefined) {
      const id = asString(started['turn_id']) ?? String(start)
      const rootId = asString(started['root_turn_id']) ?? id
      turns.push({ id, rootId, rows: [value], start, isEnded: false })
      continue
    }
    const turn = turns.at(-1)
    if (turn === undefined || turn.isEnded) continue
    turn.rows.push(value)
    turn.isEnded =
      eventOf(value, 'task_complete') !== undefined || eventOf(value, 'turn_aborted') !== undefined
  }
  return turns
}

/** @param {JsonObject | undefined} usage @returns {import('./types.js').TokenUsage | undefined} */
const usageOf = (usage) => {
  if (usage === undefined) return undefined
  const input = asCount(usage['input_tokens'])
  const read = asCount(usage['cached_input_tokens'])
  const write = asCount(usage['cache_write_input_tokens'])
  return compact({
    input_tokens: input,
    output_tokens: asCount(usage['output_tokens']),
    total_tokens: asCount(usage['total_tokens']),
    input_details: compact({
      text: input === undefined ? undefined : Math.max(0, input - (read ?? 0) - (write ?? 0)),
      cache_read: read,
      cache_write: write,
    }),
    output_details: compact({ reasoning: asCount(usage['reasoning_output_tokens']) }),
  })
}

/** @param {JsonObject[]} rows @param {string} started @returns {Call[]} */
const modelCallsOf = (rows, started) => {
  /** @type {Call[]} */
  const calls = []
  /** @type {Call | undefined} */
  let open
  /** @type {Json[]} */
  let input = []
  let since = started
  for (const row of rows) {
    const payload = payloadOf(row)
    const time = timeOf(row) ?? since
    if (row['type'] === 'response_item' && isFromModel(payload)) {
      if (open === undefined) {
        open = {
          items: [],
          input,
          start: since,
          end: time,
          usage: undefined,
          id: undefined,
          model: undefined,
        }
        calls.push(open)
        input = []
      }
      open.items.push(payload)
      open.end = time
    } else if (row['type'] === 'response_item') {
      const isOutput = asString(payload['type'])?.endsWith('_output') === true
      if (isOutput) {
        open = undefined
        input.push({
          role: 'tool',
          tool_call_id: payload['call_id'],
          content: tidy(payload['output'], PREVIEW) ?? '',
        })
      } else if (isFromUser(payload)) {
        open = undefined
        input.push({ role: 'user', content: clip(textOf(payload['content'])) })
      }
      since = time
    } else if (row['type'] === 'token_usage_record') {
      const call = calls.at(-1)
      if (call !== undefined && call.usage === undefined) {
        call.usage = asObject(payload['usage'])
        call.id = asString(payload['response_id'])
        call.model = asString(payload['model'])
        call.end = latest(call.end, open === undefined ? undefined : time) ?? call.end
      }
      open = undefined
    } else {
      // Versions before the usage record have the count here, after the tools.
      const info = asObject(eventOf(row, 'token_count')?.['info'])
      const call = calls.at(-1)
      if (info !== undefined && call !== undefined && call.usage === undefined) {
        call.usage = asObject(info['last_token_usage'])
        open = undefined
      }
    }
  }
  return calls
}

/** @param {JsonObject} item @returns {Json | undefined} */
const argumentsOf = (item) => {
  const text = asString(item['arguments'])
  return text === undefined ? item['input'] : (parseObject(text) ?? text)
}

/** @param {JsonObject} item one part of an answer @returns {Json[]} */
const answerPartOf = (item) => {
  if (item['type'] === 'reasoning') {
    const thought = textOf(item['summary'])
    return thought === '' ? [] : [{ type: 'thinking', thinking: clip(thought) }]
  }
  if (item['type'] === 'message') return [{ type: 'text', text: clip(textOf(item['content'])) }]
  return [
    { type: 'tool_use', id: item['call_id'], name: item['name'], input: tidy(argumentsOf(item), PREVIEW) },
  ]
}

/** @param {JsonObject[]} items @returns {Json} */
const answerOf = (items) => ({ role: 'assistant', content: items.flatMap(answerPartOf) })

/**
 * A step that Codex reports when it is done: a command, a patch, an MCP call.
 *
 * @param {JsonObject} item
 * @returns {{ name: string, kind: import('./types.js').SpanKind, server?: string, input?: Json, output?: Json,
 *   error?: { kind: string, message: string } } | undefined}
 */
const stepOf = (item) => {
  const hasFailed = item['status'] === 'failed' || item['status'] === 'declined'
  switch (item['type']) {
    case 'CommandExecution': {
      const exit = item['exit_code']
      const output = asString(item['aggregated_output']) ?? ''
      const command = item['command']
      return {
        name: 'exec_command',
        kind: 'tool_call',
        input: { command: Array.isArray(command) ? command.join(' ') : (command ?? null) },
        output,
        ...(hasFailed || (typeof exit === 'number' && exit !== 0)
          ? {
              error: {
                kind: typeof exit === 'number' ? `exit_code_${exit}` : 'tool_error',
                message: clip(output, 500),
              },
            }
          : {}),
      }
    }
    case 'FileChange':
      return {
        name: 'apply_patch',
        kind: 'tool_call',
        input: item['changes'] ?? null,
        output: item['stdout'] ?? null,
        ...(hasFailed
          ? { error: { kind: 'tool_error', message: clip(asString(item['stderr']) ?? '', 500) } }
          : {}),
      }
    case 'McpToolCall': {
      const result = asObject(item['result'])
      const isError = hasFailed || result?.['isError'] === true
      return {
        name: asString(item['tool']) ?? 'mcp',
        kind: 'mcp_tool_call',
        ...compact({ server: asString(item['server']) }),
        input: item['arguments'] ?? null,
        output: item['result'] ?? item['error'] ?? null,
        ...(isError
          ? { error: { kind: 'tool_error', message: clip(textOf(result?.['content']), 500) } }
          : {}),
      }
    }
    case 'Extension':
      return {
        name: (asString(item['kind']) ?? 'extension').replaceAll('.', '_'),
        kind: 'provider_tool_call',
        input: item['query'] ?? null,
        output: item['results'] ?? null,
      }
    case 'ImageView':
      return { name: 'view_image', kind: 'tool_call', input: { path: item['path'] } }
    default:
      return undefined
  }
}

/**
 * The spans of one turn: the agent, its model calls and its tool calls.
 *
 * @param {Turn} turn
 * @param {{ traceId: string, parentId: string | undefined, name: string }} place
 * @param {Origin} origin
 * @param {string} sessionId
 * @param {Context} context
 * @param {(threadId: string, name: string, spanId: string) => void} onAgent
 * @returns {Promise<Span[]>}
 */
const readTurn = async (turn, place, origin, sessionId, context, onAgent) => {
  const { settings } = context
  const { traceId } = place
  const { rows } = turn
  const started = timeOf(rows[0] ?? {})
  if (started === undefined) return []

  /** @type {Span['correlation']} */
  const correlation = {
    project: settings.project,
    session_id: sessionId,
    service_name: SERVICE,
    ...compact({ service_version: origin.version }),
  }
  const rootId = await idOf(16, traceId, 'agent', turn.id)
  const setup = rows.flatMap((row) => (row['type'] === 'turn_context' ? [payloadOf(row)] : [])).at(-1)
  const thread = asObject(
    rows.map((row) => eventOf(row, 'thread_settings_applied')).findLast(Boolean)?.['thread_settings'],
  )
  const provider = asString(thread?.['model_provider_id']) ?? origin.provider
  /** @type {Span[]} */
  const spans = []

  /** @type {Map<string, JsonObject>} */
  const outputs = new Map()
  /** @type {{ item: JsonObject, start: string, end: string }[]} */
  const steps = []
  for (const row of rows) {
    const payload = payloadOf(row)
    const callId = asString(payload['call_id'])
    const time = timeOf(row) ?? started
    if (callId !== undefined && asString(payload['type'])?.endsWith('_output') === true)
      outputs.set(callId, row)
    const done = eventOf(row, 'item_completed')
    const item = asObject(done?.['item'])
    if (done === undefined || item === undefined) continue
    const end = timeFrom(done['completed_at_ms']) ?? time
    steps.push({ item, start: timeFrom(done['started_at_ms']) ?? end, end })
  }

  /** @type {{ id: string, spanId: string, start: string }[]} */
  const tools = []
  const calls = modelCallsOf(rows, started)
  for (const [index, call] of calls.entries()) {
    const model = call.model ?? asString(setup?.['model']) ?? 'unknown'
    const hasTool = call.items.some(isToolCall)
    spans.push({
      trace_id: traceId,
      span_id: await idOf(16, traceId, 'model', turn.id, call.id ?? String(index)),
      parent_span_id: rootId,
      name: `chat ${model}`,
      kind: 'model_generation',
      status: 'ok',
      start_time: earliest(call.start, call.end),
      end_time: call.end,
      is_root: false,
      model,
      provider,
      correlation,
      finish_reason: hasTool ? 'tool_calls' : 'stop',
      ...compact({
        usage: usageOf(call.usage),
        attributes: compact({ response_id: call.id, effort: setup?.['effort'] }),
        input: settings.content ? call.input : undefined,
        output: settings.content ? answerOf(call.items) : undefined,
      }),
    })
  }

  for (const row of rows) {
    const payload = payloadOf(row)
    const id = asString(payload['call_id'])
    const begin = timeOf(row)
    if (row['type'] !== 'response_item' || !isToolCall(payload) || id === undefined || begin === undefined)
      continue
    const spanId = await idOf(16, traceId, 'tool', turn.id, id)
    tools.push({ id, spanId, start: begin })
    const output = outputs.get(id)
    const step = steps.find(({ item }) => item['id'] === id)
    const error = step === undefined ? undefined : stepOf(step.item)?.error
    spans.push({
      trace_id: traceId,
      span_id: spanId,
      parent_span_id: rootId,
      name: asString(payload['name']) ?? 'tool',
      kind: 'tool_call',
      // The model reads a failed call and goes on. With `ok` and an `error`,
      // mcpd marks the step as failed and not the turn.
      status: output === undefined ? 'cancelled' : 'ok',
      start_time: begin,
      end_time: latest(begin, output === undefined ? undefined : timeOf(output)) ?? begin,
      is_root: false,
      correlation,
      ...compact({
        attributes: { tool_call_id: id },
        input: settings.content ? tidy(argumentsOf(payload)) : undefined,
        output: settings.content && output !== undefined ? tidy(payloadOf(output)['output']) : undefined,
        error:
          error === undefined || settings.content ? error : { ...error, message: 'The tool call failed.' },
      }),
    })
  }

  for (const { item, start, end } of steps) {
    const id = asString(item['id']) ?? start
    const own = tools.find((tool) => tool.id === id)
    const threadId = asString(item['agent_thread_id'])
    if (item['type'] === 'SubAgentActivity' && item['kind'] === 'started' && threadId !== undefined) {
      // The model names a sub-agent after its task.
      const name = settings.content ? asString(item['agent_path'])?.split('/').at(-1) : undefined
      onAgent(threadId, name ?? 'agent', own?.spanId ?? rootId)
    }
    if (item['type'] === 'ContextCompaction') {
      spans.push({
        trace_id: traceId,
        span_id: await idOf(16, traceId, 'compaction', id),
        parent_span_id: rootId,
        name: 'compaction',
        kind: 'generic',
        status: 'ok',
        start_time: start,
        end_time: end,
        is_root: false,
        correlation,
      })
    }
    const step = own === undefined ? stepOf(item) : undefined
    if (step === undefined) continue
    // The model runs commands from a script. They belong to the script that
    // had started last when they began.
    const script = tools.findLast((tool) => tool.start <= start)
    spans.push({
      trace_id: traceId,
      span_id: await idOf(16, traceId, 'step', turn.id, id),
      parent_span_id: script?.spanId ?? rootId,
      name: step.name,
      kind: step.kind,
      status: 'ok',
      start_time: start,
      end_time: end,
      is_root: false,
      correlation,
      ...compact({
        mcp_server: step.server,
        input: settings.content ? tidy(step.input) : undefined,
        output: settings.content ? tidy(step.output) : undefined,
        error:
          step.error === undefined || (settings.content && step.error.message !== '')
            ? step.error
            : { ...step.error, message: 'The tool call failed.' },
      }),
    })
  }

  const done = rows.map((row) => eventOf(row, 'task_complete')).findLast(Boolean)
  const failure = asObject(done?.['error'])
  const isCut = rows.some((row) => eventOf(row, 'turn_aborted') !== undefined) || !turn.isEnded
  const asked = rows.flatMap((row) => {
    const payload = payloadOf(row)
    return row['type'] === 'response_item' && isFromUser(payload) ? [textOf(payload['content'])] : []
  })[0]
  const reply =
    asString(done?.['last_agent_message']) ??
    calls
      .flatMap((call) => call.items)
      .flatMap((item) => (item['type'] === 'message' ? [textOf(item['content'])] : []))
      .at(-1)
  const problem = asString(failure?.['message'])
  spans.unshift({
    trace_id: traceId,
    span_id: rootId,
    name: place.name,
    kind: 'agent_run',
    status: failure !== undefined ? 'error' : isCut ? 'cancelled' : 'ok',
    start_time: started,
    end_time: latest(started, timeOf(rows.at(-1) ?? {}), ...spans.map((span) => span.end_time)) ?? started,
    is_root: place.parentId === undefined,
    entity_kind: 'agent',
    entity_name: place.name,
    correlation,
    ...compact({
      parent_span_id: place.parentId,
      metadata: compact({
        turn_id: turn.id,
        approval_policy: asString(setup?.['approval_policy']),
        folder: settings.content ? asString(setup?.['cwd']) : undefined,
      }),
      input: settings.content && asked !== undefined ? clip(asked) : undefined,
      output: settings.content && reply !== undefined ? clip(reply) : undefined,
      error:
        failure === undefined
          ? undefined
          : {
              kind: 'api_error',
              message:
                settings.content && problem !== undefined ? clip(problem, 500) : 'The model request failed.',
            },
    }),
  })
  return spans
}

/** @param {JsonObject | undefined} meta the first row of a rollout @returns {Origin} */
const originOf = (meta) => {
  const payload = meta === undefined ? {} : payloadOf(meta)
  return {
    version: asString(payload['cli_version']),
    provider: asString(payload['model_provider']) ?? 'openai',
  }
}

/**
 * The rollout of a thread. Codex files them by day, and a sub-agent can start
 * days after the session.
 *
 * @param {Context} context
 * @param {string} threadId
 * @returns {Promise<string | undefined>}
 */
const findRollout = async (context, threadId) => {
  const day = context.path.replace(/\/[^/]*$/, '')
  const [, root, from] = /^(.*)\/(\d{4}\/\d{2}\/\d{2})$/.exec(day) ?? []
  const days = [day]
  if (root !== undefined && from !== undefined) {
    for (const year of await context.list(root)) {
      for (const month of year >= from.slice(0, 4) ? await context.list(`${root}/${year}`) : []) {
        if (`${year}/${month}` < from.slice(0, 7)) continue
        for (const date of await context.list(`${root}/${year}/${month}`)) {
          if (`${year}/${month}/${date}` > from) days.push(`${root}/${year}/${month}/${date}`)
        }
      }
    }
  }
  for (const folder of days) {
    const file = (await context.list(folder)).find((name) => name.endsWith(`${threadId}.jsonl`))
    if (file !== undefined) return `${folder}/${file}`
  }
  return undefined
}

/** @type {import('./types.js').Reader} */
export const readCodex = async (sessionId, rows, known, context) => {
  const origin = originOf(parseObject((await context.readHead(context.path)).split('\n', 1)[0] ?? ''))
  const turns = splitTurns(rows)
  const last = turns.at(-1)
  const isOpen = last !== undefined && !last.isEnded && !context.isFinal
  const closed = isOpen ? turns.slice(0, -1) : turns

  /** @param {string} rootTurnId */
  const traceOf = (rootTurnId) => idOf(32, SERVICE, context.settings.project, sessionId, rootTurnId)
  /** @type {Agents} */
  const agents = { ...known }
  /** @type {{ threadId: string, name: string, traceId: string, spanId: string }[]} */
  let started = []
  const adopt = async () => {
    for (const { threadId, name, traceId, spanId } of started) {
      const path = await findRollout(context, threadId)
      if (path !== undefined) agents[path] ??= { traceId, parentSpanId: spanId, name, runs: 0, size: 0 }
    }
    started = []
  }

  /** @type {Span[]} */
  const spans = []
  for (const turn of closed) {
    const traceId = await traceOf(turn.rootId)
    const place = { traceId, parentId: undefined, name: SERVICE }
    spans.push(
      ...(await readTurn(turn, place, origin, sessionId, context, (threadId, name, spanId) => {
        started.push({ threadId, name, traceId, spanId })
      })),
    )
  }
  await adopt()

  const more = await readAgents(agents, context, async (_path, agent, agentRows) => {
    const meta = agentRows[0]?.value
    // A sub-agent's file can begin with a copy of what its parent had said.
    const from = asCount(payloadOf(meta ?? {})['subagent_history_start_ordinal']) ?? 0
    const runs = splitTurns(agentRows.filter(({ value }) => (asCount(value['ordinal']) ?? from) >= from))
    const isRunning = runs.at(-1)?.isEnded === false && !context.isFinal
    const finished = isRunning ? runs.slice(0, -1) : runs
    /** @type {Span[]} */
    const found = []
    for (const run of finished.slice(agent.runs)) {
      const traceId = await traceOf(run.rootId)
      // Woken by a later turn, it belongs to that turn.
      const parentId =
        traceId === agent.traceId ? agent.parentSpanId : await idOf(16, traceId, 'agent', run.rootId)
      const place = { traceId, parentId, name: agent.name }
      found.push(
        ...(await readTurn(run, place, originOf(meta), sessionId, context, (threadId, name, spanId) => {
          started.push({ threadId, name, traceId, spanId })
        })),
      )
    }
    await adopt()
    return { spans: found, runs: finished.length, isRunning }
  })
  spans.push(...more)

  return {
    spans,
    next: isOpen && last !== undefined ? last.start : (rows.at(-1)?.end ?? 0),
    agents,
    isSettled: !isOpen,
  }
}
