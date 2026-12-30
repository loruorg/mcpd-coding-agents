/**
 * The last of some ISO times, which sort as text.
 *
 * @param {...(string | undefined)} times
 * @returns {string | undefined}
 */
export const latest = (...times) => {
  /** @type {string | undefined} */
  let last
  for (const time of times) if (time !== undefined && (last === undefined || time > last)) last = time
  return last
}
