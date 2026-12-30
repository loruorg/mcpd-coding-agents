import { spawn } from 'node:child_process'
import { join } from 'node:path'
import process from 'node:process'
import { text } from 'node:stream/consumers'
import { asString, parseObject } from '../recorder/json.js'
import { takeNotice } from './notice.js'

/**
 * Hands one hook event of Codex to a process of its own and returns, so the
 * turn does not wait for the reading and the sending.
 */
const run = async () => {
  const event = parseObject(await text(process.stdin))
  const sessionId = asString(event?.['session_id'])
  const path = asString(event?.['transcript_path'])
  const name = asString(event?.['hook_event_name'])
  const root = process.env['PLUGIN_ROOT']
  const data = process.env['PLUGIN_DATA']
  // Codex runs no Stop hook for a turn that ends because a request failed.
  if (name === 'PostModelRequest' && event?.['status'] !== 'failed') return
  // A session that is not kept has no file to read.
  if (sessionId === undefined || path === undefined || name === undefined || !root || !data) return

  const source = asString(event?.['source']) ?? ''
  spawn(process.execPath, [join(root, 'codex', 'record.js'), name, sessionId, path, source], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref()

  const notice = name === 'SessionEnd' ? undefined : await takeNotice(data, sessionId)
  if (notice !== undefined) process.stdout.write(JSON.stringify({ systemMessage: `mcpd: ${notice}` }))
}

try {
  await run()
} catch (error) {
  process.stdout.write(JSON.stringify({ systemMessage: `mcpd could not record this turn: ${String(error)}` }))
}
