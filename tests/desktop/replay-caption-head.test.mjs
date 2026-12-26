// The Replay caption's post header matches the Board's: author, routing, a <time> stamp with the
// same hover, and the post's accessible name.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const T = 1_800_000_000 // 2027-01-15 05:00:00 in the harness zone
const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

/** The header fields both views must agree on, read from `scope` (a Board post or the caption). */
function header(scope) {
  const stamp = req(scope, '[data-post-stamp]')
  return {
    author: textOf(req(scope, '[data-post-author]')),
    routing: textOf(req(scope, '[data-post-routing]')),
    recipients: [...scope.querySelectorAll('[data-post-routing] [data-post-recipient]')].map(textOf),
    stamp: textOf(stamp),
    hover: stamp.getAttribute('title'),
    datetime: req(stamp, '[data-post-clock] time').getAttribute('datetime'),
    name: scope.getAttribute('aria-label'),
  }
}

const expected = {
  en: {
    author: 'Worker @impl-1',
    routing: '→ @verifier, @coordinator',
    recipients: ['@verifier,', '@coordinator'],
    stamp: '#2 · 5:01 AM',
    hover: '#2 · Jan 15, 2027, 5:01:30 AM',
    datetime: '2027-01-15T08:01:30.000Z',
    name: 'Post #2 by @impl-1',
    boardName: 'Post #2 by @impl-1 to @verifier, @coordinator, Jan 15, 2027, 5:01:30 AM',
  },
  'pt-BR': {
    author: 'Worker @impl-1',
    routing: '→ @verifier, @coordinator',
    recipients: ['@verifier,', '@coordinator'],
    stamp: '#2 · 05:01',
    hover: '#2 · 15 de jan. de 2027, 05:01:30',
    datetime: '2027-01-15T08:01:30.000Z',
    name: 'Post #2 de @impl-1',
    boardName: 'Post #2 de @impl-1 para @verifier, @coordinator, 15 de jan. de 2027, 05:01:30',
  },
}

for (const language of ['en', 'pt-BR']) {
  test(`the Replay caption header equals the Board header of the same post (${language})`, async () => {
    const posts = [
      { author: 'coordinator', text: '@impl-1 start' },
      { author: 'impl-1', text: '@verifier @coordinator ready for review' },
      { author: 'verifier', text: '@impl-1 approved' },
    ]
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
    const sw = env.backend.swarm('sw1')
    sw.created_at = T
    sw.posts.forEach((post, i) => {
      post.created_at = T + 45 * (i + 1)
    })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()

    await click(req(pane, '[data-tab="board"]'))
    const board = header(req(pane, '[data-board-feed] [data-seq="2"]'))
    const { boardName, ...shared } = expected[language]
    assert.deepEqual(board, { ...shared, name: boardName }, 'the Board header')

    await click(req(pane, '[data-tab="graph"]'))
    await click(req(pane, '[data-replay-control="start"]'))
    await type(req(pane, '[data-replay-slider]'), '2')
    const caption = req(pane, '[data-replay-caption]')
    assert.equal(caption.getAttribute('data-seq'), '2')
    assert.deepEqual(header(caption), shared, 'the Replay caption header')
    assert.equal(textOf(req(caption, '[data-replay-caption-seq]')), '#2', 'the caption stamp still opens the post')
  })
}
