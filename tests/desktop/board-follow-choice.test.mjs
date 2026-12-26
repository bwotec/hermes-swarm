// Follow is a choice kept across scroll, resize, jumps, paging, and filters; new arrivals never move a scrolled-down or Follow-off reader.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, absent, act, button, cleanup, click, fakeFeedLayout, member, memberRow, openMembers, openPane, readMarkKey, scrollFeed, setup, textOf, type } from './harness.mjs'
import { clearScopeByChip, setScopeFrom } from './board-scope.mjs'

afterEach(cleanup)

const { READ_MARK_DELAY_MS } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const bottom = (feed) => feed.scrollHeight - feed.clientHeight
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const offsetInFeed = (pane, seq) =>
  el(pane, `[data-seq="${seq}"]`).getBoundingClientRect().top - el(pane, '[data-board-feed]').getBoundingClientRect().top
const follow = (pane) => el(pane, '[data-board-follow]').getAttribute('aria-checked')
const pill = (pane) => textOf(el(pane, '[data-jump-latest]'))
const makePosts = (n) => Array.from({ length: n }, (_, i) => ({ author: (i + 1) % 3 === 0 ? 'verifier' : 'impl-1', text: i + 1 === n ? 'see #2' : i === 4 ? 'unique needle' : `p${i + 1}` }))
const arrive = async (env, n, author = 'impl-1') => { env.backend.addPosts('sw1', n, author); await env.tick() }

async function openBoard(posts, layout = { clientHeight: 300, postHeight: 100 }, openFilters = true, savedMark = null) {
  const handle = fakeFeedLayout(layout)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick(); if (savedMark !== null) env.ctx.storage.set(readMarkKey(), savedMark)
  await click(button(pane, 'Board'))
  if (openFilters) await click(el(pane, '[data-board-filter-toggle]'))
  return { env, pane, feed: el(pane, '[data-board-feed]'), layout: handle }
}

async function openFiltered(savedMark = null) {
  const res = await openBoard(makePosts(18), undefined, true, savedMark); await setScopeFrom(res.pane, 'verifier'); assert.equal(bottom(res.feed) > 0, true); return res
}

test('Follow survives scroll down, off-at-newest-edge, width resize, and turns on via Jump to latest', async () => {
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
    await scrollFeed(pane, 0)
    assert.deepEqual(
      [feed.scrollTop, follow(pane), absent(pane, '[data-jump-latest]'), absent(pane, '[data-board-resume]')],
      [0, 'false', true, false],
    )
    await resize(590, true)
    assert.equal(follow(pane), 'false')
    await scrollFeed(pane, 100)
    await click(el(pane, '[data-jump-latest]'))
    assert.deepEqual([follow(pane), feed.scrollTop, absent(pane, '[data-jump-latest]')], ['true', 0, true])
  } finally {
    if (origRO === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origRO
  }
})

test('Follow stays unchanged on #seq jumps, jump-opened Board, Load earlier, filters, and search', async () => {
  const { pane, feed } = await openBoard(makePosts(10))
  await click(button(el(pane, '[data-seq="10"]'), '#2'))
  assert.deepEqual([feed.scrollTop > 0, follow(pane)], [true, 'true'])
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
  const pagedFeed = el(paged, '[data-board-feed]')
  await scrollFeed(paged, bottom(pagedFeed))
  await click(button(paged, 'Load earlier'))
  await click(el(paged, '[data-board-filter-toggle]'))
  assert.deepEqual([absent(paged, '[data-seq="1"]'), follow(paged)], [false, 'true'])
  await cleanup()
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const { pane: jumpPane } = await openMembers({ swarm: { members: [member('impl-1', { last_post_seq: 1 })], posts: makePosts(10) } })
  await click(button(memberRow(jumpPane, 'impl-1'), '#1'))
  await click(el(jumpPane, '[data-board-filter-toggle]'))
  const jumpFeed = el(jumpPane, '[data-board-feed]')
  assert.deepEqual([jumpFeed.scrollTop, absent(jumpPane, '[data-jump-latest]'), follow(jumpPane)], [bottom(jumpFeed), false, 'true'])
})

