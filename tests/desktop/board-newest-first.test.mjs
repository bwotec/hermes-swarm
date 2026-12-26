// The Board renders the newest post first. Only the rendered copy is reversed;
// history pages, merging and replay keep their ascending stored order.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  hasButton,
  member,
  openPane,
  scrollFeed,
  setup,
  textOf,
  type,
  readMarkKey,
} from './harness.mjs'
import { clearScopeByChip, setScopeFrom } from './board-scope.mjs'

afterEach(cleanup)

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { READ_MARK_DELAY_MS } = plugin
const roster = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]
const el = (root, sel) => {
  const n = root.querySelector(sel)
  if (!n) throw new Error(`missing ${sel}`)
  return n
}
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const offsetInFeed = (pane, seq) =>
  el(pane, `[data-seq="${seq}"]`).getBoundingClientRect().top - el(pane, '[data-board-feed]').getBoundingClientRect().top
const markOf = (env) => env.ctx.storage.get(readMarkKey(), null)
const makePosts = (n, special = null) =>
  Array.from({ length: n }, (_, i) => {
    const seq = i + 1
    return special?.(seq) ?? { author: seq % 3 === 0 ? 'verifier' : 'impl-1', text: `post ${seq}` }
  })

async function openBoard({ posts, layout = { clientHeight: 300, postHeight: 100 }, mark = null, openFilters = false, language = 'en' } = {}) {
  if (layout) fakeFeedLayout(layout)
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  if (mark !== null) env.ctx.storage.set(readMarkKey(), mark)
  await click(button(pane, 'Board'))
  if (openFilters) await click(el(pane, '[data-board-filter-toggle]'))
  return { env, pane, feed: () => el(pane, '[data-board-feed]') }
}

test('the newest post renders first and new posts arrive at the top', async () => {
  const { env, pane } = await openBoard({
    posts: [
      { author: 'coordinator', text: 'kick-off' },
      { author: 'impl-1', text: 'schema drafted' },
    ],
  })
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.deepEqual([offsetInFeed(pane, 2), offsetInFeed(pane, 1)], [0, 100])
  assert.match(textOf(el(pane, '[data-seq="1"]')), /kick-off/)
  assert.match(textOf(el(pane, '[data-seq="2"]')), /schema drafted/)

  env.backend.addPost('sw1', { author: 'verifier', text: 'tests pass' })
  await env.tick()
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
  assert.match(textOf(el(pane, '[data-seq="3"]')), /tests pass/)
  assert.equal(offsetInFeed(pane, 3), 0)
})

test('Load earlier pages older history into the bottom of the newest-first Board', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(250), layout: null })
  assert.deepEqual([shownSeqs(pane).length, shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [200, 250, 51])

  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  assert.ok(env.paths().includes('/swarms/sw1/messages?before_seq=51&limit=100'), env.paths().join(', '))
  assert.deepEqual([shownSeqs(pane).length, shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [200, 200, 1])
  const feed = el(pane, '[data-board-feed]')
  assert.equal(feed.firstElementChild?.getAttribute('data-seq'), '200')
  assert.equal(feed.lastElementChild?.getAttribute('data-seq'), '1')
  assert.equal(hasButton(pane, 'Load earlier'), false)

  // Stored answers stay ascending even though the rendered copy is newest first.
  assert.deepEqual(
    env.backend.detail(env.backend.swarm('sw1'), new URLSearchParams()).messages.map((m) => m.seq).slice(-3),
    [248, 249, 250],
  )
  const pages = env.backend.handle('/swarms/sw1/messages?before_seq=51&limit=100')
  assert.deepEqual(pages.messages.map((m) => m.seq).slice(-2), [49, 50])
})

test('read marking only advances at the top (newest edge), after the delay, and is revalidated when it fires', async () => {
  const { env, pane, feed } = await openBoard({ posts: makePosts(10), mark: 2 })
  assert.equal(markOf(env), 2)

  // Scrolled away from the top: no read mark.
  await scrollFeed(pane, 200)
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 2, 'scrolled away from the newest edge does not mark read')

  // Within NEAR_BOTTOM_PX (24 px) of the top counts as the newest edge.
  await scrollFeed(pane, 10)
  await env.advance(READ_MARK_DELAY_MS - 1)
  assert.equal(markOf(env), 2, 'not written before the dwell elapses')
  await env.advance(1)
  assert.equal(markOf(env), 10, 'written at the top edge after the dwell')

  // The timer checks the edge again when it fires: a scroll without a scroll event keeps the mode live.
  await click(button(pane, 'Overview'))
  env.backend.addPost('sw1', { author: 'impl-1', text: 'post 11' })
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(feed().scrollTop, 0)
  await act(async () => {
    feed().scrollTop = 200
  })
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 10, 'timer revalidation at fire sees the reader left the newest edge')
})

