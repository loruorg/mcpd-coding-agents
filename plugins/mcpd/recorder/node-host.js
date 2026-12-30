import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

/** @typedef {import('./types.js').SessionState} SessionState */

const POST_TIMEOUT = 10_000

/** @param {unknown} error */
const isMissing = (error) => error instanceof Error && 'code' in error && error.code === 'ENOENT'

/**
 * The files, the network and the clock of Node, for the recorder.
 *
 * @param {string} dataFolder where the place in each session file is kept
 * @returns {import('./types.js').Host}
 */
export const createNodeHost = (dataFolder) => {
  const folder = join(dataFolder, 'sessions')
  /** @param {string} sessionId */
  const fileOf = (sessionId) => join(folder, `${encodeURIComponent(sessionId)}.json`)

  return {
    size: async (path) => {
      try {
        return (await stat(path)).size
      } catch (error) {
        if (isMissing(error)) return undefined
        throw error
      }
    },
    read: async (path, offset, length) => {
      const file = await open(path)
      try {
        const { buffer, bytesRead } = await file.read(new Uint8Array(length), 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await file.close()
      }
    },
    list: async (path) => {
      try {
        return await readdir(path)
      } catch (error) {
        if (isMissing(error)) return []
        throw error
      }
    },
    post: async (url, headers, body) => {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(POST_TIMEOUT),
      })
      return { status: response.status, text: await response.text() }
    },
    loadState: async (sessionId) => {
      try {
        return /** @type {SessionState} */ (JSON.parse(await readFile(fileOf(sessionId), 'utf8')))
      } catch (error) {
        if (isMissing(error)) return undefined
        throw error
      }
    },
    saveState: async (sessionId, state) => {
      const file = fileOf(sessionId)
      if (state === undefined) {
        await rm(file, { force: true })
        return
      }
      await mkdir(folder, { recursive: true, mode: 0o700 })
      const draft = `${file}.${process.pid}`
      await writeFile(draft, JSON.stringify(state), { mode: 0o600 })
      await rename(draft, file)
    },
    listStates: async () => {
      try {
        return (await readdir(folder)).flatMap((name) =>
          name.endsWith('.json') ? [decodeURIComponent(name.slice(0, -5))] : [],
        )
      } catch (error) {
        if (isMissing(error)) return []
        throw error
      }
    },
    now: () => Date.now(),
  }
}
