// The Graph summary and the Replay position show durations as s, min s or h min.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const T = 1_800_000_000
const members = [member('coordinator', { role: 'coordinator' }), member('impl-1')]
const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

/** The Graph tab of a Swarm created at T whose posts sit `offsets` seconds after T. */
async function openGraph(offsets, language = 'en', now = T + 2 * 3600) {
  const posts = offsets.map((_, i) => ({ author: i % 2 ? 'impl-1' : 'coordinator', text: `step ${i + 1}` }))
  const env = await setup({ language, now, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const sw = env.backend.swarm('sw1')
  sw.created_at = T
  offsets.forEach((sec, i) => {
    sw.posts[i].created_at = T + sec
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  return { env, pane }
}

const summary = (pane) => textOf(req(pane, '[data-graph-summary]'))

for (const [offsets, en, pt] of [
  [[0, 20, 45], '3 posts in 45 s', '3 posts em 45 s'],
  [[0, 60, 247], '3 posts in 4 min 07 s', '3 posts em 4 min 07 s'],
  [[0, 1800, 3900], '3 posts in 1 h 05 min', '3 posts em 1 h 05 min'],
]) {
  test(`the Graph summary reads "${en}"`, async () => {
    assert.equal(summary((await openGraph(offsets)).pane), en)
  })
  test(`the Graph summary reads "${pt}" in Portuguese`, async () => {
    assert.equal(summary((await openGraph(offsets, 'pt-BR')).pane), pt)
  })
}

test('the Replay position counts from the first post in s, min s or h min, in both languages', async () => {
  for (const [language, at2, at3] of [
    ['en', /^2 of 3 · #2 at 5:04 AM \(\+4 min 07 s\) 4 min 07 s after #1$/, /^3 of 3 · #3 at 6:05 AM \(\+1 h 05 min\) 1 h 00 min after #2$/],
    ['pt-BR', /^2 de 3 · #2 às 05:04 \(\+4 min 07 s\) 4 min 07 s depois do #1$/, /^3 de 3 · #3 às 06:05 \(\+1 h 05 min\) 1 h 00 min depois do #2$/],
  ]) {
    const { pane } = await openGraph([0, 247, 3900], language)
    await click(req(pane, '[data-replay-control="start"]'))
    await type(req(pane, '[data-replay-slider]'), '2')
    assert.match(summary(pane), at2)
    await type(req(pane, '[data-replay-slider]'), '3')
    assert.match(summary(pane), at3)
    await cleanup()
  }
})

test('a Replay of another day names the date of the current post', async () => {
  const { pane } = await openGraph([0, 247], 'en', T + 3 * 86_400)
  await click(req(pane, '[data-replay-control="start"]'))
  await type(req(pane, '[data-replay-slider]'), '2')
  assert.equal(summary(pane), '2 of 2 · #2 at 1/15/27, 5:04 AM (+4 min 07 s) 4 min 07 s after #1')
})
