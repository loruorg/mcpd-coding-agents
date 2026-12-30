/**
 * The last of some ISO times, which sort as text.
 *
 * @param {...(string | undefined)} times
 * @returns {string | undefined}
 */
export const latest = (...times) =>
  times
    .filter((time) => time !== undefined)
    .sort()
    .at(-1)

/**
 * The first of some ISO times.
 *
 * @param {string} time
 * @param {...string} others
 * @returns {string}
 */
export const earliest = (time, ...others) => [time, ...others].sort()[0] ?? time
