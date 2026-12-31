import { readClaude } from '../recorder/claude.js'
import { DeliveryError } from '../recorder/client.js'
import { createRecorder } from '../recorder/recorder.js'
import { settingsFrom } from '../recorder/settings.js'

/**
 * Records Claude Code sessions in mcpd, from inside Claude Code.
 *
 * Every hook here hands its event on at once. The reading and the sending run
 * on a timer, after the event, so no turn waits for them.
 *
 * @typedef {import('claude-code').EngineInterface} Engine
 * @typedef {import('../recorder/types.js').Host} Host
 * @typedef {import('../recorder/types.js').SessionState} SessionState
 */

/** Claude Code writes the last rows of a turn a moment after the turn ends. */
const WAITS = [300, 1_500, 5_000]
const POST_TIMEOUT = 10_000
/** At the end of a session, all hooks together have 1.5 seconds. */
const LAST_POST_TIMEOUT = 1_200

/** @param {string} base64 */
const bytesOf = (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))

/** @param {Engine} $ @param {() => number} timeout @returns {Host} */
const hostOf = ($, timeout) => ({
  size: async (path) => {
    try {
      return (await $.fs.stat(path)).size
    } catch {
      return undefined
    }
  },
  read: async (path, offset, length) => {
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length })
    return bytesOf(base64)
  },
  list: async (path) => {
    try {
      return (await $.fs.list(path)).map((entry) => entry.name)
    } catch {
      return []
    }
  },
  post: async (url, headers, body) => {
    const { status, text } = await $.http.fetch(url, {
      method: 'POST',
      headers,
      body,
      timeoutMs: timeout(),
    })
    return { status, text }
  },
  loadState: async (sessionId) =>
    /** @type {SessionState | undefined} */ (await $.store.get(`session:${sessionId}`)),
  saveState: async (sessionId, state) => {
    if (state === undefined) await $.store.delete(`session:${sessionId}`)
    else await $.store.set(`session:${sessionId}`, state)
  },
  listStates: async () =>
    (await $.store.keys()).flatMap((key) => (key.startsWith('session:') ? [key.slice(8)] : [])),
  now: () => Date.now(),
})

/**
 * Where Claude Code keeps the transcript of a session. The folder is named
 * after the project. When the name is another one, the file is looked for.
 *
 * @param {Engine} $
 * @param {string} sessionId
 */
const findTranscript = async ($, sessionId) => {
  // On Windows, HOME can name another folder than the one that Claude Code uses.
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  const home = isWindows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')
  const root = `${(await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`}/projects`
  const folder = (await $.session.root()).replace(/[^a-zA-Z0-9]/g, '-')
  const expected = `${root}/${folder}/${sessionId}.jsonl`
  if (await $.fs.exists(expected)) return expected
  for (const { name } of await $.fs.list(root).catch(() => [])) {
    const path = `${root}/${name}/${sessionId}.jsonl`
    if (await $.fs.exists(path)) return path
  }
  return expected
}

/** Jobs run one after the other, so two never move the same place in a file. */
let queue = Promise.resolve()
let isWarned = false
let isEnding = false

/**
 * @param {Engine} $
 * @param {import('claude-code').PluginOptions} options
 */
const recorderOf = async ($, options) => {
  const host = hostOf($, () => (isEnding ? LAST_POST_TIMEOUT : POST_TIMEOUT))
  const settings = settingsFrom({
    endpoint: options['endpoint'],
    apiKey: options['api_key'],
    project: options['project'],
    content: options['content'],
    env: {
      MCPD_ENDPOINT: await $.env.get('MCPD_ENDPOINT'),
      MCPD_API_KEY: await $.env.get('MCPD_API_KEY'),
      MCPD_PROJECT: await $.env.get('MCPD_PROJECT'),
    },
  })
  return createRecorder(host, readClaude, settings)
}

/**
 * A failure is told once in a session. The next turn tries again.
 *
 * @param {Engine} $
 * @param {unknown} error
 */
const warn = ($, error) => {
  if (isWarned || isEnding) return
  isWarned = true
  $.ui.log(error instanceof DeliveryError ? error.message : `could not record this turn: ${String(error)}`)
}

/**
 * Notes the session and its file. After /clear or /resume the session has
 * another id, and no start event tells it.
 *
 * @param {Engine} $
 * @param {ReturnType<typeof createRecorder>} recorder
 */
const followSession = async ($, recorder) => {
  const sessionId = await $.session.id()
  await recorder.follow(sessionId, await findTranscript($, sessionId), false)
  return sessionId
}

/** @param {Engine} $ @param {import('claude-code').PluginOptions} options @param {boolean} isStart */
const follow = async ($, options, isStart) => {
  try {
    const recorder = await recorderOf($, options)
    const sessionId = await followSession($, recorder)
    if (isStart) await recorder.catchUp(sessionId)
  } catch (error) {
    warn($, error)
  }
}

/** @param {Engine} $ @param {import('claude-code').PluginOptions} options @param {number} attempt */
const recordTurn = async ($, options, attempt) => {
  try {
    const recorder = await recorderOf($, options)
    const sessionId = await followSession($, recorder)
    const { isSettled } = await recorder.record(sessionId, false)
    if (!isSettled) recordLater($, options, attempt + 1)
  } catch (error) {
    warn($, error)
  }
}

/** @param {Engine} $ @param {import('claude-code').PluginOptions} options @param {number} attempt */
function recordLater($, options, attempt) {
  const wait = WAITS[attempt]
  if (wait === undefined) return
  $.clock.after(wait, () => {
    queue = queue.then(() => recordTurn($, options, attempt))
  })
}

/** @type {import('claude-code').Register} */
export const register = (on, options) => {
  on('session.start', ($, e, next) => {
    $.clock.after(0, () => {
      queue = queue.then(() => follow($, options, true))
    })
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      $.clock.after(0, () => {
        queue = queue.then(() => follow($, options, false))
      })
    }
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    // Also for a sub-agent, which can go on in the background after its turn.
    recordLater($, options, 0)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const result = await next(e)
    isEnding = e.reason !== 'clear' && e.reason !== 'resume'
    await queue
    try {
      await (await recorderOf($, options)).record(e.sessionId, e.reason !== 'unload')
    } catch (error) {
      warn($, error)
    }
    return result
  })
}
