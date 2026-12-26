import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const swarm = (id, title) => ({ id, title, members: [member('impl-1')] })
const rowText = (pane, id) => textOf(pane.querySelector(`[data-swarm-row="${id}"]`))
const heading = (pane) => textOf(pane.querySelector('[data-swarm-title]'))

/** What the engine does for a rename: another title and one more revision, no post. */
function rename(env, id, title) {
  const stored = env.backend.swarm(id)
  stored.title = title
  stored.rev += 1
}

test('the list shows a new title at the next poll and keeps it when nothing changed', async () => {
  const env = await setup({ swarms: [swarm('sw1', 'Checkout'), swarm('sw2', 'Search')] })
  const pane = await openPane(env)
  assert.match(rowText(pane, 'sw1'), /Checkout/)
  rename(env, 'sw1', 'Refunds')
  await env.tick()
  assert.match(rowText(pane, 'sw1'), /Refunds/)
  await env.tick()
  assert.match(rowText(pane, 'sw1'), /Refunds/)
  assert.match(rowText(pane, 'sw2'), /Search/)
})

test('the open Swarm shows a new title at the next poll and keeps it when nothing changed', async () => {
  const env = await setup({ swarms: [swarm('sw1', 'Checkout'), swarm('sw2', 'Search')] })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  assert.equal(heading(pane), 'Checkout')
  rename(env, 'sw1', 'Refunds')
  await env.tick()
  assert.equal(heading(pane), 'Refunds')
  env.clearCalls()
  await env.tick()
  const asked = env.paths().find((path) => path.startsWith('/swarms/sw1?'))
  assert.equal(env.backend.handle(asked).unchanged, true)
  assert.equal(heading(pane), 'Refunds')
})
