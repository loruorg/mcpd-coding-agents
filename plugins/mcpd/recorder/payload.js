import { asObject, asString } from './json.js'

/** @typedef {import('./types').Json} Json */

/** One payload keeps its beginning and its end. A tool can print megabytes. */
const MAX_TEXT = 60_000
const MAX_DEPTH = 12

/** @param {string} text @param {number} [limit] @returns {string} */
export const clip = (text, limit = MAX_TEXT) => {
  if (text.length <= limit) return text
  const half = Math.floor(limit / 2)
  const left = text.length - half * 2
  return `${text.slice(0, half)}\n[${left} characters left out]\n${text.slice(-half)}`
}

/**
 * A payload that is safe to store: long text is clipped, and an image or a
 * document is named in place of its base64.
 *
 * @param {Json | undefined} value
 * @param {number} [limit]
 * @param {number} [depth]
 * @returns {Json | undefined}
 */
export const tidy = (value, limit = MAX_TEXT, depth = 0) => {
  if (typeof value === 'string') {
    return value.startsWith('data:') && value.length > 1_000 ? '[data left out]' : clip(value, limit)
  }
  if (value === null || typeof value !== 'object') return value
  if (depth > MAX_DEPTH) return '[nested data left out]'
  if (Array.isArray(value)) return value.map((item) => tidy(item, limit, depth + 1) ?? null)
  const source = asObject(value['source'])
  if (source !== undefined && typeof source['data'] === 'string') {
    const type = asString(value['type']) ?? 'file'
    return { type: 'text', text: `[${type} ${asString(source['media_type']) ?? ''} left out]` }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, tidy(item, limit, depth + 1)]),
  )
}
