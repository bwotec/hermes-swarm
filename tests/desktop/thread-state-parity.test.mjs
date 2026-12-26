// The server's thread-state rule and the pane's rule share one fixture table, so neither drifts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, REPO } from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const fixture = JSON.parse(readFileSync(path.join(REPO, 'tests', 'plan_thread_state_fixture.json'), 'utf8'))

const TASK_STATUSES = new Set(['done', 'review', 'working', 'needs_attention', 'idle', 'queued'])
const THREAD_STATES = new Set(['needs_attention', 'moving', 'done', 'stopped', 'queued'])

test('the shared fixture table covers every task status and thread state', () => {
  const statuses = new Set()
  const expected = new Set()
  for (const item of fixture.cases) {
    for (const status of item.tasks) statuses.add(status)
    expected.add(item.thread)
  }
  assert.deepEqual([...statuses].sort(), [...TASK_STATUSES].sort())
  assert.deepEqual([...expected].sort(), [...THREAD_STATES].sort())
  assert.equal(fixture.cases.length >= 10, true)
})

test('planModel thread state matches every row of the shared fixture table', () => {
  for (const item of fixture.cases) {
    const roster = item.tasks.map((_, index) => ({ name: `m${index}`, role: 'worker' }))
    const rows = item.tasks.map((status, index) => ({ name: `m${index}`, status, role: 'worker' }))
    const tasks = item.tasks.map((_, index) => ({ title: `Task ${index}`, owner: `m${index}` }))
    const model = plugin.planModel({ threads: [{ title: 'Thread', tasks }] }, rows, roster)
    assert.equal(model.threads[0].stateKey, item.thread, item.name)
  }
})
