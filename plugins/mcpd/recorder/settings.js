/** The port a local mcpd listens on. */
const DEFAULT_ENDPOINT = 'http://localhost:4317'

/** @param {unknown} value @returns {string | undefined} */
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

/**
 * The settings of the plugin, then the variables the mcpd SDKs read, then the
 * defaults of a local mcpd.
 *
 * @param {{ endpoint?: unknown, apiKey?: unknown, project?: unknown, content?: unknown,
 *   env: Record<string, string | undefined> }} from
 * @returns {import('./types.js').Settings}
 */
export const settingsFrom = ({ endpoint, apiKey, project, content, env }) => ({
  endpoint: text(endpoint) ?? text(env['MCPD_ENDPOINT']) ?? DEFAULT_ENDPOINT,
  apiKey: text(apiKey) ?? text(env['MCPD_API_KEY']),
  project: text(project) ?? text(env['MCPD_PROJECT']) ?? 'default',
  content: content !== false && content !== 'false',
})
