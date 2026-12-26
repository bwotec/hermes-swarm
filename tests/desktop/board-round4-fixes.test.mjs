// Board scroll-anchor regressions: keep the reading post anchored across "Load earlier" when newly
// prepended long posts fold on Commit 2 (including scrollTop === 0 and near-bottom clamping).
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  hasButton,
  member,
  openPane,
  scrollFeed,
  setup,
} from './harness.mjs'

afterEach(cleanup)

const members = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

function offsetInFeed(pane, seq) {
  const feed = requireEl(pane, '[data-board-feed]')
  const post = requireEl(pane, `[data-seq="${seq}"]`)
  return post.getBoundingClientRect().top - feed.getBoundingClientRect().top
}

function foldedState(pane, seq) {
  return requireEl(pane, `[data-seq="${seq}"] [data-post-body]`).getAttribute('data-folded')
}

function makeSwarmPosts() {
  const longText = (seq) => Array.from({ length: 20 }, (_, i) => `long #${seq} line ${i + 1}`).join('\n')
  return Array.from({ length: 203 }, (_, i) => {
    const seq = i + 1
    if (seq === 1 || seq === 2) return { author: 'impl-1', text: longText(seq) }
    if (seq === 3) return { author: 'verifier', text: 'short post 3' }
    return { author: seq % 2 === 0 ? 'impl-1' : 'coordinator', text: `short post ${seq}` }
  })
}

async function openPrependBoard() {
  fakeFeedLayout({
    clientHeight: 300,
    clientWidth: 360,
    lineHeight: 20,
    bodyHeight: (_el, { seq }) => (seq === 1 || seq === 2 ? 400 : 40),
    fast: true,
  })
  const env = await setup({
    swarms: [{ id: 'sw1', title: 'Ship', members, posts: makeSwarmPosts() }],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

test('Load earlier with folding long posts keeps mid-feed reading post anchored and survives a live post', async () => {
  const { env, pane } = await openPrependBoard()
  const feed = requireEl(pane, '[data-board-feed]')

  assert.equal(absent(pane, '[data-seq="3"]'), true, 'initial window holds #4..#203')
  assert.equal(absent(pane, '[data-seq="4"]'), false)

  // Scroll so post #50 sits at offset 29 px from the top of the feed.
  const targetTop = feed.scrollTop + offsetInFeed(pane, 50) - 29
  assert.ok(targetTop > 0, 'mid-feed scrollTop is strictly positive')
  await scrollFeed(pane, targetTop)

  const offsetBefore = offsetInFeed(pane, 50)
  assert.equal(offsetBefore, 29)

  await click(button(pane, 'Load earlier'))

  assert.equal(foldedState(pane, 1), 'true', 'long post #1 folds')
  assert.equal(foldedState(pane, 2), 'true', 'long post #2 folds')
  assert.equal(foldedState(pane, 3), null, 'short post #3 does not fold')
  assert.equal(
    offsetInFeed(pane, 50),
    offsetBefore,
    'post #50 keeps its exact offset after prepended long posts fold',
  )

  env.backend.addPost('sw1', { author: 'verifier', text: 'live post 204' })
  await env.tick()
  assert.equal(absent(pane, '[data-seq="204"]'), true, 'live post #204 stays outside the mounted window')
  assert.equal(hasButton(pane, 'Latest · 1 new'), true, 'live post #204 counted on the pill')
  assert.equal(
    offsetInFeed(pane, 50),
    offsetBefore,
    'post #50 stays at 29 px after a live post arrives',
  )
})

test('Load earlier from the older edge keeps post #4 at its offset after appended long posts fold', async () => {
  const { pane } = await openPrependBoard()
  const feed = requireEl(pane, '[data-board-feed]')

  await scrollFeed(pane, feed.scrollHeight - feed.clientHeight)
  assert.equal(feed.scrollTop, feed.scrollHeight - feed.clientHeight)

  const offsetBefore = offsetInFeed(pane, 4)
  assert.equal(offsetBefore, 188, 'post #4 sits above the 32 px Load earlier wrapper at the bottom')

  await click(button(pane, 'Load earlier'))

  assert.equal(foldedState(pane, 1), 'true', 'long post #1 folds')
  assert.equal(foldedState(pane, 2), 'true', 'long post #2 folds')
  assert.equal(foldedState(pane, 3), null, 'short post #3 does not fold')
  assert.equal(
    offsetInFeed(pane, 4),
    offsetBefore,
    'post #4 keeps its offset after appended long posts fold',
  )
})

test('Load earlier scrolled near the newest edge keeps reading post anchored when older folds enter and top rows leave', async () => {
  const { pane } = await openPrependBoard()
  const feed = requireEl(pane, '[data-board-feed]')

  // 300 px below the newest edge (outside NEAR_BOTTOM_PX): #201..#203 sit above the viewport
  // and leave under the 200-post window while the older long posts enter at the bottom.
  await scrollFeed(pane, 300)
  assert.equal(hasButton(pane, 'Latest'), true, 'viewer is scrolled down from the newest edge')
  const reader = [...pane.querySelectorAll('[data-seq]')].find(
    (node) => node.getBoundingClientRect().top >= feed.getBoundingClientRect().top,
  )
  if (!reader) throw new Error('missing reading post')
  const readerSeq = reader.getAttribute('data-seq')
  const offsetBefore = offsetInFeed(pane, readerSeq)
  assert.equal(offsetBefore, 20, `post #${readerSeq} sits in view 20 px below the top of the feed`)

  await click(button(pane, 'Load earlier'))

  assert.equal(foldedState(pane, 1), 'true', 'long post #1 folds')
  assert.equal(foldedState(pane, 2), 'true', 'long post #2 folds')
  assert.equal(foldedState(pane, 3), null, 'short post #3 does not fold')
  assert.equal(
    offsetInFeed(pane, readerSeq),
    offsetBefore,
    `post #${readerSeq} keeps its 20 px offset while older folds enter and top rows leave`,
  )
})
