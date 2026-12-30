import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { asString, parseObject } from '../recorder/json.js'

/**
 * What went wrong at the last try, kept in a file. The process that records has
 * no way to talk to the user, so the next hook tells it, once in a session.
 *
 * @param {string} data the data folder of the plugin
 */
const fileOf = (data) => join(data, 'notice.json')

/** @param {string} data @param {string} message */
export const leaveNotice = async (data, message) => {
  const old = parseObject(await readFile(fileOf(data), 'utf8').catch(() => ''))
  if (old?.['message'] === message) return
  await mkdir(data, { recursive: true })
  await writeFile(fileOf(data), JSON.stringify({ message }))
}

/** @param {string} data */
export const clearNotice = (data) => rm(fileOf(data), { force: true })

/** @param {string} data @param {string} sessionId @returns {Promise<string | undefined>} */
export const takeNotice = async (data, sessionId) => {
  const notice = parseObject(await readFile(fileOf(data), 'utf8').catch(() => ''))
  const message = asString(notice?.['message'])
  if (message === undefined || notice?.['toldIn'] === sessionId) return undefined
  await writeFile(fileOf(data), JSON.stringify({ message, toldIn: sessionId }))
  return message
}
