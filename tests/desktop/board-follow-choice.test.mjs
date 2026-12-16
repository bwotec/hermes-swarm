// Follow is a choice kept across scroll, resize, jumps, paging, and filters; new arrivals never move a scrolled-up or Follow-off reader.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, absent, act, button, cleanup, click, fakeFeedLayout, member, memberRow, openMembers, openPane, scrollFeed, setup, textOf, type } from './harness.mjs'
import { clearScopeByChip, setScopeFrom } from './board-scope.mjs'

afterEach(cleanup)

const { READ_MARK_DELAY_MS } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const bottom = (feed) => feed.scrollHeight - feed.clientHeight
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const follow = (pane) => el(pane, '[data-board-follow]').getAttribute('aria-checked')
const pill = (pane) => textOf(el(pane, '[data-jump-latest]'))
const makePosts = (n) => Array.from({ length: n }, (_, i) => ({ author: (i + 1) % 3 === 0 ? 'verifier' : 'impl-1', text: i + 1 === n ? 'see #2' : i === 4 ? 'unique needle' : `p${i + 1}` }))
const arrive = async (env, n, author = 'impl-1') => { env.backend.addPosts('sw1', n, author); await env.tick() }

async function openBoard(posts, layout = { clientHeight: 300, postHeight: 100 }, openFilters = true, savedMark = null) {
  const handle = fakeFeedLayout(layout)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick(); if (savedMark !== null) env.ctx.storage.set('readMark.sw1', savedMark)
  await click(button(pane, 'Board'))
  if (openFilters) await click(el(pane, '[data-board-filter-toggle]'))
  return { env, pane, feed: el(pane, '[data-board-feed]'), layout: handle }
}

async function openFiltered(savedMark = null) {
  const res = await openBoard(makePosts(18), undefined, true, savedMark); await setScopeFrom(res.pane, 'verifier'); assert.equal(bottom(res.feed) > 0, true); return res
}

test('Follow survives scroll up, off-at-bottom, width resize, and turns on via Jump to latest', async () => {
  const origRO = globalThis.ResizeObserver
  let onResize = null
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb }
    observe(t) { if (t?.hasAttribute?.('data-board-feed')) onResize = this.cb }
    unobserve() {}
    disconnect() {}
  }
  try {
    const { pane, feed, layout } = await openBoard(makePosts(10), {
      clientHeight: 300, clientWidth: 590, lineHeight: 20, bodyHeight: (_el, { width }) => (width <= 400 ? 140 : 40),
    })
    const resize = (width, scroll = false) => {
      layout.setWidth(width)
      return act(async () => {
        onResize?.([{ target: feed, contentRect: { width } }])
        if (scroll) feed.dispatchEvent(new window.Event('scroll'))
      })
    }
    assert.deepEqual([follow(pane), absent(pane, '[data-jump-latest]')], ['true', true])
    await scrollFeed(pane, 100)
    assert.deepEqual([follow(pane), absent(pane, '[data-jump-latest]')], ['true', false])
    await resize(360)
    assert.equal(follow(pane), 'true')
    await click(el(pane, '[data-board-follow]'))
    await scrollFeed(pane, 10_000)
    assert.deepEqual(
      [feed.scrollTop, follow(pane), absent(pane, '[data-jump-latest]'), absent(pane, '[data-board-resume]')],
      [bottom(feed), 'false', true, false],
    )
    await resize(590, true)
    assert.equal(follow(pane), 'false')
    await scrollFeed(pane, 100)
    await click(el(pane, '[data-jump-latest]'))
    assert.deepEqual([follow(pane), feed.scrollTop, absent(pane, '[data-jump-latest]')], ['true', bottom(feed), true])
  } finally {
    if (origRO === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origRO
  }
})

test('Follow stays unchanged on #seq jumps, jump-opened Board, Load earlier, filters, and search', async () => {
  const { pane, feed } = await openBoard(makePosts(10))
  await click(button(el(pane, '[data-seq="10"]'), '#2'))
  assert.deepEqual([feed.scrollTop < bottom(feed), follow(pane)], [true, 'true'])
  const filters = [
    [() => type(el(pane, '[data-board-search]'), 'needle'), () => type(el(pane, '[data-board-search]'), '')],
    [() => setScopeFrom(pane, 'verifier'), () => clearScopeByChip(pane, 'verifier')],
    [() => click(el(pane, '[data-member-chip="verifier"]')), () => click(el(pane, '[data-member-chip="verifier"]'))],
  ]
  for (const want of ['true', 'false']) {
    if (want === 'false') { await click(el(pane, '[data-board-follow]')); await scrollFeed(pane, 200) }
    for (const [on, off] of filters) { await on(); assert.equal(follow(pane), want); await off() }
    assert.equal(follow(pane), want)
  }
  await cleanup()
  const { pane: paged } = await openBoard(makePosts(201), undefined, false)
  await scrollFeed(paged, 0)
  await click(button(paged, 'Load earlier'))
  await click(el(paged, '[data-board-filter-toggle]'))
  assert.deepEqual([absent(paged, '[data-seq="1"]'), follow(paged)], [false, 'true'])
  await cleanup()
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const { pane: jumpPane } = await openMembers({ swarm: { members: [member('impl-1', { last_post_seq: 1 })], posts: makePosts(10) } })
  await click(button(memberRow(jumpPane, 'impl-1'), '#1'))
  await click(el(jumpPane, '[data-board-filter-toggle]'))
  assert.deepEqual([el(jumpPane, '[data-board-feed]').scrollTop, absent(jumpPane, '[data-jump-latest]'), follow(jumpPane)], [0, false, 'true'])
})

