import { readAgents } from './agents.js'
import { idOf } from './ids.js'
import { asCount, asObject, asObjects, asString, compact, parseObject } from './json.js'
import { clip, tidy } from './payload.js'
import { earliest, latest } from './times.js'

/**
 * Reads a Claude Code transcript: one JSON object per line, in the order things
 * happened. A turn starts at a prompt and has one trace of its own.
 *
 * @typedef {import('./types.js').JsonObject} JsonObject
 * @typedef {import('./types.js').Json} Json
 * @typedef {import('./types.js').Row} Row
 * @typedef {import('./types.js').Span} Span
 * @typedef {import('./types.js').Agents} Agents
 * @typedef {import('./types.js').Context} Context
 * @typedef {{ rows: JsonObject[], start: number, promptId: string | undefined }} Turn
 * @typedef {{ traceId: string, parentId: string | undefined, name: string, key: string, isDone: boolean }} Place
 */

const SERVICE = 'claude-code'
/** A tool's result is on the tool's own span. The model call shows its start. */
const PREVIEW = 2_000
/** Claude Code marks a sub-agent as finished before it writes the last rows. */
const QUIET = 1_000
const INTERRUPTED = '[Request interrupted by user'

/** @param {JsonObject} row */
const messageOf = (row) => asObject(row['message']) ?? {}

/** @param {JsonObject} row @returns {JsonObject[]} */
const blocksOf = (row) => {
  const content = messageOf(row)['content']
  return typeof content === 'string' ? [{ type: 'text', text: content }] : asObjects(content)
}

/** @param {JsonObject} row @returns {string} */
const textOf = (row) =>
  blocksOf(row)
    .flatMap((block) => (block['type'] === 'text' ? (asString(block['text']) ?? []) : []))
    .join('\n')

/** @param {JsonObject} row */
const isToolResult = (row) => blocksOf(row).some((block) => block['type'] === 'tool_result')

/** @param {JsonObject} row */
const isInterrupt = (row) => row['type'] === 'user' && textOf(row).startsWith(INTERRUPTED)

/** A message a person or the harness sent, which is not the result of a tool. @param {JsonObject} row */
const isPrompt = (row) =>
  row['type'] === 'user' &&
  row['isMeta'] !== true &&
  row['isCompactSummary'] !== true &&
  !isToolResult(row) &&
  !isInterrupt(row)

/** The model said it is done, or the turn was stopped. @param {JsonObject[]} rows */
const isEnded = (rows) => {
  const last = rows.findLast((row) => row['type'] === 'assistant' || row['type'] === 'user')
  if (last === undefined) return false
  if (last['type'] === 'user') return isInterrupt(last)
  const stop = messageOf(last)['stop_reason']
  return last['isApiErrorMessage'] === true || (typeof stop === 'string' && stop !== 'tool_use')
}

/** @param {Row[]} rows @returns {Turn[]} */
const splitTurns = (rows) => {
  /** @type {Turn[]} */
  const turns = []
  for (const { value, start } of rows) {
    const turn = turns.at(-1)
    const promptId = asString(value['promptId'])
    const isNew =
      isPrompt(value) &&
      (turn === undefined || promptId === undefined || promptId !== turn.promptId || isEnded(turn.rows))
    // A Stop hook can send Claude back to work with no prompt in between.
    const isContinued = turn === undefined && (value['type'] === 'assistant' || value['type'] === 'user')
    if (isNew || isContinued) turns.push({ rows: [value], start, promptId })
    else turn?.rows.push(value)
  }
  return turns
}

/**
 * What a person reads as the start of the turn: `/review src` for a slash
 * command, and the summary when a background task woke Claude.
 *
 * @param {string} text
 */
const titleOf = (text) => {
  const summary = /^<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]
  if (summary !== undefined) return summary.trim()
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]
  if (command === undefined) return text
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? ''
  return `${command} ${args}`.trim()
}