test('the newest edge requires no newer posts left unmounted, and Latest returns to it', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(250), layout: { clientHeight: 300, postHeight: 100 }, mark: 50 })
  // Move the window to older posts; newer posts (#201..#250) are loaded but unmounted.
  await click(button(pane, 'Load earlier'))
  const feed = el(pane, '[data-board-feed]')
  assert.equal(feed.scrollTop, 0)
  assert.equal(shownSeqs(pane).at(-1), 1)
  assert.equal(feed.hasAttribute('data-board-has-newer'), true)
  assert.equal(absent(pane, '[data-jump-latest]'), false, 'Latest shows while newer posts are unmounted')
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 50, 'top of an older window is not the newest edge')

  await click(el(pane, '[data-jump-latest]'))
  assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1), feed.scrollTop], [250, 51, 0])
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 250, 'Latest lands at the newest edge and the mark advances after the dwell')
})

test('the unread divider sits after the oldest unread post and tints only newer rows', async () => {
  for (const [mark, oldestUnread, nextBelow] of [
    [2, '3', '2'],
    [3, '4', '3'],
    [1, '2', '1'],
  ]) {
    const { pane } = await openBoard({ posts: makePosts(4), mark })
    assert.deepEqual(shownSeqs(pane), [4, 3, 2, 1])
    const divider = el(pane, '[data-unread-divider]')
    assert.equal(divider.previousElementSibling?.getAttribute('data-seq'), oldestUnread, `mark=${mark}: oldest unread above the divider`)
    assert.equal(divider.nextElementSibling?.getAttribute('data-seq'), nextBelow, `mark=${mark}: already-read post below the divider`)
    assert.match(textOf(divider), /New since your last visit/)
    for (const seq of [1, 2, 3, 4]) {
      const row = el(pane, `[data-seq="${seq}"]`)
      assert.equal(row.getAttribute('data-unread'), seq > mark ? 'true' : null, `mark=${mark}: row #${seq}`)
    }
    await cleanup()
  }
  const { pane } = await openBoard({ posts: makePosts(4), mark: 4 })
  assert.equal(absent(pane, '[data-unread-divider]'), true, 'nothing unread: no divider')
})

test('an unread divider after arrivals sits after the oldest unread post and stays frozen during the visit', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(2), mark: 2 })
  await click(button(pane, 'Overview'))
  env.backend.addPost('sw1', { author: 'impl-1', text: 'post 3' })
  env.backend.addPost('sw1', { author: 'impl-1', text: 'post 4' })
  await env.tick()
  await click(button(pane, 'Board'))
  const divider = el(pane, '[data-unread-divider]')
  assert.deepEqual([divider.previousElementSibling?.getAttribute('data-seq'), divider.nextElementSibling?.getAttribute('data-seq')], ['3', '2'])
  assert.deepEqual(shownSeqs(pane), [4, 3, 2, 1])
})

test('Follow keeps the newest post in view at the top; Latest scrolls to the top; Resume returns to Follow', async () => {
  const { env, pane, feed } = await openBoard({ posts: makePosts(10), openFilters: true })
  assert.equal(feed().scrollTop, 0)
  env.backend.addPosts('sw1', 2, 'impl-1')
  await env.tick()
  assert.deepEqual([feed().scrollTop, shownSeqs(pane)[0], offsetInFeed(pane, 12)], [0, 12, 0])

  await scrollFeed(pane, 200)
  assert.equal(absent(pane, '[data-jump-latest]'), false, 'Latest floats when away from the newest edge')
  await click(el(pane, '[data-jump-latest]'))
  assert.deepEqual([feed().scrollTop, absent(pane, '[data-jump-latest]')], [0, true], 'Latest scrolls to the top and hides')

  await scrollFeed(pane, 200)
  await click(el(pane, '[data-board-follow]'))
  assert.equal(el(pane, '[data-board-follow]').getAttribute('aria-checked'), 'false')
  await click(el(pane, '[data-board-resume]'))
  assert.deepEqual(
    [feed().scrollTop, el(pane, '[data-board-follow]').getAttribute('aria-checked'), absent(pane, '[data-board-resume-bar]')],
    [0, 'true', true],
    'docked Resume returns to the newest edge and turns Follow back on',
  )
})