test('No move (unfiltered): scrolled-up Follow holds scrollTop, resumes at bottom, and Follow off stays put', async () => {
  const { env, pane, feed } = await openBoard(makePosts(10))
  await scrollFeed(pane, 200)
  await arrive(env, 3)
  assert.deepEqual([absent(pane, '[data-seq="13"]'), feed.scrollTop, follow(pane)], [false, 200, 'true'])
  await scrollFeed(pane, 10_000)
  const atThree = bottom(feed)
  await arrive(env, 1, 'verifier')
  assert.deepEqual([bottom(feed) > atThree, feed.scrollTop], [true, bottom(feed)])
  await click(el(pane, '[data-board-follow]'))
  const beforeOff = bottom(feed)
  await arrive(env, 1)
  assert.deepEqual([bottom(feed) > beforeOff, feed.scrollTop, follow(pane)], [true, beforeOff, 'false'])
})

test('No move (filtered): overflowing filter holds scrollTop for Follow on scrolled up and Follow off at bottom', async () => {
  const { env, pane, feed } = await openBoard(makePosts(18))
  await setScopeFrom(pane, 'verifier')
  assert.equal(bottom(feed) > 0, true)
  await scrollFeed(pane, 100)
  await env.tick()
  assert.deepEqual([feed.scrollTop, follow(pane), absent(pane, '[data-jump-latest]')], [100, 'true', false])
  await arrive(env, 1, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="19"]'), feed.scrollTop, pill(pane)], [false, 100, 'Latest · 1 new'])
  await clearScopeByChip(pane, 'verifier')
  assert.deepEqual([feed.scrollTop < bottom(feed), follow(pane), absent(pane, '[data-jump-latest]')], [true, 'true', false])
  await click(el(pane, '[data-jump-latest]'))
  await setScopeFrom(pane, 'verifier')
  const before = bottom(feed)
  await click(el(pane, '[data-board-follow]'))
  await arrive(env, 1, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="20"]'), bottom(feed) > before, feed.scrollTop, follow(pane), pill(pane)], [false, true, before, 'false', 'Latest · 1 new'])
})

test('Filtered scroll to end (Follow on): clears pill and follows matching arrivals', async () => {
  const { env, pane, feed } = await openFiltered()
  await scrollFeed(pane, 100); await arrive(env, 2, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="19"]'), absent(pane, '[data-seq="20"]'), feed.scrollTop, pill(pane), follow(pane)], [false, false, 100, 'Latest · 2 new', 'true'])
  await scrollFeed(pane, 10_000)
  assert.deepEqual([feed.scrollTop, absent(pane, '[data-jump-latest]'), follow(pane)], [bottom(feed), true, 'true'])
  const before = bottom(feed); await arrive(env, 2, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="21"]'), absent(pane, '[data-seq="22"]'), bottom(feed) > before, feed.scrollTop, absent(pane, '[data-jump-latest]')], [false, false, true, bottom(feed), true])
})

test('Filtered scroll to end (Follow off): stays unfollowed and holds scrollTop on matching arrivals', async () => {
  const { env, pane, feed } = await openFiltered()
  await click(el(pane, '[data-board-follow]')); await scrollFeed(pane, 100); await scrollFeed(pane, 10_000)
  const end = bottom(feed)
  assert.deepEqual([feed.scrollTop, follow(pane)], [end, 'false'])
  await arrive(env, 2, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="19"]'), absent(pane, '[data-seq="20"]'), bottom(feed) > end, feed.scrollTop, follow(pane)], [false, false, true, end, 'false'])
})

test('Filtered scroll to end leaves stored visit mark unchanged after dwell', async () => {
  const { env, pane, feed } = await openFiltered(2)
  await scrollFeed(pane, 100); await scrollFeed(pane, 10_000)
  assert.equal(feed.scrollTop, bottom(feed))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(env.ctx.storage.get('readMark.sw1', null), 2)
})