/** @param {JsonObject} row @returns {import('./types.js').TokenUsage | undefined} */
const usageOf = (row) => {
  const usage = asObject(messageOf(row)['usage'])
  if (usage === undefined) return undefined
  const text = asCount(usage['input_tokens'])
  const read = asCount(usage['cache_read_input_tokens'])
  const write = asCount(usage['cache_creation_input_tokens'])
  const output = asCount(usage['output_tokens'])
  const writes = asObject(usage['cache_creation'])
  const short = asCount(writes?.['ephemeral_5m_input_tokens'])
  const long = asCount(writes?.['ephemeral_1h_input_tokens'])
  // mcpd bills each count, so the total may hold only what the other two do not.
  const rest = write === undefined ? undefined : Math.max(0, write - (short ?? 0) - (long ?? 0))
  // Anthropic counts the cached tokens apart, and mcpd wants the whole prompt.
  const input = text === undefined ? undefined : text + (read ?? 0) + (write ?? 0)
  return compact({
    input_tokens: input,
    output_tokens: output,
    total_tokens: input === undefined || output === undefined ? undefined : input + output,
    input_details: compact({
      text,
      cache_read: read,
      cache_write: rest === 0 && writes !== undefined ? undefined : rest,
      cache_write_5m: short,
      cache_write_1h: long,
    }),
    output_details: compact({
      reasoning: asCount(asObject(usage['output_tokens_details'])?.['thinking_tokens']),
    }),
  })
}

/** @param {JsonObject} block one block of a user message @returns {Json[]} */
const partOf = (block) => {
  if (block['type'] === 'tool_result') {
    return [
      {
        role: 'tool',
        tool_call_id: block['tool_use_id'],
        content: tidy(block['content'], PREVIEW) ?? '',
      },
    ]
  }
  const text = asString(block['text'])
  return text === undefined
    ? [{ role: 'user', content: [tidy(block) ?? ''] }]
    : [{ role: 'user', content: clip(text) }]
}

/** What the model was sent since its last answer. @param {JsonObject} row @returns {Json[]} */
const inputOf = (row) => {
  if (row['type'] === 'attachment') {
    const attachment = asObject(row['attachment'])
    if (attachment?.['type'] !== 'queued_command') return []
    return [{ role: 'user', content: tidy(attachment['prompt']) ?? '' }]
  }
  if (row['type'] !== 'user' || isInterrupt(row)) return []
  return blocksOf(row).flatMap(partOf)
}

/** @param {JsonObject} block one block of an answer @returns {Json[]} */
const answerPartOf = (block) => {
  if (block['type'] === 'tool_use') {
    return [{ type: 'tool_use', id: block['id'], name: block['name'], input: tidy(block['input'], PREVIEW) }]
  }
  const thought = asString(block['thinking'])
  if (thought !== undefined) return [{ type: 'thinking', thinking: clip(thought) }]
  const text = asString(block['text'])
  return text === undefined ? [] : [{ type: 'text', text: clip(text) }]
}

/** @param {JsonObject[]} rows the rows of one model answer @returns {Json} */
const answerOf = (rows) => ({
  role: 'assistant',
  content: rows.flatMap(blocksOf).flatMap(answerPartOf),
})

/** @param {JsonObject} row */
const timeOf = (row) => asString(row['timestamp'])

/** @param {JsonObject | undefined} result the `tool_result` block @returns {string} */
const resultText = (result) => {
  const content = result?.['content']
  if (typeof content === 'string') return content
  return asObjects(content)
    .flatMap((block) => asString(block['text']) ?? [])
    .join('\n')
}

/**
 * The spans of one turn: the agent, its model calls and its tool calls.
 *
 * @param {Turn} turn
 * @param {Place} place
 * @param {string} sessionId
 * @param {Context} context
 * @param {(toolUseId: string, spanId: string) => void} onTool
 * @returns {Promise<Span[]>}
 */
