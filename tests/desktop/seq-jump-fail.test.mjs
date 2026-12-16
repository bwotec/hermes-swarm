// #seq jump failure paths: missing post, 503 with Retry keeping Board, 401 poll refusal, zero unhandled rejections.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, click, fakeBackend, scrollFeed, textOf } from './harness.mjs'
import {
  ROSTER,
  assertLanded,
  assertNotice,
  holdMessages,
  httpErr,
  jumpNotice,
  makePosts,
  messagesCalls,
  openBoard,
  req,
  shownSeqs,
  teardown,
  trackUnhandled,
} from './seq-jump.mjs'

afterEach(teardown)

test('missing post (#999, #11, or covered gap) gives one notice, 0 requests, no focusSeq published, and no unhandled rejection', async () => {
  const rejected = await trackUnhandled(async () => {
    const posts = makePosts(10, (seq) => (seq === 10 ? { author: 'coordinator', text: 'see #999 #11 #5' } : null))
    const { env, pane } = await openBoard({ posts })
    env.clearCalls()

    await click(req(pane, '[data-seq="10"] [data-seq-ref="999"]'))
    assert.deepEqual(messagesCalls(env), [], '#999 sends 0 requests')
    assert.equal(absent(pane, '[data-focused="true"]'), true, '#999 marks nothing focused')
    assertNotice(pane, 'Post #999 is not on this Board.', null)

    // Missing #11 must not publish focusSeq=11 (a later arrival of #11 stays unfocused).
    await click(req(pane, '[data-seq="10"] [data-seq-ref="11"]'))
    assert.deepEqual(messagesCalls(env), [], '#11 sends 0 requests')
    assert.equal(jumpNotice(pane).text, 'Post #11 is not on this Board.')
    env.backend.addPost('sw1', { author: 'impl-1', text: 'arrived eleven' })
    await env.tick()
    assert.equal(req(pane, '[data-seq="11"]').getAttribute('data-focused'), null, 'arrived #11 is not focused')
    await teardown()

    // Gap inside a covered history range (#5 absent in [1..10]) is missing with 0 requests.
    const backend = fakeBackend({ swarms: [{ id: 'sw1', title: 'Ship', members: ROSTER, posts }] })
    backend.swarm('sw1').posts = backend.swarm('sw1').posts.filter((p) => p.seq !== 5)
    const gap = await openBoard({}, { backend })
    gap.env.clearCalls()
    await click(req(gap.pane, '[data-seq="10"] [data-seq-ref="5"]'))
    assert.deepEqual(messagesCalls(gap.env), [], 'covered gap #5 sends 0 requests')
    assertNotice(gap.pane, 'Post #5 is not on this Board.', null)
  })
  assert.deepEqual(rejected, [], 'zero unhandled rejections on missing post')
})

test('a 503 on the jump page keeps the Board mounted with no alert, shows failed notice with Retry, and Retry lands', async () => {
  const rejected = await trackUnhandled(async () => {
    const posts = makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null))
    const { env, pane } = await openBoard({ posts })
    env.backend.failNext = httpErr(503, 'db_unavailable', 'down')

    await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
    assert.equal(absent(pane, '[data-board-feed]'), false, 'Board feed stays mounted')
    assert.equal(shownSeqs(pane).length, 200, 'all 200 posts stay mounted')
    assert.equal(absent(pane, '[role="alert"]'), true, 'no global error alert replaces the Board')
    assertNotice(pane, 'Could not load post #3.', 'Retry')

    await click(req(pane, '[data-board-jump-notice] [data-board-jump-action]'))
    assertLanded(pane, 3, '#3 landed after Retry')
    assert.equal(jumpNotice(pane).present, false, 'failed notice cleared after Retry lands')
  })
  assert.deepEqual(rejected, [], 'zero unhandled rejections on 503 jump failure')
})

test('503 Retry stays on #250 and does not snap back to bottom when notice unmount fires a bottom scroll event', async () => {
  const rejected = await trackUnhandled(async () => {
    const posts = makePosts(600, (seq) => (seq === 600 ? { author: 'coordinator', text: 'see #250' } : null))
    const { env, pane } = await openBoard({ posts }, { layout: { clientHeight: 300, postHeight: 100, fast: true } })
    const orig = env.backend.handle.bind(env.backend)
    let failedOnce = false
    env.backend.handle = (p, opts) => {
      if (!failedOnce && p.includes('before_seq=301')) {
        failedOnce = true
        throw httpErr(503, 'db_unavailable', 'down')
      }
      return orig(p, opts)
    }

    await click(req(pane, '[data-seq="600"] [data-seq-ref="250"]'))
    assertNotice(pane, 'Could not load post #250.', 'Retry')

    const ctrl = holdMessages(env)
    await click(req(pane, '[data-board-jump-notice] [data-board-jump-action]'))
    assert.equal(ctrl.count(), 1, 'retry page held')
    const feed = req(pane, '[data-board-feed]')
    await scrollFeed(pane, feed.scrollHeight - feed.clientHeight)
    await ctrl.releaseAll()

    assertLanded(pane, 250, '#250 landed after Retry')
    const bottom = feed.scrollHeight - feed.clientHeight
    assert.equal(feed.scrollTop < bottom - 40, true, `expected #250 not snapped to bottom (scrollTop=${feed.scrollTop}, bottom=${bottom})`)
    const top = req(pane, '[data-seq="250"]').getBoundingClientRect().top - feed.getBoundingClientRect().top
    assert.equal(top >= 0 && top < feed.clientHeight, true, `expected #250 inside [0, ${feed.clientHeight}), got ${top}`)
  })
  assert.deepEqual(rejected, [], 'zero unhandled rejections on 503 Retry bottom-scroll regression')
})

test('a 401 poll refusal while the jump page is held shows the refusal alert, not generic, ends jump silently without throwing', async () => {
  const rejected = await trackUnhandled(async () => {
    const posts = makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null))
    const { env, pane } = await openBoard({ posts })
    const ctrl = holdMessages(env)
    await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
    assert.equal(ctrl.count(), 1, 'jump page held')

    const orig = env.backend.handle
    env.backend.handle = (p, opts) => {
      if (!p.includes('/messages')) throw httpErr(401, 'unauthorized', 'denied')
      return orig(p, opts)
    }
    await env.tick()
    await ctrl.rejectAll(httpErr(401, 'unauthorized', 'denied'))

    const alertText = textOf(pane.querySelector('[role="alert"]'))
    assert.match(alertText, /refused access for the active profile/i, `expected refusal alert, got "${alertText}"`)
    assert.doesNotMatch(alertText, /Could not reach the Swarm Board backend/i, 'must not show generic alert')
    assert.equal(jumpNotice(pane).present, false, 'jump ends silently without a jump notice')
  })
  assert.deepEqual(rejected, [], 'zero unhandled rejections on 401 poll refusal during held jump')
})
