// On a past Replay frame, the Mentions edges marked current are the ones the current post draws:
// with Expand @all off only its direct Mentions, with Expand @all on its broadcast edges too. The
// current nodes and the caption still name every Member the post reached.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const T = 1_800_000_000
const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}
const attrs = (pane, sel, attr) => [...pane.querySelectorAll(sel)].map((el) => el.getAttribute(attr)).sort()

const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const posts = [
  { author: 'coordinator', text: '@impl-1 start' },
  { author: 'coordinator', text: '@all sync' },
  { author: 'coordinator', text: '@verifier @all review' },
  { author: 'impl-1', text: '@coordinator ack' },
]

async function frameAt(pane, k) {
  await type(req(pane, '[data-replay-slider]'), String(k))
  assert.equal(req(pane, '[data-replay-caption]').getAttribute('data-seq'), String(k))
  return {
    edges: attrs(pane, '[data-mentions-edge][data-current="true"]', 'data-mentions-edge'),
    nodes: attrs(pane, '[data-mentions-node][data-current="true"]', 'data-mentions-node'),
    reached: textOf(req(pane, '[data-replay-caption] [data-replay-reached]')),
  }
}

test('Replay marks current only the edges the post draws: direct with Expand @all off, broadcast too with it on', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.members) res.members = res.members.map((m) => ({ ...m, created_at: T }))
    return res
  }
  env.backend.swarm('sw1').posts.forEach((post, i) => {
    post.created_at = T + 10 * (i + 1)
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-graph-view="mentions"]'))
  await click(req(pane, '[data-replay-control="start"]'))

  const reachedAll = 'Reached @impl-1, @verifier'
  const allNodes = ['coordinator', 'impl-1', 'verifier']
  assert.deepEqual(await frameAt(pane, 1), { edges: ['coordinator->impl-1'], nodes: ['coordinator', 'impl-1'], reached: 'Reached @impl-1' })
  assert.deepEqual(
    await frameAt(pane, 2),
    { edges: [], nodes: allNodes, reached: reachedAll },
    'an @all post with Expand @all off marks no direct edge current',
  )
  assert.deepEqual(
    await frameAt(pane, 3),
    { edges: ['coordinator->verifier'], nodes: allNodes, reached: reachedAll },
    'one Mention plus @all with Expand @all off marks only that Mention edge',
  )

  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  const bothEdges = ['coordinator->impl-1', 'coordinator->verifier']
  assert.deepEqual(await frameAt(pane, 2), { edges: bothEdges, nodes: allNodes, reached: reachedAll }, 'Expand @all on marks the broadcast edges')
  assert.deepEqual(await frameAt(pane, 3), { edges: bothEdges, nodes: allNodes, reached: reachedAll }, 'Expand @all on marks Mention and broadcast edges')
})