const readTurn = async (turn, place, sessionId, context, onTool) => {
  const { settings } = context
  const { traceId } = place
  const { rows } = turn
  const first = rows[0]
  const started = first === undefined ? undefined : timeOf(first)
  if (first === undefined || started === undefined) return []

  // Claude Code can put a note of its own before the prompt.
  const prompt = rows.find((row) => isPrompt(row) && row['turnCompanion'] !== true) ?? first

  const answers = rows.filter(
    (row) => row['type'] === 'assistant' && messageOf(row)['model'] !== '<synthetic>',
  )
  const failure = rows.findLast((row) => row['isApiErrorMessage'] === true)
  const isInterrupted = rows.some(isInterrupt)
  // A slash command such as /model has a row and no turn of the model.
  if (answers.length === 0 && failure === undefined && !isInterrupted) return []

  /** @type {Span['correlation']} */
  const correlation = {
    session_id: sessionId,
    service_name: SERVICE,
    project: settings.project,
    ...compact({ service_version: asString(first['version']) }),
  }
  const rootId = await idOf(16, traceId, 'agent', place.key)
  /** @type {Span[]} */
  const spans = []

  const requests = new Map(
    rows.flatMap((row) => (row['type'] === 'api-request' ? [[asString(row['id']), timeOf(row)]] : [])),
  )
  const calls = new Map(
    rows.flatMap((row) =>
      row['type'] === 'call-started' ? [[asString(row['toolUseId']), timeOf(row)]] : [],
    ),
  )
  /** @type {Map<string, { block: JsonObject, row: JsonObject }>} */
  const results = new Map()
  for (const row of rows) {
    if (row['type'] !== 'user') continue
    for (const block of blocksOf(row)) {
      const id = asString(block['tool_use_id'])
      if (id !== undefined) results.set(id, { block, row })
    }
  }

  /** @type {Map<string, JsonObject[]>} */
  const messages = new Map()
  /** @type {Map<string, { input: Json[], since: string }>} */
  const asked = new Map()
  /** @type {Json[]} */
  let input = []
  let since = started
  for (const row of rows) {
    const id = asString(messageOf(row)['id'])
    if (row['type'] === 'assistant' && id !== undefined && answers.includes(row)) {
      if (!asked.has(id)) {
        asked.set(id, { input, since })
        input = []
      }
      messages.set(id, [...(messages.get(id) ?? []), row])
    } else {
      input.push(...inputOf(row))
      if (row['type'] === 'user') since = timeOf(row) ?? since
    }
  }

  for (const [id, parts] of messages) {
    const last = parts.at(-1) ?? {}
    const model = asString(messageOf(last)['model']) ?? 'unknown'
    const sent = asked.get(id)
    const end = latest(...parts.map(timeOf)) ?? started
    const start = requests.get(asString(last['requestRef'])) ?? sent?.since ?? started
    const stop = asString(messageOf(last)['stop_reason'])
    spans.push({
      trace_id: traceId,
      span_id: await idOf(16, traceId, 'model', id),
      parent_span_id: rootId,
      name: `chat ${model}`,
      kind: 'model_generation',
      status: stop === undefined && isInterrupted ? 'cancelled' : 'ok',
      start_time: earliest(start, end),
      end_time: end,
      is_root: false,
      model,
      provider: 'anthropic',
      correlation,
      ...compact({
        usage: usageOf(last),
        finish_reason: stop,
        attributes: compact({
          request_id: last['requestId'],
          effort: last['effort'],
          service_tier: asObject(messageOf(last)['usage'])?.['service_tier'],
        }),
        input: settings.content ? sent?.input : undefined,
        output: settings.content ? answerOf(parts) : undefined,
      }),
    })

    for (const part of parts) {
      for (const block of blocksOf(part)) {
        const toolUseId = asString(block['id'])
        const name = asString(block['name'])
        if (block['type'] !== 'tool_use' || toolUseId === undefined || name === undefined) continue
        const spanId = await idOf(16, traceId, 'tool', toolUseId)
        onTool(toolUseId, spanId)
        const result = results.get(toolUseId)
        const begin = calls.get(toolUseId) ?? timeOf(part) ?? end
        const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? []
        const denial = asString(result?.row['toolDenialKind'])
        const isError = result?.block['is_error'] === true
        const reason = clip(resultText(result?.block), 500)
        spans.push({
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: rootId,
          name: tool ?? name,
          kind: tool === undefined ? 'tool_call' : 'mcp_tool_call',
          // The model reads a failed call and goes on. With `ok` and an `error`,
          // mcpd marks the step as failed and not the turn.
          status: result === undefined ? 'cancelled' : 'ok',
          start_time: begin,
          end_time: latest(begin, result === undefined ? undefined : timeOf(result.row)) ?? begin,
          is_root: false,
          correlation,
          ...compact({
            mcp_server: server,
            attributes: { tool_use_id: toolUseId },
            input: settings.content ? tidy(block['input']) : undefined,
            output: settings.content ? tidy(result?.block['content']) : undefined,
            error: isError
              ? {
                  message: settings.content && reason !== '' ? reason : 'The tool call failed.',
                  kind: denial === undefined ? 'tool_error' : `denied_by_${denial.replaceAll('-', '_')}`,
                }
              : undefined,
          }),
        })
      }
    }
  }

  for (const row of rows) {
    const time = timeOf(row)
    const detail = asObject(row['compactMetadata'])
    if (row['subtype'] !== 'compact_boundary' || detail === undefined || time === undefined) continue
    const took = asCount(detail['durationMs']) ?? 0
    spans.push({
      trace_id: traceId,
      span_id: await idOf(16, traceId, 'compaction', asString(row['uuid']) ?? time),
      parent_span_id: rootId,
      name: 'compaction',
      kind: 'generic',
      status: 'ok',
      start_time: new Date(Date.parse(time) - took).toISOString(),
      end_time: time,
      is_root: false,
      correlation,
      attributes: {
        trigger: detail['trigger'],
        tokens_before: detail['preTokens'],
        tokens_after: detail['postTokens'],
      },
    })
  }

  const isCut = isInterrupted || (context.isFinal && !place.isDone && !isEnded(rows))
  const reply = [...messages.values()]
    .map((parts) => parts.map(textOf).filter(Boolean).join('\n'))
    .findLast(Boolean)
  const interrupt = rows.findLast(isInterrupt)
  const folder = asString(first['cwd'])
  spans.unshift({
    trace_id: traceId,
    span_id: rootId,
    name: place.name,
    kind: 'agent_run',
    status: failure !== undefined ? 'error' : isCut ? 'cancelled' : 'ok',
    start_time: started,
    end_time:
      latest(
        started,
        ...spans.map((span) => span.end_time),
        failure === undefined ? undefined : timeOf(failure),
        interrupt === undefined ? undefined : timeOf(interrupt),
      ) ?? started,
    is_root: place.parentId === undefined,
    entity_kind: 'agent',
    entity_name: place.name,
    correlation,
    ...compact({
      parent_span_id: place.parentId,
      metadata: compact({
        prompt_id: turn.promptId,
        permission_mode: prompt['permissionMode'],
        started_by: asObject(prompt['origin'])?.['kind'],
        folder: settings.content ? folder : undefined,
        git_branch: settings.content ? asString(first['gitBranch']) : undefined,
      }),
      input: settings.content ? clip(titleOf(textOf(prompt))) : undefined,
      output: settings.content && reply !== undefined ? clip(reply) : undefined,
      error:
        failure === undefined
          ? undefined
          : {
              message: settings.content ? clip(textOf(failure), 500) : 'The model request failed.',
              kind:
                failure['error'] === 'unknown' ? 'api_error' : (asString(failure['error']) ?? 'api_error'),
            },
    }),
  })
  return spans
}

