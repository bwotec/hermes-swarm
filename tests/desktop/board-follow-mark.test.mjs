// Visit mark never skips on paging, jumps, filters, or stale newest-edge geometry;
// the unread divider stays frozen during a visit and reappears after the oldest unread post on return.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, absent, button, cleanup, click, fakeFeedLayout, member, memberRow, openMembers, openPane, readMarkKey, scrollFeed, setup } from './harness.mjs'
import { clearScopeByChip, setScopeFrom } from './board-scope.mjs'

afterEach(cleanup)

const { READ_MARK_DELAY_MS: DELAY } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const bottom = (feed) => feed.scrollHeight - feed.clientHeight
const oldestUnread = (pane) => pane.querySelector('[data-unread-divider]')?.previousElementSibling?.getAttribute('data-seq') ?? null
const mark = (env) => env.ctx.storage.get(readMarkKey(), null)
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const makePosts = (n, extra = () => ({})) => Array.from({ length: n }, (_, i) => ({ author: 'impl-1', text: `p${i + 1}`, ...extra(i + 1) }))
const followOff = async (pane) => {
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-follow]'))
  assert.equal(el(pane, '[data-board-follow]').getAttribute('aria-checked'), 'false')
}

async function openBoard(posts, savedMark, layout = { clientHeight: 300, postHeight: 100 }) {
  fakeFeedLayout(layout)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  env.ctx.storage.set(readMarkKey(), savedMark)
  await click(button(pane, 'Board'))
  return { env, pane, feed: el(pane, '[data-board-feed]') }
}

async function expandBeforeDwell() {
  const { env, pane, feed } = await openBoard(makePosts(10), 2, {
    clientHeight: 300, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq === 10 ? 500 : 40),
  })
  await followOff(pane)
  await click(el(pane, '[data-seq="10"] [data-post-fold="more"]'))
  await env.advance(2 * DELAY)
  return { env, pane, feed }
}

test('Load earlier, #seq jump, and Follow-off filter shrink+clear keep mark until latest dwell; divider stays frozen', async () => {
  const posts = makePosts(201, (seq) => (seq === 2 ? { author: 'verifier' } : seq === 201 ? { text: 'see #3' } : {}))
  const { env, pane, feed } = await openBoard(posts, 197)
  assert.equal(oldestUnread(pane), '198')
  await scrollFeed(pane, bottom(feed))
  await click(button(pane, 'Load earlier'))
  assert.equal(absent(pane, '[data-seq="1"]'), false)
  await env.advance(2 * DELAY)
  assert.equal(mark(env), 197)
  await scrollFeed(pane, 0)
  await click(button(el(pane, '[data-seq="201"]'), '#3'))
  await env.advance(2 * DELAY)
  assert.equal(mark(env), 197)
  await followOff(pane)
  await scrollFeed(pane, 200)
  await setScopeFrom(pane, 'verifier')
  assert.equal(feed.scrollHeight <= feed.clientHeight, true)
  await clearScopeByChip(pane, 'verifier')
  await scrollFeed(pane, bottom(feed))
  assert.equal(feed.scrollTop > 0, true)
  await env.advance(2 * DELAY)
  assert.equal(mark(env), 197)
  await click(el(pane, '[data-jump-latest]'))
  assert.equal(mark(env), 197)
  await env.advance(DELAY)
  assert.equal(mark(env), 201)
  assert.equal(oldestUnread(pane), '198')
})

test('jump-opened Board and scrolled-down arrivals preserve mark and divider on Overview->Board return', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const { env: jEnv, pane: jPane } = await openMembers({ swarm: { members: [member('impl-1', { last_post_seq: 3 })], posts: makePosts(10) } })
  jEnv.ctx.storage.set(readMarkKey(), 2)
  await click(button(memberRow(jPane, 'impl-1'), '#3'))
  await jEnv.advance(2 * DELAY)
  assert.equal(mark(jEnv), 2)
  assert.equal(oldestUnread(jPane), '3')
  await cleanup()
  for (const [saved, expected] of [[2, '3'], [10, '11']]) {
    const { env, pane } = await openBoard(makePosts(10), saved)
    await scrollFeed(pane, 200)
    env.backend.addPosts('sw1', 2, 'impl-1')
    await env.tick()
    await env.advance(2 * DELAY)
    assert.equal(mark(env), saved)
    await click(button(pane, 'Overview'))
    await click(button(pane, 'Board'))
    assert.equal(oldestUnread(pane), expected)
    await cleanup()
  }
})

test('expanding the newest post with Follow off before dwell ends keeps the newest edge and advances the mark', async () => {
  const { env, feed } = await expandBeforeDwell()
  assert.equal(feed.scrollTop, 0)
  assert.equal(mark(env), 10)
})

test('shrinking feed height before dwell ends with Follow off keeps the newest edge and advances the mark', async () => {
  const { env, pane, feed } = await openBoard(makePosts(10), 2, { clientHeight: 500, postHeight: 100 })
  await followOff(pane)
  Object.defineProperty(feed, 'clientHeight', { configurable: true, value: 200 })
  await env.advance(2 * DELAY)
  assert.equal(feed.scrollTop, 0)
  assert.equal(mark(env), 10)
})

test('scrolling directly to the real top after an away dwell still advances the mark', async () => {
  const { env, pane } = await openBoard(makePosts(10), 2)
  await followOff(pane)
  await scrollFeed(pane, 200)
  await env.advance(2 * DELAY)
  assert.equal(mark(env), 2)
  await scrollFeed(pane, 0)
  assert.equal(mark(env), 2)
  await env.advance(DELAY)
  assert.equal(mark(env), 10)
  assert.equal(oldestUnread(pane), '3')
})
