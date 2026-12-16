// Board windowing scroll behaviours: anchor offset on folding Load earlier and top eviction, scroll-down reveal, arrival guards.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, fakeFeedLayout, member, openPane, scrollFeed, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const bottom = (feed) => feed.scrollHeight - feed.clientHeight
const pill = (pane) => textOf(el(pane, '[data-jump-latest]'))
const foldedState = (pane, seq) => el(pane, `[data-seq="${seq}"] [data-post-body]`).getAttribute('data-folded')
const offsetInFeed = (pane, seq) =>
  el(pane, `[data-seq="${seq}"]`).getBoundingClientRect().top - el(pane, '[data-board-feed]').getBoundingClientRect().top

async function openBoard(posts, layout = null) {
  if (layout) fakeFeedLayout(layout)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane, feed: el(pane, '[data-board-feed]') }
}

test('reading post keeps its offset when Load earlier reveals folding >5-line posts and when rows leave at the other end', async () => {
  const longSeqs = new Set([51, 52, 100, 149, 150])
  const longText = (seq) => Array.from({ length: 20 }, (_, i) => `long #${seq} line ${i + 1}`).join('\n')
  const posts = Array.from({ length: 350 }, (_, i) => {
    const seq = i + 1
    return { author: seq % 2 === 0 ? 'impl-1' : 'coordinator', text: longSeqs.has(seq) ? longText(seq) : `short ${seq}` }
  })
  const { env, pane, feed } = await openBoard(posts)

  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  let seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 151, 350])

  fakeFeedLayout({ clientHeight: 300, clientWidth: 360, lineHeight: 20, bodyHeight: (_el, { seq }) => (longSeqs.has(seq) ? 400 : 40), fast: true })
  await scrollFeed(pane, feed.scrollTop + offsetInFeed(pane, 180) - 35)
  assert.equal(offsetInFeed(pane, 180), 35)

  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), messagesCalls(env).length], [200, 51, 250, 0])
  assert.deepEqual([foldedState(pane, 51), foldedState(pane, 150), foldedState(pane, 151)], ['true', 'true', null])
  assert.equal(offsetInFeed(pane, 180), 35, 'reading post keeps exact offset after folding posts enter and bottom rows leave')

  await click(el(pane, '[data-jump-latest]'))
  await scrollFeed(pane, feed.scrollTop + offsetInFeed(pane, 300) - 45)
  assert.equal(offsetInFeed(pane, 300), 45)

  env.backend.addPosts('sw1', 3, 'verifier')
  await env.tick()
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 154, 353])
  assert.equal(offsetInFeed(pane, 300), 45, 'reading post keeps exact offset when arrivals drop rows at the top')
})

test('scrolling to the end of mounted rows reveals the next 100 loaded posts, holds position, and keeps pill until newest', async () => {
  const posts = Array.from({ length: 350 }, (_, i) => ({ author: 'impl-1', text: `p${i + 1}` }))
  const { env, pane, feed } = await openBoard(posts)
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  let seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 151, 350])

  fakeFeedLayout({ clientHeight: 300, postHeight: 100, fast: true })
  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), messagesCalls(env).length], [200, 1, 200, 0])
  assert.equal(absent(pane, '[data-jump-latest]'), false)

  await scrollFeed(pane, bottom(feed))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 101, 300])
  assert.deepEqual([offsetInFeed(pane, 200), absent(pane, '[data-jump-latest]')], [200, false])

  await scrollFeed(pane, bottom(feed))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 151, 350])
  assert.deepEqual([offsetInFeed(pane, 300), absent(pane, '[data-jump-latest]')], [200, false])

  await scrollFeed(pane, bottom(feed))
  assert.equal(absent(pane, '[data-jump-latest]'), true)
})

