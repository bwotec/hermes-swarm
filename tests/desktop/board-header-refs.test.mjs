// Board Replies to omits refs already rendered inline in the post body (including folded bodies).
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { click, fakeFeedLayout, textOf } from './harness.mjs'
import { cleanupHeader, el, openBoard, postOf } from './board-header.mjs'

afterEach(cleanupHeader)

function refButtons(post) {
  const body = el(post, '[data-post-body]')
  const inBody = [...body.querySelectorAll('[data-seq-ref]')]
  const inReplies = [...post.querySelectorAll('[data-seq-ref]')].filter((b) => !body.contains(b))
  return { inBody, inReplies }
}

test('inline #seq is omitted from Replies to, remaining refs keep stored order, and both jump', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: 'first post' },
    { author: 'impl-1', text: 'second post' },
    { author: 'verifier', text: 'third post' },
    { author: 'impl-1', text: 'see #2', refs: [2, 1] },
    { author: 'verifier', text: 'about #2', refs: [3, 2, 1] },
  ])

  const row4 = postOf(pane, 4)
  const { inBody: body4, inReplies: replies4 } = refButtons(row4)
  assert.deepEqual(body4.map(textOf), ['#2'])
  assert.deepEqual(replies4.map(textOf), ['#1'])
  assert.equal(textOf(row4).includes('Replies to'), true)

  await click(body4[0])
  assert.equal(postOf(pane, 2).getAttribute('data-focused'), 'true')

  await click(replies4[0])
  assert.equal(postOf(pane, 1).getAttribute('data-focused'), 'true')

  const row5 = postOf(pane, 5)
  const { inBody: body5, inReplies: replies5 } = refButtons(row5)
  assert.deepEqual(body5.map(textOf), ['#2'])
  assert.deepEqual(replies5.map(textOf), ['#3', '#1'])
})

test('when every stored ref appears inline in the post body, no Replies to row renders', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: 'origin' },
    { author: 'impl-1', text: 'follow-up' },
    { author: 'verifier', text: 'checked #1 and #2', refs: [1, 2] },
  ])

  const row3 = postOf(pane, 3)
  const { inBody, inReplies } = refButtons(row3)
  assert.deepEqual(inBody.map(textOf), ['#1', '#2'])
  assert.deepEqual(inReplies.map(textOf), [])
  assert.equal(textOf(row3).includes('Replies to'), false)
})

test('a folded post body still counts its inline #seq refs and omits them from Replies to', async () => {
  fakeFeedLayout({
    clientHeight: 300,
    clientWidth: 360,
    lineHeight: 20,
    bodyHeight: (_el, { seq }) => (seq >= 3 ? 400 : 40),
  })
  const foldedWith = (tail) =>
    [...Array.from({ length: 17 }, (_, i) => `detail line ${i + 1}`), tail, 'closing line'].join('\n')

  const { pane } = await openBoard([
    { author: 'coordinator', text: 'origin' },
    { author: 'impl-1', text: 'middle' },
    { author: 'verifier', text: foldedWith('see #2 in folded tail'), refs: [2, 1] },
    { author: 'verifier', text: foldedWith('covers #2 and #1 in folded tail'), refs: [2, 1] },
  ])

  const row3 = postOf(pane, 3)
  assert.equal(el(row3, '[data-post-body]').getAttribute('data-folded'), 'true')
  const { inBody: body3, inReplies: replies3 } = refButtons(row3)
  assert.deepEqual(body3.map(textOf), ['#2'])
  assert.deepEqual(replies3.map(textOf), ['#1'])
  assert.equal(textOf(row3).includes('Replies to'), true)

  const row4 = postOf(pane, 4)
  assert.equal(el(row4, '[data-post-body]').getAttribute('data-folded'), 'true')
  const { inBody: body4, inReplies: replies4 } = refButtons(row4)
  assert.deepEqual(body4.map(textOf), ['#2', '#1'])
  assert.deepEqual(replies4.map(textOf), [])
  assert.equal(textOf(row4).includes('Replies to'), false)
})
