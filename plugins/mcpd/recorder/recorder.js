import { DeliveryError, deliver } from './client.js'
import { parseObject } from './json.js'

/**
 * Reads what is new in a session file and sends it to mcpd.
 *
 * The session file is the queue. Nothing waits in memory: a turn that mcpd did
 * not take is read again at the next turn or in the next session.
 *
 * @typedef {import('./types.js').Host} Host
 * @typedef {import('./types.js').Row} Row
 * @typedef {import('./types.js').SessionState} SessionState
 */

const CHUNK = 4 * 1024 * 1024
const HEAD = 1024 * 1024
/** What is read at most. After weeks without mcpd, the oldest turns are left out. */
const MAX_BACKLOG = 64 * 1024 * 1024
const DAY = 24 * 60 * 60 * 1000
const MAX_AGE = 30 * DAY
const QUIET = 60 * 1000
const NEWLINE = 10

/**
 * @param {Host} host
 * @param {string} path
 * @param {number} from
 * @param {number} to
 * @returns {Promise<Uint8Array>}
 */
const readBytes = async (host, path, from, to) => {
  const bytes = new Uint8Array(Math.max(0, to - from))
  let filled = 0
  while (filled < bytes.length) {
    const part = await host.read(path, from + filled, Math.min(CHUNK, bytes.length - filled))
    if (part.length === 0) break
    bytes.set(part.subarray(0, bytes.length - filled), filled)
    filled += part.length
  }
  return bytes.subarray(0, filled)
}

/**
 * The complete lines among the bytes. A line that is still being written stays
 * for the next reading.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset where the bytes start in the file
 * @returns {Row[]}
 */
export const rowsOf = (bytes, offset) => {
  const decoder = new TextDecoder()
  /** @type {Row[]} */
  const rows = []
  let start = 0
  for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, start)) {
    const value = parseObject(decoder.decode(bytes.subarray(start, end)))
    if (value !== undefined) rows.push({ value, start: offset + start, end: offset + end + 1 })
    start = end + 1
  }
  return rows
}

/**
 * @param {Host} host
 * @param {import('./types.js').Reader} reader
 * @param {import('./types.js').Settings} settings
 */
export const createRecorder = (host, reader, settings) => {
  /** @param {string} path */
  const readText = async (path) => {
    const size = await host.size(path)
    if (size === undefined) return undefined
    const from = Math.max(0, size - MAX_BACKLOG)
    return new TextDecoder().decode(await readBytes(host, path, from, size))
  }

  /** @param {string} path */
  const readHead = async (path) =>
    new TextDecoder().decode(await readBytes(host, path, 0, Math.min(HEAD, (await host.size(path)) ?? 0)))

  /** @param {string} path @param {boolean} isFinal @returns {import('./types.js').Context} */
  const contextOf = (path, isFinal) => ({
    settings,
    path,
    readText,
    readHead,
    size: host.size,
    list: host.list,
    now: host.now,
    isFinal,
  })

  /**
   * Records the turns that ended since the last call. Throws a DeliveryError
   * when mcpd does not take them.
   *
   * @param {string} sessionId
   * @param {boolean} isFinal the session is over, so an open turn was cut off
   * @returns {Promise<{ sent: number, isSettled: boolean }>}
   */
  const record = async (sessionId, isFinal) => {
    const state = await host.loadState(sessionId)
    const size = state === undefined ? undefined : await host.size(state.path)
    if (state === undefined || size === undefined) return { sent: 0, isSettled: false }
    const from = size - state.offset > MAX_BACKLOG ? size - MAX_BACKLOG : state.offset
    const rows = rowsOf(await readBytes(host, state.path, from, size), from)
    const reading = await reader(sessionId, rows, state.agents, contextOf(state.path, isFinal))
    /** @type {SessionState} */
    const next = {
      path: state.path,
      offset: rows.length === 0 ? from : reading.next,
      agents: reading.agents,
      at: host.now(),
    }
    try {
      await deliver(reading.spans, settings, host.post)
    } catch (error) {
      // mcpd would refuse the same spans again, so the recorder moves on.
      if (error instanceof DeliveryError && error.isRefused) await host.saveState(sessionId, next)
      throw error
    }
    await host.saveState(sessionId, next)
    return { sent: reading.spans.length, isSettled: reading.isSettled }
  }

  return {
    record,

    /**
     * Notes where to start in a session file: at the turn that is under way, or
     * at the end. What was said before the plugin came is not recorded. A
     * session that is known already keeps its place.
     *
     * @param {string} sessionId
     * @param {string} path
     * @param {boolean} isNew nothing was said in this session before now
     */
    follow: async (sessionId, path, isNew) => {
      const known = await host.loadState(sessionId)
      if (known?.path === path) return
      const size = (await host.size(path)) ?? 0
      let offset = known?.offset ?? 0
      if (known === undefined && !isNew && size > 0) {
        const from = Math.max(0, size - CHUNK)
        const rows = rowsOf(await readBytes(host, path, from, size), from)
        offset = rows.length === 0 ? size : (await reader(sessionId, rows, {}, contextOf(path, false))).next
      }
      await host.saveState(sessionId, { path, offset, agents: known?.agents ?? {}, at: host.now() })
    },

    /**
     * Records what earlier sessions left behind, and forgets the old ones.
     *
     * @param {string} current the session that runs now
     * @returns {Promise<number>} how many spans went out
     */
    catchUp: async (current) => {
      let sent = 0
      for (const sessionId of await host.listStates()) {
        const state = sessionId === current ? undefined : await host.loadState(sessionId)
        if (state === undefined) continue
        const age = host.now() - state.at
        const size = await host.size(state.path)
        // Another terminal can be in the middle of a turn there. After a day,
        // an open turn was cut off and the session is over.
        const isOver = age > DAY
        if (size !== undefined && age < MAX_AGE && (isOver || (size > state.offset && age > QUIET))) {
          sent += (await record(sessionId, isOver)).sent
        }
        if (size === undefined || isOver) await host.saveState(sessionId, undefined)
      }
      return sent
    },
  }
}
