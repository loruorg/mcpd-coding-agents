import assert from 'node:assert/strict'
import { basename } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { readClaude } from '../plugins/mcpd/recorder/claude.js'
import { readCodex } from '../plugins/mcpd/recorder/codex.js'
import { createRecorder } from '../plugins/mcpd/recorder/recorder.js'
import { createHost, loadFixture, SETTINGS } from './helpers.js'

/** The address of a running mcpd without keys. CI starts one. */
const endpoint = process.env['MCPD_TEST_ENDPOINT']
if (endpoint === undefined && process.env['MCPD_REQUIRE_LIVE'] !== undefined) {
  throw new Error('MCPD_TEST_ENDPOINT is not set. Start mcpd and give its address.')
}

/** @param {string} path @returns {Promise<Record<string, unknown>>} */
const get = async (path) => {
  const response = await fetch(`${endpoint}/v1/api/${path}`)
  assert.equal(response.status, 200)
  return /** @type {Record<string, unknown>} */ (await response.json())
}

for (const { name, reader } of [
  { name: 'claude/invoice', reader: readClaude },
  { name: 'codex/invoice', reader: readCodex },
]) {
  test(`mcpd takes ${name}, and prices it`, { skip: endpoint === undefined }, async () => {
    const files = await loadFixture(name)
    const path = Object.keys(files)[0] ?? ''
    const project = `live-${name.replace('/', '-')}`
    const { host } = createHost(files)
    const recorder = createRecorder(
      {
        ...host,
        post: async (url, headers, body) => {
          const response = await fetch(url, { method: 'POST', headers, body })
          return { status: response.status, text: await response.text() }
        },
      },
      reader,
      { ...SETTINGS, endpoint: endpoint ?? '', project },
    )
    await recorder.follow(basename(path), path, true)
    const { sent } = await recorder.record(basename(path), false)
    const { traces } = await get(`traces?project=${project}`)
    assert.ok(Array.isArray(traces))
    assert.equal(traces.length, 1)
    assert.equal(traces[0].span_count, sent)
    // The command that failed marks its step, and the turn went on.
    assert.equal(traces[0].status, 'ok')
    assert.equal(traces[0].error_count, 0)
    const { spans } = await get(`traces/${traces[0].trace_id}?project=${project}`)
    assert.ok(Array.isArray(spans))
    assert.equal(spans.filter((span) => span.outcome === 'failed').length, 1)
    assert.ok(traces[0].cost.total_cost > 0)
  })
}
