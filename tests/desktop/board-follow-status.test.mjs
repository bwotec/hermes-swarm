// Polite arrival status line (en/pt-BR, never post text, Board-only, silent while hidden, no repeat) and pill arrival counts.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, act, button, cleanup, click, fakeFeedLayout, member, openPane, scrollFeed, settle, setup, textOf } from './harness.mjs'
import { clearScopeByChip, setScopeFrom } from './board-scope.mjs'

afterEach(cleanup)

const STATUS_SEL = '[role="status"][aria-live="polite"]'
const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const seed = [{ author: 'coordinator', text: 's1' }, { author: 'impl-1', text: 's2' }]
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const statusCount = (pane) => pane.querySelectorAll(STATUS_SEL).length
const statusText = (pane) => textOf(pane.querySelector(STATUS_SEL)).replace(/\u200b/g, '').trim()
const pill = (pane) => textOf(el(pane, '[data-jump-latest]'))
const firstSeq = (pane) => Number(pane.querySelector('[data-seq]')?.getAttribute('data-seq'))
const arrive = async (env, texts, author = 'impl-1') => { for (const text of texts) env.backend.addPost('sw1', { author, text }); await env.tick() }

async function openSwarm(posts, { language = 'en', board = true } = {}) {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  if (board) await click(button(pane, 'Board'))
  return { env, pane }
}

async function withStatusWatch(pane, fn) {
  let fired = 0
  const observer = new window.MutationObserver(() => { fired += 1 })
  observer.observe(el(pane, STATUS_SEL), { childList: true, characterData: true, subtree: true })
  try { return await fn(() => fired) } finally { observer.disconnect() }
}

test('status line announces singular and plural counts in en and pt-BR and never post text', async () => {
  for (const [language, one, three] of [['en', '1 new post', '3 new posts'], ['pt-BR', '1 post novo', '3 posts novos']]) {
    const { env, pane } = await openSwarm(seed, { language })
    assert.deepEqual([statusCount(pane), statusText(pane)], [1, ''])
    await arrive(env, ['BODY_MARKER_ONE'])
    assert.equal(statusText(pane), one)
    await arrive(env, ['BODY_MARKER_A', 'BODY_MARKER_B', 'BODY_MARKER_C'], 'verifier')
    assert.deepEqual([statusText(pane), statusText(pane).includes('BODY_MARKER')], [three, false])
    await cleanup()
  }
})

test('unchanged polls and history loads do not repeat status, while consecutive 1-post polls re-announce', async () => {
  const { env, pane } = await openSwarm(seed)
  await withStatusWatch(pane, async (fired) => {
    await env.tick()
    assert.equal(fired(), 0)
    await arrive(env, ['live 1'])
    assert.deepEqual([fired(), statusText(pane)], [1, '1 new post'])
    await env.tick()
    assert.equal(fired(), 1)
    await arrive(env, ['live 2'], 'verifier')
    assert.deepEqual([fired(), statusText(pane)], [2, '1 new post'])
  })
  await cleanup()
  const { pane: hPane } = await openSwarm(Array.from({ length: 301 }, (_, i) => ({ author: 'impl-1', text: `h${i + 1}` })))
  await withStatusWatch(hPane, async (fired) => {
    const feed = el(hPane, '[data-board-feed]')
    await scrollFeed(hPane, feed.scrollHeight - feed.clientHeight)
    await click(button(hPane, 'Load earlier'))
    assert.deepEqual([firstSeq(hPane), fired()], [201, 0])
    await click(el(hPane, '[data-board-filter-toggle]'))
    await click(el(hPane, '[data-board-resume-history]'))
    assert.deepEqual(
      [firstSeq(hPane), textOf(el(hPane, '[data-board-earlier-count]')), fired(), statusText(hPane)],
      [201, 'none stay older', 0, ''],
    )
  })
})

test('status line is absent on Overview, silent while there, and empty on return to Board', async () => {
  const { env, pane } = await openSwarm(seed.slice(0, 1), { board: false })
  await arrive(env, ['on overview'])
  assert.equal(statusCount(pane), 0)
  await click(button(pane, 'Board'))
  assert.deepEqual([statusCount(pane), statusText(pane)], [1, ''])
  await arrive(env, ['on board'])
  assert.equal(statusText(pane), '1 new post')
  await click(button(pane, 'Overview'))
  await arrive(env, ['back on overview'], 'verifier')
  assert.equal(statusCount(pane), 0)
  await click(button(pane, 'Board'))
  assert.equal(statusText(pane), '')
})

test('status line stays silent while the host pane is hidden and announces nothing on return', async () => {
  const { env, pane } = await openSwarm(seed)
  await withStatusWatch(pane, async (fired) => {
    await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
    await arrive(env, ['h3', 'h4'])
    assert.deepEqual([absent(pane, '[data-seq="4"]'), statusText(pane), fired()], [true, '', 0], 'nothing is read out of sight')
    await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(true))
    await settle()
    assert.deepEqual([absent(pane, '[data-seq="4"]'), statusText(pane), fired()], [false, '', 0])
    await arrive(env, ['h5'])
    assert.equal(statusText(pane), '1 new post')
  })
})

test('Jump to latest pill shows arrival counts in en and pt-BR, counts filtered posts, and clears at bottom', async () => {
  const posts = Array.from({ length: 10 }, (_, i) => ({ author: i < 5 ? 'verifier' : 'impl-1', text: `p${i + 1}` }))
  for (const [language, base, one, three, four, resume] of [
    ['en', 'Latest', 'Latest · 1 new', 'Latest · 3 new', 'Latest · 4 new', 'Resume'],
    ['pt-BR', 'Mais recentes', 'Mais recentes · 1 novo', 'Mais recentes · 3 novos', 'Mais recentes · 4 novos', 'Retomar'],
  ]) {
    const { env, pane } = await openSwarm(posts, { language })
    await scrollFeed(pane, 100)
    for (const [batch, want] of [[null, base], [['a11'], one], [['a12', 'a13'], three]]) {
      if (batch) await arrive(env, batch)
      assert.equal(pill(pane), want)
    }
    await click(el(pane, '[data-board-filter-toggle]'))
    await setScopeFrom(pane, 'verifier')
    await arrive(env, ['f14'])
    assert.equal(absent(pane, '[data-jump-latest]'), true, 'the older match that stands in for the reading post is the newest match')
    await clearScopeByChip(pane, 'verifier')
    assert.equal(pill(pane), four)
    await scrollFeed(pane, 0)
    assert.equal(absent(pane, '[data-jump-latest]'), true)
    await scrollFeed(pane, 100)
    assert.equal(pill(pane), base)
    await click(el(pane, '[data-board-follow]'))
    await arrive(env, ['off15'], 'verifier')
    assert.equal(pill(pane), one)
    await scrollFeed(pane, 0)
    assert.deepEqual([absent(pane, '[data-jump-latest]'), textOf(el(pane, '[data-board-resume]'))], [true, resume])
    await cleanup()
  }
})
