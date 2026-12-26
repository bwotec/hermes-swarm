// The Replay caption says in text which Members the current post reached, @all included, in both
// languages; the Board and the live view show no such line.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const T = 1_800_000_000
const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

const members = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
  member('late-1'),
]
const posts = [
  { author: 'coordinator', text: '@all kick off' },
  { author: 'impl-1', text: '@verifier halfway' },
  { author: 'verifier', text: 'thinking out loud' },
  { author: 'late-1', text: '@all joining now' },
]

const expected = {
  en: ['Reached @impl-1, @verifier', 'Reached @verifier', 'Reached no Member', 'Reached @coordinator, @impl-1, @verifier'],
  'pt-BR': [
    'Chegou a @impl-1, @verifier',
    'Chegou a @verifier',
    'Não chegou a nenhum Membro',
    'Chegou a @coordinator, @impl-1, @verifier',
  ],
}

for (const language of ['en', 'pt-BR']) {
  test(`the Replay caption names the Members the current post reached, @all included (${language})`, async () => {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
    const orig = env.backend.detail
    // late-1 enlists after the first @all post, so that broadcast never reached it.
    env.backend.detail = (swarm, query) => {
      const res = orig(swarm, query)
      if (res.members) res.members = res.members.map((m) => ({ ...m, created_at: m.name === 'late-1' ? T + 35 : T }))
      return res
    }
    env.backend.swarm('sw1').posts.forEach((post, i) => {
      post.created_at = T + 10 * (i + 1)
    })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()

    await click(req(pane, '[data-tab="graph"]'))
    assert.equal(absent(pane, '[data-replay-reached]'), true, 'the live view has no reached line')
    await click(req(pane, '[data-replay-control="start"]'))
    const reached = []
    for (const k of ['1', '2', '3', '4']) {
      await type(req(pane, '[data-replay-slider]'), k)
      const caption = req(pane, '[data-replay-caption]')
      assert.equal(caption.getAttribute('data-seq'), k)
      reached.push(textOf(req(caption, '[data-replay-reached]')))
    }
    assert.deepEqual(reached, expected[language])

    await click(req(pane, '[data-tab="board"]'))
    assert.equal(absent(pane, '[data-board-feed] [data-replay-reached]'), true, 'the Board header is unchanged')
  })
}