/**
 * The agent files beside a transcript, by the tool call that started each one.
 *
 * @param {Context} context
 * @returns {Promise<Map<string, { path: string, name: string, isDone: boolean }>>}
 */
const findAgents = async (context) => {
  const folder = `${context.path.replace(/\.jsonl$/, '')}/subagents`
  const found = new Map()
  for (const file of await context.list(folder)) {
    if (!file.endsWith('.meta.json')) continue
    const meta = parseObject((await context.readText(`${folder}/${file}`)) ?? '')
    const toolUseId = asString(meta?.['toolUseId'])
    if (toolUseId === undefined) continue
    found.set(toolUseId, {
      path: `${folder}/${file.replace(/\.meta\.json$/, '.jsonl')}`,
      name: asString(meta?.['agentType']) ?? 'agent',
      isDone: meta?.['finished'] === true,
    })
  }
  return found
}

/** @type {import('./types.js').Reader} */
export const readClaude = async (sessionId, rows, known, context) => {
  const turns = splitTurns(rows)
  const end = rows.at(-1)?.end ?? 0
  const last = turns.at(-1)
  const isOpen = last !== undefined && !context.isFinal && !isEnded(last.rows)
  const closed = isOpen ? turns.slice(0, -1) : turns

  /** @type {Agents} */
  const agents = { ...known }
  /** @type {Span[]} */
  const spans = []
  /** @type {Map<string, { traceId: string, spanId: string }>} */
  const tools = new Map()

  for (const turn of closed) {
    const key = asString(turn.rows[0]?.['uuid']) ?? String(turn.start)
    const traceId = await idOf(32, SERVICE, context.settings.project, sessionId, key)
    const place = { traceId, parentId: undefined, name: SERVICE, key, isDone: false }
    spans.push(
      ...(await readTurn(turn, place, sessionId, context, (toolUseId, spanId) => {
        tools.set(toolUseId, { traceId, spanId })
      })),
    )
  }

  const files = tools.size === 0 && Object.keys(agents).length === 0 ? new Map() : await findAgents(context)
  const adopt = () => {
    for (const [toolUseId, { path, name }] of files) {
      const tool = tools.get(toolUseId)
      if (tool === undefined || agents[path] !== undefined) continue
      agents[path] = { traceId: tool.traceId, parentSpanId: tool.spanId, name, runs: 0, size: 0 }
    }
  }
  adopt()
  const done = new Set([...files.values()].flatMap(({ path, isDone }) => (isDone ? [path] : [])))
  let isSettled = !isOpen
  const more = await readAgents(agents, context, async (path, agent, agentRows) => {
    const runs = splitTurns(agentRows)
    const tail = runs.at(-1)
    const isMarked = done.has(path)
    const last = latest(...(tail?.rows ?? []).map(timeOf))
    const isDone = isMarked && last !== undefined && context.now() - Date.parse(last) > QUIET
    const isRunning = tail !== undefined && !context.isFinal && !isDone && !isEnded(tail.rows)
    if (isRunning && isMarked) isSettled = false
    const finished = isRunning ? runs.slice(0, -1) : runs
    /** @type {Span[]} */
    const found = []
    for (const [index, run] of finished.entries()) {
      if (index < agent.runs) continue
      const { traceId, parentSpanId: parentId, name } = agent
      const place = { traceId, parentId, name, key: `${path}#${index}`, isDone }
      found.push(
        ...(await readTurn(run, place, sessionId, context, (toolUseId, spanId) => {
          tools.set(toolUseId, { traceId, spanId })
        })),
      )
    }
    adopt()
    return { spans: found, runs: finished.length, isRunning }
  })
  spans.push(...more)

  return { spans, next: isOpen && last !== undefined ? last.start : end, agents, isSettled }
}
