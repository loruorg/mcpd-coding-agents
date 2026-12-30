/** @typedef {import('./types.js').Json} Json */
/** @typedef {import('./types.js').JsonObject} JsonObject */

/** @param {Json | undefined} value @returns {JsonObject | undefined} */
export const asObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined

/** @param {Json | undefined} value @returns {string | undefined} */
export const asString = (value) => (typeof value === 'string' && value !== '' ? value : undefined)

/** @param {Json | undefined} value @returns {number | undefined} */
export const asCount = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined

/** @param {Json | undefined} value @returns {Json[]} */
export const asArray = (value) => (Array.isArray(value) ? value : [])

/** @param {Json | undefined} value @returns {JsonObject[]} */
export const asObjects = (value) =>
  asArray(value)
    .map(asObject)
    .filter((item) => item !== undefined)

/** @param {string} text @returns {JsonObject | undefined} */
export const parseObject = (text) => {
  try {
    return asObject(JSON.parse(text))
  } catch {
    return undefined
  }
}

/**
 * The object without its undefined fields, or undefined when none is left.
 *
 * @template {object} T
 * @param {T} value
 * @returns {import('./types.js').Compact<T> | undefined}
 */
export const compact = (value) => {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined)
  return entries.length === 0
    ? undefined
    : /** @type {import('./types.js').Compact<T>} */ (Object.fromEntries(entries))
}
