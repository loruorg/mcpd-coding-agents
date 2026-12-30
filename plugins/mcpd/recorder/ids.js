/**
 * An id made from what it names. The same step always gets the same id, so a
 * turn that is sent twice lands on the same spans.
 *
 * @param {number} length hexadecimal characters: 32 for a trace, 16 for a span
 * @param {...string} parts
 * @returns {Promise<string>}
 */
export const idOf = async (length, ...parts) => {
  const bytes = new TextEncoder().encode(parts.join('\n'))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length)
}
