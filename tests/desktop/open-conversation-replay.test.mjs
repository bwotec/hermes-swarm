// The way back from a transcript that was opened during a Replay.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, fakeGateway, member, openPane, run, setup } from './harness.mjs'

afterEach(cleanup)

test('Back from a transcript opened during a Replay finds the Replay where it was', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' })]
  const posts = Array.from({ length: 6 }, (_, i) => (i % 2 ? { author: 'impl-1', text: '@coordinator done' } : { author: 'coordinator', text: '@impl-1 go on' }))
  const gateway = fakeGateway().child('sa-1', { rows: [], running: true })
  const env = await setup({ gateway, swarms: [{ id: 'sw1', title: 'Ship', members, posts, runs: [run('impl-1', { subagent_id: 'sa-1' })] }] })
  const pane = await openPane(env)
  const find = (selector) => pane.querySelector(selector)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(find('[data-tab="graph"]'))
  await click(find('[data-graph-view="mentions"]'))
  await click(find('[data-replay-control="start"]'))
  for (let i = 0; i < 3; i += 1) await click(find('[data-replay-control="forward"]'))
  const position = () => find('[data-graph-summary]')?.getAttribute('data-replay-position') ?? null
  assert.equal(position(), '3')
  await click(find('[data-mentions-node="impl-1"]'))
  assert.equal(find('[data-transcript="impl-1"]') !== null, true)
  await click(button(pane, 'Mentions map'))
  assert.deepEqual([position(), document.activeElement.getAttribute('data-mentions-node')], ['3', 'impl-1'])
})
