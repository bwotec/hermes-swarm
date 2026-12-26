// #seq jump visit mark & Cursors unchanged across jumps, scroll/Latest unlock, reduced motion, single notice insert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, click, member, memberRow, readMarkKey, scrollFeed, settle, type } from './harness.mjs'
import { READ_MARK_DELAY_MS, httpErr, jumpNotice, makePosts, onTeardown, openBoard, openSwarm, readerScrollFeed, req, teardown } from './seq-jump.mjs'

const trackedEnvs = []
afterEach(async () => {
  for (const env of trackedEnvs.splice(0)) {
    assert.equal(env.calls.every((c) => !c.opts?.method || c.opts.method === 'GET'), true, 'only GET requests allowed')
  }
  await teardown()
})

function markFixture() {
  return {
    members: [
      member('coordinator', { role: 'coordinator' }),
      member('impl-1', { last_post_seq: 9 }),
      member('verifier', { role: 'verifier', last_post_seq: 10 }),
    ],
    posts: makePosts(10, (seq) =>
      seq === 1
        ? { author: 'coordinator', text: 'see #9 and #10' }
        : seq === 9
          ? { author: 'impl-1', text: '@coordinator see #10' }
          : seq === 10
            ? { author: 'verifier', text: '@coordinator see #9' }
            : null,
    ),
    stall: { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 },
  }
}

test('jumps to #9 and #10 from Board, Members, Replay caption, and Stall pill keep mark 1 and divider, until scroll or Latest', async () => {
  const { env, pane } = await openSwarm(markFixture(), { layout: { clientHeight: 300, postHeight: 100 } })
  trackedEnvs.push(env)
  env.ctx.storage.set(readMarkKey(), 1)

  const checkHeld = async (label) => {
    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.equal(env.ctx.storage.get(readMarkKey(), null), 1, `${label}: mark stays 1`)
    assert.equal(absent(pane, '[data-unread-divider]'), false, `${label}: unread divider stays`)
  }

  await click(req(pane, '[data-tab="board"]'))
  await scrollFeed(pane, 0)
  await click(req(pane, '[data-seq="1"] [data-seq-ref="9"]'))
  await checkHeld('Board #9')
  await click(req(pane, '[data-seq="9"] [data-seq-ref="10"]'))
  await checkHeld('Board #10')

  for (const [who, seq] of [['impl-1', 9], ['verifier', 10]]) {
    await click(req(pane, '[data-tab="members"]'))
    await click(req(memberRow(pane, who), '[data-member-control="last-post"]'))
    await checkHeld(`Members #${seq}`)
  }

  for (const [label, sel] of [['Replay stamp #10', '[data-replay-caption-seq]'], ['Replay body #9', '[data-seq-ref="9"]']]) {
    await click(req(pane, '[data-tab="graph"]'))
    await click(req(pane, '[data-replay-control="back"]'))
    await type(req(pane, '[data-replay-slider]'), '10')
    await click(req(req(pane, '[data-replay-caption]'), sel))
    await checkHeld(label)
  }

  await click(req(pane, '[data-tab="overview"]'))
  await click(req(pane, '[data-stall-pill]'))
  await checkHeld('Stall pill #10')

  await readerScrollFeed(pane, 10_000)
  await readerScrollFeed(pane, 0)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 1, 'mark waits for dwell after returning to the newest edge')
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 10, 'scroll away then back to the top advances mark')

  env.ctx.storage.set(readMarkKey(), 1)
  await click(req(pane, '[data-tab="members"]'))
  await click(req(memberRow(pane, 'impl-1'), '[data-member-control="last-post"]'))
  await checkHeld('before Latest')
  assert.equal(absent(pane, '[data-jump-latest]'), false, 'floating Latest stays visible away from the newest edge while held')
  await click(req(pane, '[data-board-resume]'))
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 10, 'Latest advances mark after dwell')
})

test('failed and missing jumps from Members leave visit mark at 1', async () => {
  for (const [label, count, target, fail, expectedText] of [
    ['missing', 10, 99, false, 'Post #99 is not on this Board.'],
    ['failed', 230, 3, true, 'Could not load post #3.'],
  ]) {
    const members = [member('coordinator', { role: 'coordinator' }), member('impl-1', { last_post_seq: target })]
    const { env, pane } = await openSwarm({ members, posts: makePosts(count) }, { layout: { clientHeight: 300, postHeight: 100, fast: true } })
    trackedEnvs.push(env)
    env.ctx.storage.set(readMarkKey(), 1)
    await click(req(pane, '[data-tab="members"]'))
    if (fail) env.backend.failNext = httpErr(503, 'db_unavailable')
    await click(req(memberRow(pane, 'impl-1'), '[data-member-control="last-post"]'))
    assert.equal(jumpNotice(pane).text, expectedText, `${label}: notice shown`)
    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.equal(env.ctx.storage.get(readMarkKey(), null), 1, `${label}: mark stays 1`)
    if (!fail) assert.equal(absent(pane, '[data-unread-divider]'), false, `${label}: divider stays`)
    await teardown()
  }
})

test('reduced motion never passes smooth scroll, and notice sentence is inserted once across poll and fold', async () => {
  const savedMatchMedia = window.matchMedia
  window.matchMedia = (q) => ({ matches: q === '(prefers-reduced-motion: reduce)', media: q })
  onTeardown(() => { window.matchMedia = savedMatchMedia })

  const longText = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
  const posts = makePosts(10, (seq) =>
    seq === 1 ? { author: 'impl-1', text: longText } : seq === 10 ? { author: 'coordinator', text: 'see #2 and #999' } : null,
  )
  const { env, pane } = await openBoard(
    { posts },
    { layout: { clientHeight: 340, clientWidth: 360, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq === 1 ? 400 : 40), fast: true } },
  )
  trackedEnvs.push(env)

  const scrollOpts = []
  const origScroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = function scrollIntoView(opts) {
    if (this.getAttribute?.('data-seq') === '2') scrollOpts.push(opts ?? null)
    return origScroll.call(this, opts)
  }
  onTeardown(() => { HTMLElement.prototype.scrollIntoView = origScroll })

  await click(req(pane, '[data-seq="10"] [data-seq-ref="2"]'))
  assert.equal(scrollOpts.length >= 1, true, 'jump scrolled #2 into view')
  assert.equal(scrollOpts.every((o) => o?.behavior !== 'smooth'), true, 'no smooth scroll under reduced motion')

  let insertions = 0
  const observer = new window.MutationObserver((records) => {
    for (const r of records) {
      if (!r.addedNodes.length) continue
      const added = [...r.addedNodes].some(
        (n) => n.nodeType === 1 && (n.matches?.('[data-board-jump-notice]') || n.querySelector?.('[data-board-jump-notice]')),
      )
      if (added || r.target.closest?.('[data-board-jump-notice]')) insertions += 1
    }
  })
  observer.observe(pane, { childList: true, subtree: true })
  onTeardown(() => observer.disconnect())

  await click(req(pane, '[data-seq="10"] [data-seq-ref="999"]'))
  await settle()
  assert.equal(jumpNotice(pane).text, 'Post #999 is not on this Board.')
  assert.equal(insertions, 1, 'notice sentence inserted once')

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival during notice' })
  await env.tick()
  await click(req(pane, '[data-seq="1"] [data-post-fold="more"]'))
  assert.equal(jumpNotice(pane).text, 'Post #999 is not on this Board.')
  assert.equal(insertions, 1, 'notice sentence not re-inserted across poll and fold')
})