test('jumps land on the right post in the newest-first Board, loading older history when needed', async () => {
  const { env, pane } = await openBoard({
    posts: makePosts(10, (seq) => (seq === 10 ? { author: 'coordinator', text: 'see #2' } : null)),
  })
  await click(button(el(pane, '[data-seq="10"]'), '#2'))
  const target = el(pane, '[data-seq="2"]')
  const feedRect = el(pane, '[data-board-feed]').getBoundingClientRect()
  const rect = target.getBoundingClientRect()
  assert.equal(target.getAttribute('data-focused'), 'true')
  assert.deepEqual([rect.top >= feedRect.top && rect.bottom <= feedRect.bottom, shownSeqs(pane)[0] > shownSeqs(pane).at(-1)], [true, true])

  await cleanup()
  const posts = Array.from({ length: 230 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  posts.push({ author: 'verifier', text: 'regression came from #3' })
  const second = await openBoard({ posts, layout: null })
  assert.equal(absent(second.pane, '[data-seq="3"]'), true, 'post #3 not mounted yet')
  await click(button(el(second.pane, '[data-seq="231"]'), '#3'))
  await second.env.tick()
  assert.equal(absent(second.pane, '[data-seq="3"]'), false, 'post #3 loaded')
  assert.equal(el(second.pane, '[data-seq="3"]').getAttribute('data-focused'), 'true')
  assert.equal(shownSeqs(second.pane)[0] > shownSeqs(second.pane).at(-1), true)
})

test('posts inserted above the reader keep the reading post and its pixel offset', async () => {
  const { env, pane, feed } = await openBoard({ posts: makePosts(10) })
  await scrollFeed(pane, 230)
  assert.equal(offsetInFeed(pane, 8), -30, 'precondition: post #8 is the reading anchor at -30 px')

  env.backend.addPosts('sw1', 3, 'impl-1')
  await env.tick()
  assert.deepEqual(shownSeqs(pane).slice(0, 3), [13, 12, 11])
  assert.equal(offsetInFeed(pane, 8), -30, 'reading post keeps its pixel offset when posts arrive above')
  assert.equal(feed().scrollTop, 530, 'scrollTop moved by the height of the 3 posts inserted above')
})

test('an arrival that slides a full 200-post window keeps the reader post and pixel offset', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(350) })
  assert.deepEqual([shownSeqs(pane).length, shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [200, 350, 151])
  await scrollFeed(pane, 5020)
  assert.equal(offsetInFeed(pane, 300), -20, 'precondition: post #300 is the reading anchor at -20 px')

  env.backend.addPosts('sw1', 3, 'impl-1')
  await env.tick()
  const seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 353, 154])
  assert.equal(offsetInFeed(pane, 300), -20, 'window shift keeps the reading post at its pixel offset')
})

test('a reader 20 px short of the older edge keeps its post and offset through one and two arrivals', async () => {
  const { env, pane, feed } = await openBoard({
    posts: makePosts(350),
    layout: { clientHeight: 300, postHeight: 100, fast: true },
  })
  await scrollFeed(pane, feed().scrollHeight - feed().clientHeight - 20)
  const feedRect = feed().getBoundingClientRect()
  const readerNode = [...pane.querySelectorAll('[data-seq]')].find(
    (node) => node.getBoundingClientRect().bottom > feedRect.top,
  )
  if (!readerNode) throw new Error('missing reader')
  const readerSeq = Number(readerNode.getAttribute('data-seq'))
  const offsetBefore = offsetInFeed(pane, readerSeq)

  env.backend.addPost('sw1', { author: 'verifier', text: 'one arrival' })
  await env.tick()
  assert.deepEqual(
    [offsetInFeed(pane, readerSeq), textOf(el(pane, '[data-jump-latest]'))],
    [offsetBefore, 'Latest · 1 new'],
  )

  env.backend.addPost('sw1', { author: 'verifier', text: 'two arrivals' })
  await env.tick()
  assert.deepEqual(
    [offsetInFeed(pane, readerSeq), textOf(el(pane, '[data-jump-latest]'))],
    [offsetBefore, 'Latest · 2 new'],
  )
})