test('arrivals while reading away from newest or at the top of the window do not mount and increment the pill', async () => {
  const posts = Array.from({ length: 350 }, (_, i) => ({ author: 'impl-1', text: `p${i + 1}` }))
  const { env, pane, feed } = await openBoard(posts)
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  await click(button(pane, 'Load earlier'))
  assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [51, 250])

  fakeFeedLayout({ clientHeight: 300, postHeight: 100, fast: true })
  await scrollFeed(pane, feed.scrollTop + offsetInFeed(pane, 150) - 40)
  assert.equal(offsetInFeed(pane, 150), 40)
  env.backend.addPosts('sw1', 2, 'verifier')
  await env.tick()
  assert.deepEqual([shownSeqs(pane).length, shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [200, 51, 250])
  assert.deepEqual([offsetInFeed(pane, 150), pill(pane)], [40, 'Latest · 2 new'])

  await click(el(pane, '[data-jump-latest]'))
  assert.deepEqual([shownSeqs(pane).length, shownSeqs(pane)[0], shownSeqs(pane).at(-1), absent(pane, '[data-jump-latest]')], [200, 153, 352, true])

  await cleanup()

  const { env: env2, pane: pane2, feed: feed2 } = await openBoard(
    Array.from({ length: 250 }, (_, i) => ({ author: 'impl-1', text: `q${i + 1}` })),
    { clientHeight: 300, postHeight: 100, fast: true },
  )
  await scrollFeed(pane2, 0)
  const topOffset = offsetInFeed(pane2, 51)
  env2.backend.addPost('sw1', { author: 'verifier', text: 'held while reading #51' })
  await env2.tick()
  assert.deepEqual([shownSeqs(pane2).length, shownSeqs(pane2)[0], shownSeqs(pane2).at(-1)], [200, 51, 250])
  assert.deepEqual([offsetInFeed(pane2, 51), pill(pane2)], [topOffset, 'Latest · 1 new'])

  await click(el(pane2, '[data-jump-latest]'))
  assert.deepEqual([shownSeqs(pane2)[0], shownSeqs(pane2).at(-1)], [52, 251])

  await scrollFeed(pane2, feed2.scrollTop + offsetInFeed(pane2, 53))
  assert.equal(offsetInFeed(pane2, 53), 0)
  env2.backend.addPost('sw1', { author: 'verifier', text: 'mounts and drops #52' })
  await env2.tick()
  assert.deepEqual([shownSeqs(pane2).length, shownSeqs(pane2)[0], shownSeqs(pane2).at(-1)], [200, 53, 252])
  assert.deepEqual([offsetInFeed(pane2, 53), pill(pane2)], [0, 'Latest · 1 new'])

  env2.backend.addPost('sw1', { author: 'verifier', text: 'must not evict #53' })
  await env2.tick()
  assert.deepEqual([shownSeqs(pane2).length, shownSeqs(pane2)[0], shownSeqs(pane2).at(-1)], [200, 53, 252])
  assert.deepEqual([offsetInFeed(pane2, 53), pill(pane2)], [0, 'Latest · 2 new'])
})

test('remounting a previously jumped-to post never re-scrolls over the reading anchor or Jump to latest', async () => {
  const posts = Array.from({ length: 400 }, (_, i) => ({ author: 'impl-1', text: i === 399 ? 'see #180 and #250' : `p${i + 1}` }))
  const { env, pane, feed } = await openBoard(posts, { clientHeight: 300, postHeight: 100, fast: true })
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  await click(button(el(pane, '[data-seq="400"]'), '#180'))
  await click(el(pane, '[data-jump-latest]'))
  await scrollFeed(pane, feed.scrollTop + offsetInFeed(pane, 205) - 30)
  await click(button(pane, 'Load earlier'))
  assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1), offsetInFeed(pane, 205)], [101, 300, 30])

  await click(el(pane, '[data-jump-latest]'))
  await click(button(el(pane, '[data-seq="400"]'), '#250'))
  await click(button(pane, 'Load earlier'))
  await click(button(pane, 'Load earlier'))
  assert.equal(absent(pane, '[data-seq="250"]'), true)
  await click(el(pane, '[data-jump-latest]'))
  assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1), feed.scrollTop, absent(pane, '[data-jump-latest]')], [201, 400, bottom(feed), true])
  env.backend.addPost('sw1', { author: 'verifier', text: 'live 401' })
  await env.tick()
  assert.deepEqual([shownSeqs(pane).at(-1), feed.scrollTop, absent(pane, '[data-jump-latest]')], [401, bottom(feed), true])
})
