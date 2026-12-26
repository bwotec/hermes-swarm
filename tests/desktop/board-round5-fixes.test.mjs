// Board expansion regressions: clicking Show more turns Follow off so polls and new arrivals
// do not yank the feed away from the expanded post, and Show less does not turn Follow back on.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, fakeFeedLayout, member, openPane, setup } from './harness.mjs'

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

function followChecked(pane) {
  return requireEl(pane, '[data-board-follow]').getAttribute('aria-checked')
}

function makeFivePosts(longSeq) {
  const longText = Array.from({ length: 25 }, (_, i) => `long #${longSeq} line ${i + 1}`).join('\n')
  return Array.from({ length: 5 }, (_, i) => {
    const seq = i + 1
    if (seq === longSeq) return { author: 'impl-1', text: longText }
    return { author: seq % 2 === 0 ? 'impl-1' : 'coordinator', text: `short post ${seq}` }
  })
}

async function openFivePostBoard(longSeq) {
  fakeFeedLayout({
    clientHeight: 300,
    clientWidth: 380,
    lineHeight: 20,
    bodyHeight: (_el, { seq }) => (seq === longSeq ? 500 : 40),
  })
  const env = await setup({
    swarms: [{ id: 'sw1', title: 'Ship', members, posts: makeFivePosts(longSeq) }],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

test('Show more on a 25-line latest post turns Follow off so an unchanged poll keeps the post top within 1 px', async () => {
  const { env, pane } = await openFivePostBoard(5)
  const feed = requireEl(pane, '[data-board-feed]')

  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.equal(followChecked(pane), 'true', 'Follow starts on')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Jump to latest starts hidden')

  assert.equal(foldedState(pane, 5), 'true', '25-line latest post #5 starts folded')
  const topBefore = offsetInFeed(pane, 5)
  assert.equal(topBefore, 0, 'folded #5 sits at the top of the newest-first feed')
  const scrollTopBefore = feed.scrollTop

  await click(requireEl(pane, '[data-seq="5"] [data-post-fold="more"]'))

  assert.equal(foldedState(pane, 5), null, 'post #5 unfolds after Show more')
  assert.equal(followChecked(pane), 'false', 'Show more turns Follow off')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Jump to latest stays hidden at the newest edge')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume shows with Follow off')
  const topAfterExpand = offsetInFeed(pane, 5)
  assert.ok(
    Math.abs(topAfterExpand - topBefore) <= 1,
    `expected #5 top within 1 px of ${topBefore} after Show more, got ${topAfterExpand}`,
  )

  await env.tick()

  const topAfterPoll = offsetInFeed(pane, 5)
  assert.ok(
    Math.abs(topAfterPoll - topBefore) <= 1,
    `expected #5 top within 1 px of ${topBefore} after unchanged poll, got ${topAfterPoll}`,
  )
  assert.equal(feed.scrollTop, scrollTopBefore, 'feed.scrollTop does not move on an unchanged poll')
  assert.equal(followChecked(pane), 'false', 'Follow stays off after unchanged poll')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Jump to latest stays hidden at the newest edge')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume stays shown after unchanged poll')
})

test('Show more on a 25-line latest post keeps the feed still when a new post arrives on the next poll', async () => {
  const { env, pane } = await openFivePostBoard(5)
  const feed = requireEl(pane, '[data-board-feed]')

  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Follow starts on with Jump to latest hidden')
  assert.equal(foldedState(pane, 5), 'true', '25-line latest post #5 starts folded')
  const topBefore = offsetInFeed(pane, 5)
  assert.equal(topBefore, 0, 'folded #5 sits at the top of the newest-first feed')
  const scrollTopBefore = feed.scrollTop

  await click(requireEl(pane, '[data-seq="5"] [data-post-fold="more"]'))
  assert.equal(foldedState(pane, 5), null, 'post #5 unfolds after Show more')

  env.backend.addPost('sw1', { author: 'verifier', text: 'new arrival' })
  await env.tick()

  assert.equal(absent(pane, '[data-seq="6"]'), false, 'new post #6 rendered')
  const topAfterArrival = offsetInFeed(pane, 5)
  assert.ok(
    Math.abs(topAfterArrival - topBefore) <= 1,
    `expected #5 top within 1 px of ${topBefore} after new post arrives, got ${topAfterArrival}`,
  )
  assert.equal(feed.scrollTop, scrollTopBefore + 80, 'scrollTop moves by the new post inserted above')

  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.equal(followChecked(pane), 'false', 'Follow switch reads false after Show more and new post')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume is shown')
})

test('Show more on an earlier long post turns Follow off and Show less does not turn Follow back on', async () => {
  const { env, pane } = await openFivePostBoard(4)
  const feed = requireEl(pane, '[data-board-feed]')

  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.equal(followChecked(pane), 'true', 'Follow starts on')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Jump to latest starts hidden')
  assert.equal(foldedState(pane, 4), 'true', 'earlier 25-line post #4 starts folded')

  const topBefore = offsetInFeed(pane, 4)
  assert.equal(topBefore, 80, 'folded #4 sits at 80 px from the top of the feed')
  const scrollTopBefore = feed.scrollTop

  await click(requireEl(pane, '[data-seq="4"] [data-post-fold="more"]'))

  assert.equal(foldedState(pane, 4), null, 'post #4 unfolds after Show more')
  assert.equal(followChecked(pane), 'false', 'Show more on earlier long post turns Follow off')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Jump to latest stays hidden at the newest edge')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume shows after Show more')

  await env.tick()

  const topAfterPoll = offsetInFeed(pane, 4)
  assert.ok(
    Math.abs(topAfterPoll - topBefore) <= 1,
    `expected #4 top within 1 px of ${topBefore} after poll, got ${topAfterPoll}`,
  )
  assert.equal(feed.scrollTop, scrollTopBefore, 'feed.scrollTop does not move on poll')

  await click(requireEl(pane, '[data-seq="4"] [data-post-fold="less"]'))

  assert.equal(foldedState(pane, 4), 'true', 'post #4 re-folds after Show less')
  assert.equal(followChecked(pane), 'false', 'Show less does not turn Follow back on')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'floating Latest hides at bottom after Show less')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume stays shown at bottom while Follow is off')
})