test('a post above the reader that expands or collapses keeps the reader post and pixel offset', async () => {
  const longText = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n')
  const posts = makePosts(10, (seq) => (seq === 9 ? { author: 'impl-1', text: longText } : null))
  const { pane } = await openBoard({
    posts,
    layout: { clientHeight: 300, clientWidth: 360, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq === 9 ? 500 : 40) },
  })
  await scrollFeed(pane, 480)
  assert.equal(offsetInFeed(pane, 5), -20, 'precondition: post #5 is the reading anchor at -20 px')

  await click(el(pane, '[data-seq="9"] [data-post-fold="more"]'))
  assert.equal(el(pane, '[data-seq="9"] [data-post-body]').getAttribute('data-folded'), null)
  assert.equal(offsetInFeed(pane, 5), -20, 'expanding a post above keeps the reader post in place')

  await click(el(pane, '[data-seq="9"] [data-post-fold="less"]'))
  assert.equal(el(pane, '[data-seq="9"] [data-post-body]').getAttribute('data-folded'), 'true')
  assert.equal(offsetInFeed(pane, 5), -20, 'collapsing a post above keeps the reader post in place')
})

test('a matching arrival during search keeps the reading post and pixel offset', async () => {
  const posts = makePosts(10, (seq) => ({ author: 'impl-1', text: `match ${seq}` }))
  const { env, pane } = await openBoard({ posts })
  await type(el(pane, '[data-board-search]'), 'match')
  await scrollFeed(pane, 230)
  assert.equal(offsetInFeed(pane, 8), -30, 'precondition: searched post #8 is at -30 px')

  env.backend.addPost('sw1', { author: 'impl-1', text: 'match 11' })
  await env.tick()
  assert.deepEqual(shownSeqs(pane).slice(0, 2), [11, 10])
  assert.equal(el(pane, '[data-board-search]').value, 'match')
  assert.equal(offsetInFeed(pane, 8), -30, 'a post arriving above during search keeps the reader place')
})

test('filters, search and Replay keep working on the newest-first Board', async () => {
  const posts = [
    { author: 'coordinator', text: 'alpha start' },
    { author: 'impl-1', text: 'beta review' },
    { author: 'coordinator', text: 'gamma done' },
    { author: 'impl-1', text: 'see #2 for alpha' },
  ]
  const { pane } = await openBoard({ posts, openFilters: true })
  await setScopeFrom(pane, 'impl-1')
  assert.deepEqual(shownSeqs(pane), [4, 2], 'scope filter keeps newest-first order')
  assert.equal(textOf(el(pane, '[data-board-scope-count]')), '2 posts by @impl-1')

  await clearScopeByChip(pane, 'impl-1')
  await type(el(pane, '[data-board-search]'), 'alpha')
  assert.deepEqual(shownSeqs(pane), [4, 1], 'search keeps newest-first order')
  await type(el(pane, '[data-board-search]'), '')
  await cleanup()

  const env2 = await setup({
    swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts: posts.slice(0, 3) }],
  })
  const pane2 = await openPane(env2)
  await click(button(pane2, /Ship/))
  await env2.tick()
  await click(button(pane2, 'Graph'))
  await click(el(pane2, '[data-replay-control="back"]'))
  await type(el(pane2, '[data-replay-slider]'), '2')
  assert.equal(el(pane2, '[data-replay-caption]').getAttribute('data-seq'), '2')
  await click(el(pane2, '[data-replay-caption-seq]'))
  assert.deepEqual(
    [el(pane2, '[data-seq="2"]').getAttribute('data-focused'), shownSeqs(pane2)],
    ['true', [3, 2, 1]],
    'Replay caption jump lands on the right post in the newest-first Board',
  )
})

test('ascending internal contract stays unchanged: merge and history stay chronological', async () => {
  const { mergeBoardMessages } = plugin
  assert.deepEqual(
    mergeBoardMessages([{ seq: 3, text: 'c' }, { seq: 1, text: 'a' }], [{ seq: 2, text: 'b' }, { seq: 1, text: 'a2' }]).map((m) => m.seq),
    [1, 2, 3],
  )
  const { env, pane } = await openBoard({ posts: makePosts(250), layout: null })
  await click(button(pane, 'Load earlier'))
  const detail = env.backend.detail(env.backend.swarm('sw1'), new URLSearchParams({ before_seq: '51', limit: '100' }))
  assert.equal(detail.messages[0].seq < detail.messages.at(-1).seq, true, 'history API answer stays ascending')
  assert.equal(shownSeqs(pane)[0], 200, 'rendered copy stays newest-first')
})
