import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { readCodex } from '../recorder/codex.js'
import { parseObject } from '../recorder/json.js'
import { createNodeHost } from '../recorder/node-host.js'
import { createRecorder } from '../recorder/recorder.js'
import { settingsFrom } from '../recorder/settings.js'
import { clearNotice, leaveNotice } from './notice.js'

/** The end of a turn is written after the Stop hooks, which can prolong it. */
const WAITS = [200, 800, 3_000, 10_000]

const readSettings = async () => {
  const home = process.env['CODEX_HOME'] || join(homedir(), '.codex')
  const file = join(home, 'mcpd.json')
  const text = await readFile(file, 'utf8').catch(() => undefined)
  const saved = text === undefined ? undefined : parseObject(text)
  if (text !== undefined && saved === undefined) throw new Error(`${file} is not a JSON object. Correct it.`)
  return settingsFrom({
    endpoint: saved?.['endpoint'],
    apiKey: saved?.['api_key'],
    project: saved?.['project'],
    content: saved?.['content'],
    env: process.env,
  })
}

/**
 * @param {string} data
 * @param {string} event
 * @param {string} sessionId
 * @param {string} path
 * @param {string} source how the session started, at its start
 * @returns {Promise<boolean>} true when mcpd took something
 */
const record = async (data, event, sessionId, path, source) => {
  const recorder = createRecorder(createNodeHost(data), readCodex, await readSettings())
  await recorder.follow(sessionId, path, source === 'startup')
  // A turn that failed or was cut off without a hook of its own is read here.
  if (event === 'UserPromptSubmit') return (await recorder.record(sessionId, false)).sent > 0
  if (event === 'SessionStart') return (await recorder.catchUp(sessionId)) > 0
  if (event === 'SessionEnd') {
    await sleep(WAITS[0])
    return (await recorder.record(sessionId, true)).sent > 0
  }
  let hasSent = false
  for (const wait of WAITS) {
    await sleep(wait)
    const { sent, isSettled } = await recorder.record(sessionId, false)
    hasSent ||= sent > 0
    if (isSettled) break
  }
  return hasSent
}

const [, , event, sessionId, path, source = ''] = process.argv
const data = process.env['PLUGIN_DATA']
if (event !== undefined && sessionId !== undefined && path !== undefined && data) {
  try {
    // The recorder splits paths at "/", which Windows takes too.
    const file = path.replaceAll(sep, '/')
    if (await record(data, event, sessionId, file, source)) await clearNotice(data)
  } catch (error) {
    await leaveNotice(data, error instanceof Error ? error.message : String(error))
  }
}
