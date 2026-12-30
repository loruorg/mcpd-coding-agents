import { idOf } from './ids.js'
import { asCount, asObjects, asString, parseObject } from './json.js'

/** @typedef {import('./types.js').Span} Span */

/** mcpd takes 10,000 signals and 32 MiB in a request. Smaller ones fail alone. */
const MAX_SPANS = 1_000
const MAX_CHARS = 3_000_000

/** Why mcpd did not take the spans, in words for the person who has to fix it. */
export class DeliveryError extends Error {
  /** @param {string} message @param {boolean} isRefused the same spans will be refused again */
  constructor(message, isRefused) {
    super(message)
    this.name = 'DeliveryError'
    this.isRefused = isRefused
  }
}

/** @param {string} endpoint */
const ingestUrl = (endpoint) => `${endpoint.replace(/\/+$/, '')}/v1/ingest`

/**
 * A step that is too large for one request would be refused each time and hold
 * up every turn after it. It goes out without its texts.
 *
 * @param {Span} span
 * @returns {Span}
 */
const fitted = (span) => {
  const chars = JSON.stringify(span).length
  if (chars <= MAX_CHARS) return span
  const { input: _input, output: _output, ...rest } = span
  return { ...rest, metadata: { ...rest.metadata, left_out: `input and output, ${chars} characters` } }
}

/** @param {Span[]} spans @returns {Generator<Span[]>} */
function* batchesOf(spans) {
  /** @type {Span[]} */
  let batch = []
  let chars = 0
  for (const span of spans.map(fitted)) {
    const length = JSON.stringify(span).length
    if (batch.length > 0 && (batch.length >= MAX_SPANS || chars + length > MAX_CHARS)) {
      yield batch
      batch = []
      chars = 0
    }
    batch.push(span)
    chars += length
  }
  if (batch.length > 0) yield batch
}

/**
 * Sends the spans, a batch at a time, and throws a DeliveryError at the first
 * batch that mcpd does not take.
 *
 * @param {Span[]} spans
 * @param {import('./types.js').Settings} settings
 * @param {import('./types.js').Host['post']} post
 */
export const deliver = async (spans, settings, post) => {
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json' }
  if (settings.apiKey !== undefined) headers['authorization'] = `Bearer ${settings.apiKey}`
  for (const batch of batchesOf(spans)) {
    const list = JSON.stringify(
      batch.map((span) => ({ ...span, is_event: false, received_at: span.end_time })),
    )
    const body = `{"ingest_key":"${await idOf(32, list)}","spans":${list}}`
    const { status, text } = await post(ingestUrl(settings.endpoint), headers, body).catch(() => {
      throw new DeliveryError(
        `cannot reach ${settings.endpoint}. Start mcpd there, or set another endpoint. Turns wait in the session file.`,
        false,
      )
    })
    if (status === 401 || status === 403) {
      throw new DeliveryError(
        `${settings.endpoint} refused the key (${status}). Set an ingest key of this mcpd. Turns wait in the session file.`,
        false,
      )
    }
    if (status === 429 || status >= 500) {
      throw new DeliveryError(
        `${settings.endpoint} answered ${status}. Turns wait in the session file.`,
        false,
      )
    }
    if (status < 200 || status >= 300) {
      throw new DeliveryError(`${settings.endpoint} answered ${status}: ${text.slice(0, 200)}`, true)
    }
    const result = parseObject(text)
    if ((asCount(result?.['rejected']) ?? 0) > 0) {
      const reason = asString(asObjects(result?.['errors'])[0]?.['message']) ?? 'no reason given'
      throw new DeliveryError(`${settings.endpoint} left out a part of the turn: ${reason}`, true)
    }
  }
}