test('No move (unfiltered): scrolled-down Follow keeps the reading post, resumes at the newest edge, and Follow off keeps place', async () => {
  const { env, pane, feed } = await openBoard(makePosts(10))
  await scrollFeed(pane, 200)
  await arrive(env, 3)
  assert.deepEqual([absent(pane, '[data-seq="13"]'), offsetInFeed(pane, 8), feed.scrollTop, follow(pane)], [false, 0, 500, 'true'])
  await scrollFeed(pane, 0)
  const atThree = bottom(feed)
  await arrive(env, 1, 'verifier')
  assert.deepEqual([bottom(feed) > atThree, feed.scrollTop], [true, 0])
  await click(el(pane, '[data-board-follow]'))
  const beforeOff = bottom(feed)
  await arrive(env, 1)
  assert.deepEqual([bottom(feed) > beforeOff, offsetInFeed(pane, 14), feed.scrollTop, follow(pane)], [true, 0, 100, 'false'])
})

test('No move (filtered): overflowing filter keeps the reading post for Follow on scrolled down and Follow off at the newest edge', async () => {
  const { env, pane, feed } = await openBoard(makePosts(18))
  await setScopeFrom(pane, 'verifier')
  assert.equal(bottom(feed) > 0, true)
  await scrollFeed(pane, 100)
  await env.tick()
  assert.deepEqual([feed.scrollTop, follow(pane), absent(pane, '[data-jump-latest]')], [100, 'true', false])
  await arrive(env, 1, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="19"]'), feed.scrollTop, pill(pane)], [false, 200, 'Latest · 1 new'])
  await clearScopeByChip(pane, 'verifier')
  assert.deepEqual([feed.scrollTop > 0, follow(pane), absent(pane, '[data-jump-latest]')], [true, 'true', false])
  await click(el(pane, '[data-jump-latest]'))
  await setScopeFrom(pane, 'verifier')
  const before = bottom(feed)
  await click(el(pane, '[data-board-follow]'))
  await arrive(env, 1, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="20"]'), bottom(feed) > before, feed.scrollTop, follow(pane), pill(pane)], [false, true, 100, 'false', 'Latest · 1 new'])
})

test('Filtered scroll to newest edge (Follow on): clears pill and follows matching arrivals at the top', async () => {
  const { env, pane, feed } = await openFiltered()
  await scrollFeed(pane, 100); await arrive(env, 2, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="19"]'), absent(pane, '[data-seq="20"]'), feed.scrollTop, pill(pane), follow(pane)], [false, false, 300, 'Latest · 2 new', 'true'])
  await scrollFeed(pane, 0)
  assert.deepEqual([feed.scrollTop, absent(pane, '[data-jump-latest]'), follow(pane)], [0, true, 'true'])
  const before = bottom(feed); await arrive(env, 2, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="21"]'), absent(pane, '[data-seq="22"]'), bottom(feed) > before, feed.scrollTop, absent(pane, '[data-jump-latest]')], [false, false, true, 0, true])
})

test('Filtered newest edge (Follow off): stays unfollowed and keeps the reading post on matching arrivals', async () => {
  const { env, pane, feed } = await openFiltered()
  await click(el(pane, '[data-board-follow]')); await scrollFeed(pane, 100); await scrollFeed(pane, 0)
  const end = bottom(feed)
  assert.deepEqual([feed.scrollTop, follow(pane)], [0, 'false'])
  await arrive(env, 2, 'verifier')
  assert.deepEqual([absent(pane, '[data-seq="19"]'), absent(pane, '[data-seq="20"]'), bottom(feed) > end, feed.scrollTop, follow(pane)], [false, false, true, 200, 'false'])
})

test('Filtered newest edge leaves stored visit mark unchanged after dwell', async () => {
  const { env, pane, feed } = await openFiltered(2)
  await scrollFeed(pane, 100); await scrollFeed(pane, 0)
  assert.equal(feed.scrollTop, 0)
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 2)
})
