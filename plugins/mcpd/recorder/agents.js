import { parseObject } from './json.js'

/**
 * @typedef {import('./types.js').Agents} Agents
 * @typedef {import('./types.js').AgentState} AgentState
 * @typedef {import('./types.js').Context} Context
 * @typedef {import('./types.js').Row} Row
 * @typedef {import('./types.js').Span} Span
 */

/** @param {string} text @returns {Row[]} */
const rowsIn = (text) =>
  text.split('\n').flatMap((line, index) => {
    const value = parseObject(line)
    return value === undefined ? [] : [{ value, start: index, end: index + 1 }]
  })

/**
 * Reads the files of the sub-agents that have something new. A sub-agent can
 * start sub-agents of its own, so `agents` can grow on the way.
 *
 * @param {Agents} agents changed in place
 * @param {Context} context
 * @param {(path: string, agent: AgentState, rows: Row[]) =>
 *   Promise<{ spans: Span[], runs: number, isRunning: boolean }>} readAgent
 * @returns {Promise<Span[]>}
 */
export const readAgents = async (agents, context, readAgent) => {
  /** @type {Span[]} */
  const spans = []
  const seen = new Set()
  for (;;) {
    const path = Object.keys(agents).find((key) => !seen.has(key))
    if (path === undefined) return spans
    seen.add(path)
    const agent = agents[path]
    const size = await context.size(path)
    if (agent === undefined || size === undefined || size === agent.size) continue
    const reading = await readAgent(path, agent, rowsIn((await context.readText(path)) ?? ''))
    spans.push(...reading.spans)
    agents[path] = { ...agent, runs: reading.runs, size: reading.isRunning ? agent.size : size }
  }
}
