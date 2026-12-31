import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createRecorder } from '../plugins/mcpd/recorder/recorder.js'

/**
 * @typedef {import('../plugins/mcpd/recorder/types.js').Host} Host
 * @typedef {import('../plugins/mcpd/recorder/types.js').Settings} Settings
 * @typedef {import('../plugins/mcpd/recorder/types.js').SessionState} SessionState
 * @typedef {import('../plugins/mcpd/recorder/types.js').Span} Span
 */

/** @type {Settings} */
export const SETTINGS = {
  endpoint: 'http://mcpd.test',
  apiKey: 'ingest-key',
  project: 'default',
  content: true,
}

/**
 * A host with files in memory and an mcpd that keeps what it is sent.
 *
 * @param {Record<string, string>} files
 */
export const createHost = (files) => {
  /** @type {Map<string, SessionState>} */
  const states = new Map()
  /** @type {Span[]} */
  const spans = []
  /** @type {{ url: string, headers: Record<string, string> }[]} */
  const requests = []
  const mcpd = {
    now: Date.parse('2026-12-30T12:00:00Z'),
    /** @type {() => { status: number, text: string }} */
    answer: () => ({ status: 200, text: '{"accepted":1,"rejected":0,"duplicate":0}' }),
  }
  /** @type {Host} */
  const host = {
    size: async (path) => {
      const text = files[path]
      return text === undefined ? undefined : Buffer.byteLength(text)
    },
    read: async (path, offset, length) => Buffer.from(files[path] ?? '').subarray(offset, offset + length),
    list: async (path) => [
      ...new Set(
        Object.keys(files).flatMap((file) =>
          file.startsWith(`${path}/`) ? (file.slice(path.length + 1).split('/', 1)[0] ?? []) : [],
        ),
      ),
    ],
    post: async (url, headers, body) => {
      const answer = mcpd.answer()
      requests.push({ url, headers })
      if (answer.status === 200) spans.push(...JSON.parse(body).spans)
      return answer
    },
    loadState: async (id) => structuredClone(states.get(id)),
    saveState: async (id, state) => {
      if (state === undefined) states.delete(id)
      else states.set(id, structuredClone(state))
    },
    listStates: async () => [...states.keys()],
    now: () => mcpd.now,
  }
  return { host, files, states, spans, requests, mcpd }
}

/**
 * The files of one fixture, by the path the agent had them at.
 *
 * @param {string} name such as `claude/agent`
 */
export const loadFixture = async (name) => {
  const root = join(import.meta.dirname, 'fixtures', name)
  /** @type {Record<string, string>} */
  const files = {}
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    files[`/home/dev/sessions${path.slice(root.length).replaceAll('\\', '/')}`] = await readFile(path, 'utf8')
  }
  return files
}

/**
 * Records a whole fixture and returns the spans that mcpd got.
 *
 * @param {import('../plugins/mcpd/recorder/types.js').Reader} reader
 * @param {Record<string, string>} files
 * @param {string} path the session file
 * @param {Partial<Settings>} [settings]
 */
export const recordAll = async (reader, files, path, settings = {}) => {
  const world = createHost(files)
  const recorder = createRecorder(world.host, reader, { ...SETTINGS, ...settings })
  const sessionId = basename(path, '.jsonl')
  await recorder.follow(sessionId, path, true)
  await recorder.record(sessionId, false)
  return world.spans
}

/** @param {Record<string, string>} files @param {(path: string) => boolean} test @returns {string} */
export const pathWhere = (files, test) => {
  const path = Object.keys(files).find(test)
  if (path === undefined) throw new Error('The fixture has no such file.')
  return path
}

/**
 * The spans as an indented list, to compare a whole tree at once.
 *
 * @param {Span[]} spans
 */
export const outline = (spans) => {
  /** @type {string[]} */
  const lines = []
  /** @param {string | undefined} parent @param {number} depth */
  const walk = (parent, depth) => {
    for (const span of spans) {
      if (span.parent_span_id !== parent) continue
      lines.push(
        `${'  '.repeat(depth)}${span.name} ${span.kind} ${span.error !== undefined && span.status === 'ok' ? 'failed' : span.status}`,
      )
      walk(span.span_id, depth + 1)
    }
  }
  walk(undefined, 0)
  return lines
}
