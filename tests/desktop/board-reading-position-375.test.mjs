// The reading position of the Board: the post a reader was on, its distance from the top of the feed, and the visit mark
// that only the reader moves. Never pass a DOM node to an assert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { openScopeList, setScopeFrom } from './board-scope.mjs'
import { React, absent, act, button, click, fakeFeedLayout, member, mount, readMarkKey, scrollFeed, textOf, type, unmount } from './harness.mjs'
import { READ_MARK_DELAY_MS, holdMessages, makePosts, onTeardown, openBoard, req, shownSeqs, teardown } from './seq-jump.mjs'

afterEach(teardown)

const LAYOUT = { clientHeight: 300, postHeight: 100 }
const DWELL = 2 * READ_MARK_DELAY_MS
const ROSTER = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1', { last_post_seq: 2, last_post_preview: 'post 2' }),
  member('verifier', { role: 'verifier' }),
]
const PLAN = { goal: 'Ship', threads: [{ title: 'Core', tasks: [{ title: 'Build', owner: 'impl-1' }] }] }

const feedOf = (pane) => req(pane, '[data-board-feed]')
const markOf = (env) => env.ctx.storage.get(readMarkKey(), null)
const offsetOf = (pane, seq) => {
  const post = pane.querySelector(`[data-board-feed] [data-seq="${seq}"]`)
  return post ? post.getBoundingClientRect().top - feedOf(pane).getBoundingClientRect().top : null
}
const wayBack = (pane) => [
  absent(pane, '[data-board-resume]') ? null : textOf(req(pane, '[data-board-resume]')),
  absent(pane, '[data-jump-latest]') ? null : textOf(req(pane, '[data-jump-latest]')),
]
const board = (posts, options = {}) => openBoard({ members: ROSTER, plan: PLAN, posts }, { layout: LAYOUT, ...options })
const arrive = async (env, count = 1) => {
  env.backend.addPosts('sw1', count, 'impl-1')
  await env.tick()
}

/** What the size observer of the feed was given, to deliver a new size as the browser does. */
function spyResize() {
  const own = globalThis.ResizeObserver
  let deliver = null
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback }
    observe(target) { if (target?.hasAttribute?.('data-board-feed')) deliver = this.callback }
    unobserve() {}
    disconnect() {}
  }
  onTeardown(() => {
    if (own === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = own
  })
  return (feed) => act(async () => {
    deliver([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
  })
}

test('the mounted window: 200 posts around the reading post, the newest ones while half a window stays below it', async () => {
  const { boardWindowStart } = await import('../../desktop/plugin.js')
  const list = (count, skip = () => false) => Array.from({ length: count }, (_, i) => ({ seq: i + 1 })).filter((m) => !skip(m.seq))
  const start = (posts, place) => boardWindowStart(posts, place)
  const cases = [
    ['nobody reads: the newest', list(500), null, 300],
    ['a short list', list(50), { seq: 10, start: 1 }, 0],
    ['an empty list', [], { seq: 10, start: 1 }, 0],
    ['100 posts below the reader: the newest', list(500), { seq: 401, start: 250 }, 300],
    ['99 posts below the reader: the window stays', list(500), { seq: 400, start: 250 }, 249],
    ['the oldest post of the window', list(500), { seq: 101, start: 101 }, 100],
    ['the newest post of the window', list(500), { seq: 300, start: 101 }, 100],
    ['a start that no longer holds the post: around it', list(1000), { seq: 500, start: 700 }, 399],
    ['a jump: around the target', list(1000), { seq: 500 }, 399],
    ['a jump near the oldest post', list(1000), { seq: 3 }, 0],
    ['a filter hides the post: the next older one', list(1000, (seq) => seq === 500), { seq: 500 }, 398],
    ['a filter hides every older post: the oldest', list(1000, (seq) => seq < 600), { seq: 500 }, 0],
  ]
  assert.deepEqual(cases.map(([name, posts, place]) => [name, start(posts, place)]), cases.map(([name, , , want]) => [name, want]))
  // Whatever the place says, the window is full and holds the post.
  const posts = list(700)
  for (let seq = 1; seq <= 700; seq += 7) {
    for (const from of [undefined, 1, 100, 350, 501, 690]) {
      const at = start(posts, { seq, start: from })
      assert.equal(at >= 0 && at <= 500 && at < seq && seq <= at + 200, true, `#${seq} from ${from}: window starts at ${at}`)
    }
  }
})

test('any scroll of the reader to the newest post releases a held mark, without wheel, touch or pointer', async () => {
  const { env, pane } = await board(makePosts(12, (seq) => (seq === 12 ? { author: 'coordinator', text: 'see #3' } : null)))
  env.ctx.storage.set(readMarkKey(), 1)
  await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
  await arrive(env)
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), wayBack(pane)], [1, ['Resume · 1 new', 'Latest · 1 new']], 'the jump holds the mark')

  await scrollFeed(pane, 500)
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), wayBack(pane)], [1, ['Resume · 1 new', 'Latest · 1 new']], 'half way the mark stays held')

  await scrollFeed(pane, 0)
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), wayBack(pane)], [13, [null, null]], 'at the newest post the mark moves')
  await arrive(env)
  await env.advance(DWELL)
  assert.deepEqual([feedOf(pane).scrollTop, markOf(env)], [0, 14], 'and the next arrival is followed')
})

test('a scroll that the browser makes when the content gets shorter releases nothing', async () => {
  const resize = spyResize()
  const { env, pane } = await board(makePosts(12, (seq) => (seq === 12 ? { author: 'coordinator', text: 'see #1' } : null)))
  env.ctx.storage.set(readMarkKey(), 1)
  await click(req(pane, '[data-seq="12"] [data-seq-ref="1"]'))
  assert.equal(feedOf(pane).scrollTop, 900, 'the feed is at its oldest edge')
  // The pane grows step by step until all posts fit; the browser clamps the feed and sends a scroll event each time.
  for (const clientHeight of [700, 1100, 2000]) {
    fakeFeedLayout({ ...LAYOUT, clientHeight })
    await scrollFeed(pane, 1200 - clientHeight)
    await resize(feedOf(pane))
    await env.tick()
    await env.advance(DWELL)
    assert.deepEqual([markOf(env), wayBack(pane)[0]], [1, 'Resume'], `${clientHeight} px`)
  }
})

test('a reader who is away stays away when the pane grows until every post fits', async () => {
  const resize = spyResize()
  const { env, pane } = await board(makePosts(10))
  await env.advance(DWELL)
  await scrollFeed(pane, 500)
  await arrive(env)
  assert.equal(markOf(env), 10)
  fakeFeedLayout({ ...LAYOUT, clientHeight: 2000 })
  await resize(feedOf(pane))
  await env.tick()
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), wayBack(pane)], [10, ['Resume · 1 new', null]], 'the mark waits for the reader')
  await click(req(pane, '[data-board-resume]'))
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), wayBack(pane)], [11, [null, null]])
})

test('a pending jump keeps a way back when the mutes hide every loaded post', async () => {
  const { env, pane } = await board(makePosts(230))
  await click(req(pane, '[data-board-filter-toggle]'))
  await openScopeList(pane, 'muted')
  for (const name of ['coordinator', 'impl-1']) await click(req(pane, `[data-member-chip="${name}"]`))
  await click(button(pane, 'Overview'))
  const pages = holdMessages(env)
  await click(req(pane, '[data-preview-seq="2"]'))
  assert.deepEqual([shownSeqs(pane), pages.count(), wayBack(pane)], [[], 1, ['Resume', null]], 'the page is on its way')
  await click(req(pane, '[data-board-resume]'))
  await pages.releaseAll()
  await env.tick()
  assert.deepEqual([absent(pane, '[data-focused]'), shownSeqs(pane)], [true, []], 'the late page moves nothing')
})

test('a jump from the Overview keeps a control that ends it at every scroll position until its page arrives', async () => {
  const waiting = async (positions) => {
    const { env, pane } = await board(makePosts(230))
    await click(button(pane, 'Overview'))
    const pages = holdMessages(env)
    await click(req(pane, '[data-preview-seq="2"]'))
    assert.deepEqual([pages.count(), wayBack(pane)], [1, ['Resume', null]], 'the page is on its way')
    for (const [y, latest] of positions) {
      await scrollFeed(pane, y)
      assert.deepEqual(wayBack(pane), ['Resume', latest], `at ${y} px`)
    }
    return { env, pane, release: async () => { await pages.releaseAll(); await env.tick() } }
  }
  const pageDownHome = [[300, 'Latest'], [0, null]]
  const cases = [
    ['[data-board-resume]', [...pageDownHome, [10, null], [900, 'Latest'], [0, null]]],
    ['[data-jump-latest]', [...pageDownHome, [1e9, 'Latest']]],
  ]
  for (const [control, positions] of cases) {
    const { pane, release } = await waiting(positions)
    await click(req(pane, control))
    assert.deepEqual([feedOf(pane).scrollTop, wayBack(pane)], [0, [null, null]], `${control} goes to the newest post`)
    await scrollFeed(pane, 500)
    const place = () => [feedOf(pane).scrollTop, shownSeqs(pane)[0], shownSeqs(pane).length]
    const before = place()
    const focused = document.activeElement
    await release()
    assert.deepEqual(place(), before, `${control}: the late page moves nothing`)
    assert.deepEqual([absent(pane, '[data-focused]'), document.activeElement === focused], [true, true], 'and takes no focus')
    await teardown()
  }

  const { pane, release } = await waiting(pageDownHome)
  await release()
  assert.equal(req(pane, '[data-focused]').getAttribute('data-seq'), '2', 'a scroll alone does not end the jump')
})

test('a filter keeps the reading position: the next older post stands in, and clearing it shows the same post', async () => {
  const { pane } = await board(makePosts(40))
  await scrollFeed(pane, 1530) // #25 is first in view, 30 px of it scrolled out
  assert.equal(offsetOf(pane, 25), -30)
  await type(req(pane, '[data-board-search]'), 'post 2')
  assert.deepEqual([shownSeqs(pane).includes(25), offsetOf(pane, 25)], [true, -30], 'the post matches')
  await type(req(pane, '[data-board-search]'), '')
  await click(req(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1') // the even posts
  assert.deepEqual([offsetOf(pane, 25), offsetOf(pane, 24)], [null, -30], 'the next older post')
  await click(req(pane, '[data-board-scope-clear]'))
  assert.equal(offsetOf(pane, 25), -30, 'the same post again')
})

test('Load earlier and the way up keep the post in view and never mount more than 200 posts', async () => {
  const { env, pane } = await board(makePosts(420))
  const steps = []
  const note = (name) => {
    const seqs = shownSeqs(pane)
    steps.push([name, seqs.length <= 200, seqs[0], seqs.at(-1)])
  }
  await scrollFeed(pane, 1e9)
  const before = offsetOf(pane, 221)
  await click(button(pane, 'Load earlier'))
  note('older page')
  assert.equal(offsetOf(pane, 221), before, 'the oldest mounted post does not move')
  await scrollFeed(pane, 1e9)
  await click(button(pane, 'Load earlier'))
  note('older page again')
  await arrive(env, 3)
  note('arrivals')
  for (let i = 0; i < 4 && !absent(pane, '[data-board-has-newer]'); i += 1) {
    const top = shownSeqs(pane)[0]
    await scrollFeed(pane, 10)
    note('up')
    assert.equal(offsetOf(pane, top), -10, `#${top} stays where it was`)
  }
  await scrollFeed(pane, 0)
  assert.deepEqual(steps, [
    ['older page', true, 320, 121],
    ['older page again', true, 220, 21],
    ['arrivals', true, 220, 21],
    ['up', true, 320, 121],
    ['up', true, 420, 221],
    ['up', true, 423, 224],
  ])
  assert.deepEqual(wayBack(pane), [null, null], 'the newest post, following')
})

/** The three ways a reader is away from a Board that stays the same: each returns what brings it back. */
const TRIPS = {
  'a tab switch': async (_env, pane) => {
    await click(button(pane, 'Overview'))
    return () => click(button(pane, 'Board'))
  },
  'a 503': (env) => failReads(env, Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })),
  'a network error': (env) => failReads(env, new TypeError('Failed to fetch')),
}
async function failReads(env, failure) {
  const answer = env.backend.handle
  env.backend.handle = () => { throw failure }
  await env.tick()
  await env.tick()
  return async () => {
    env.backend.handle = answer
    await env.tick()
  }
}
const readBoard = (pane) => [shownSeqs(pane).length, feedOf(pane).scrollTop, wayBack(pane)]

test('after a tab switch, a 503 and a network error the same post is at the same place, and the mark never moves', async () => {
  const long = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n')
  const code = `see this\n\`\`\`\n${long}\n\`\`\``
  const special = (seq) => (seq % 10 === 0 ? { author: 'impl-1', text: seq % 20 === 0 ? code : long } : null)
  const layout = { clientHeight: 300, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq % 10 === 0 ? 260 : 20) }
  const { env, pane } = await board(makePosts(400, special), { layout })
  await env.advance(DWELL)
  await scrollFeed(pane, 1000)
  await click(req(pane, '[data-seq="390"] [data-post-fold="more"]'))
  await scrollFeed(pane, 2030)
  const seq = shownSeqs(pane).find((at) => offsetOf(pane, at) > -60)
  const before = [offsetOf(pane, seq), ...readBoard(pane), markOf(env)]
  assert.equal(before[0] !== 0 && markOf(env) === 400, true, 'the post is partly scrolled out and the Board is read')
  for (const [name, leave] of Object.entries(TRIPS)) {
    await (await leave(env, pane))()
    assert.deepEqual([offsetOf(pane, seq), ...readBoard(pane), markOf(env)], before, name)
    await env.advance(DWELL)
    assert.deepEqual([offsetOf(pane, seq), ...readBoard(pane), markOf(env)], before, `${name}, after the time that marks posts read`)
  }
  assert.equal(absent(pane, '[data-seq="390"] [data-post-fold="less"]'), false, 'the opened post stays open')
})

test('posts that arrived during the absence stay unread, also when the pane grew until every post fits', async () => {
  const { env, pane } = await board(makePosts(10))
  await env.advance(DWELL)
  await scrollFeed(pane, 420)
  const top = offsetOf(pane, 6)
  await click(button(pane, 'Overview'))
  await arrive(env, 7)
  await click(button(pane, 'Board'))
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), offsetOf(pane, 6), wayBack(pane)], [10, top, [null, 'Latest · 7 new']])

  await click(button(pane, 'Overview'))
  fakeFeedLayout({ ...LAYOUT, clientHeight: 5000 })
  await click(button(pane, 'Board'))
  await env.advance(DWELL)
  await env.tick()
  assert.deepEqual([markOf(env), wayBack(pane)], [10, ['Resume · 7 new', null]], 'everything is in view, and only the reader ends the visit')
  await click(req(pane, '[data-board-resume]'))
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), wayBack(pane)], [17, [null, null]])
})

test('the reading post stays mounted at the oldest edge of a full window while posts arrive during the absence', async () => {
  for (const [name, leave] of Object.entries(TRIPS).slice(0, 2)) {
    for (const count of [1, 150]) {
      const { env, pane } = await board(makePosts(500))
      await env.advance(DWELL)
      await scrollFeed(pane, 1e9)
      const oldest = shownSeqs(pane).at(-1)
      const top = offsetOf(pane, oldest)
      const back = await leave(env, pane)
      env.backend.addPosts('sw1', count, 'impl-1')
      await env.tick()
      await back()
      await env.advance(DWELL)
      assert.deepEqual(
        [shownSeqs(pane).length, offsetOf(pane, oldest), wayBack(pane), markOf(env)],
        [200, top, [null, `Latest · ${count} new`], 500],
        `${name}, ${count} arrived`,
      )
      await click(req(pane, '[data-jump-latest]'))
      await env.advance(DWELL)
      assert.deepEqual([shownSeqs(pane)[0], feedOf(pane).scrollTop, markOf(env)], [500 + count, 0, 500 + count], 'Latest goes to the newest post')
      await teardown()
    }
  }
})

test('a host that hides the pane without unmounting it gives the reading position back', async () => {
  const resize = spyResize()
  const { env, pane } = await board(makePosts(40))
  await env.advance(DWELL)
  await scrollFeed(pane, 1530)
  assert.equal(offsetOf(pane, 25), -30)
  for (const count of [0, 3]) {
    // A hidden element has no size and says that it is not scrolled; shown again, the browser puts its scroll back.
    const { scrollTop } = feedOf(pane)
    fakeFeedLayout({ clientHeight: 0, postHeight: 0 })
    feedOf(pane).scrollTop = 0
    await resize(feedOf(pane))
    if (count) await arrive(env, count)
    fakeFeedLayout(LAYOUT)
    feedOf(pane).scrollTop = scrollTop
    await resize(feedOf(pane))
    await env.advance(DWELL)
    assert.deepEqual([offsetOf(pane, 25), markOf(env)], [-30, 40], `${count} arrived`)
  }
  assert.deepEqual(wayBack(pane), [null, 'Latest · 3 new'])
})

test('after a jump and a tab switch the Board is still at the target, with Resume, and the jump itself has ended', async () => {
  const { env, pane } = await board(makePosts(30, (seq) => (seq === 30 ? { author: 'coordinator', text: 'see #12' } : null)))
  env.ctx.storage.set(readMarkKey(), 1)
  await click(req(pane, '[data-seq="30"] [data-seq-ref="12"]'))
  const top = offsetOf(pane, 12)
  await click(button(pane, 'Overview'))
  await arrive(env, 2)
  await click(button(pane, 'Board'))
  await env.advance(DWELL)
  assert.deepEqual([offsetOf(pane, 12), markOf(env), wayBack(pane)], [top, 1, ['Resume · 2 new', 'Latest · 2 new']])
  assert.equal(absent(pane, '[data-focused]'), true, 'nothing lands a second time')
  await scrollFeed(pane, 0)
  await env.advance(DWELL)
  assert.deepEqual([markOf(env), wayBack(pane)], [32, [null, null]])
})

test('from a restored place both ends of the Board can be reached with at most 200 posts mounted', async () => {
  const { env, pane } = await board(makePosts(500))
  await scrollFeed(pane, 1e9)
  await click(button(pane, 'Load earlier'))
  await scrollFeed(pane, 1e9)
  await click(button(pane, 'Overview'))
  await arrive(env, 5)
  await click(button(pane, 'Board'))
  const most = []
  for (let i = 0; i < 9 && !absent(pane, '[data-board-earlier] button'); i += 1) {
    await scrollFeed(pane, 1e9)
    if (!absent(pane, '[data-board-earlier] button')) await click(button(pane, 'Load earlier'))
    most.push(shownSeqs(pane).length)
  }
  assert.equal(shownSeqs(pane).at(-1), 1, 'the oldest post')
  for (let i = 0; i < 9 && (feedOf(pane).scrollTop > 0 || !absent(pane, '[data-board-has-newer]')); i += 1) {
    await scrollFeed(pane, 0)
    most.push(shownSeqs(pane).length)
  }
  assert.deepEqual([shownSeqs(pane)[0], Math.max(...most), wayBack(pane)], [505, 200, [null, null]])
})

test('a filter that is kept over a tab switch keeps the reading position, and clearing it shows the same post', async () => {
  const { pane } = await board(makePosts(40))
  await scrollFeed(pane, 1530)
  await type(req(pane, '[data-board-search]'), 'post 2')
  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  assert.equal(offsetOf(pane, 25), -30, 'with the search')
  await type(req(pane, '[data-board-search]'), '')
  assert.equal(offsetOf(pane, 25), -30, 'without it')
})

test('another Swarm, a closed pane and Posts on a Member row forget the reading position', async () => {
  const swarms = ['sw1', 'sw2'].map((id) => ({ id, title: id === 'sw1' ? 'Ship' : 'Verify', members: ROSTER, plan: PLAN, posts: makePosts(20) }))
  const fresh = (pane, name) => assert.deepEqual([feedOf(pane).scrollTop, wayBack(pane)], [0, [null, null]], name)
  const { env, pane } = await openBoard({}, { swarms, title: /Ship/, layout: LAYOUT })
  const open = async (id) => {
    await click(button(pane, 'Swarms'))
    await click(req(pane, `[data-swarm-row="${id}"]`))
    await env.tick()
    await click(req(pane, '[data-tab="board"]'))
  }
  await scrollFeed(pane, 900)
  await open('sw2')
  fresh(pane, 'another Swarm')
  await open('sw1')
  fresh(pane, 'the first Swarm again')

  await scrollFeed(pane, 900)
  await click(req(pane, '[data-tab="members"]'))
  await click(req(pane, '[data-member-control="posts"]'))
  fresh(pane, 'Posts on a Member row')

  await click(req(pane, '[data-tab="overview"]'))
  await click(req(pane, '[data-tab="board"]'))
  await click(req(pane, '[data-board-scope-clear]'))
  await scrollFeed(pane, 900)
  await act(async () => { env.fake.lastWorkspace().options.onClose() })
  await unmount(pane)
  const again = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  if (absent(again, '[data-tab="board"]')) await click(req(again, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(again, '[data-tab="board"]'))
  fresh(again, 'a closed pane')
})

test('a pane that moves to another zone keeps the reading position, in one commit or with a gap', async () => {
  const { env, pane } = await board(makePosts(40, (seq) => (seq === 25 ? { author: 'coordinator', text: 'see #12' } : null)))
  await env.advance(DWELL)
  const render = env.fake.lastWorkspace().options.render
  let relocate
  function Zones() {
    const [zone, setZone] = React.useState(0)
    relocate = () => setZone((n) => n + 1)
    return React.createElement(React.Fragment, { key: zone }, render())
  }
  await unmount(pane)
  const zones = await mount(React.createElement(Zones))
  await env.tick()
  if (absent(zones, '[data-board-feed]')) await click(req(zones, '[data-tab="board"]'))
  await scrollFeed(zones, 1530)
  await act(async () => { relocate() })
  await env.tick()
  assert.deepEqual([offsetOf(zones, 25), markOf(env)], [-30, 40], 'in one commit')
  await click(req(zones, '[data-seq="25"] [data-seq-ref="12"]'))
  await scrollFeed(zones, feedOf(zones).scrollTop - 60)
  const top = offsetOf(zones, 12)
  await act(async () => { relocate() })
  await env.tick()
  assert.deepEqual([offsetOf(zones, 12), wayBack(zones)[0]], [top, 'Resume'], 'after a jump, where the reader scrolled to')
  await click(req(zones, '[data-board-resume]'))
  await scrollFeed(zones, 1530)
  await unmount(zones)
  await arrive(env, 2)
  const later = await mount(render())
  await env.tick()
  await env.advance(DWELL)
  assert.deepEqual([offsetOf(later, 25), markOf(env), wayBack(later)], [-30, 40, [null, 'Latest · 2 new']], 'with a gap')
})

test('posts that arrive while the reader is scrolling do not pull the feed back', async () => {
  const { env, pane } = await board(makePosts(40))
  await scrollFeed(pane, 1530)
  assert.equal(offsetOf(pane, 25), -30)
  feedOf(pane).scrollTop += 200 // the scroll is under way: its event comes after the arrival
  await arrive(env, 2)
  assert.equal(offsetOf(pane, 25), -230, 'only the new posts above are taken into account')
  await scrollFeed(pane, feedOf(pane).scrollTop + 50)
  assert.equal(offsetOf(pane, 25), -280)
  await arrive(env)
  assert.equal(offsetOf(pane, 25), -280, 'and the reading post is the one after the scroll')
})

test('Show less on a post whose top was scrolled out shows its top', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')
  const layout = { clientHeight: 300, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq === 10 ? 600 : 40) }
  const { pane } = await board(makePosts(20, (seq) => (seq === 10 ? { author: 'impl-1', text: lines } : null)), { layout })
  await scrollFeed(pane, 800) // #10 is the first post in view
  await click(req(pane, '[data-seq="10"] [data-post-fold="more"]'))
  await scrollFeed(pane, 1200)
  assert.equal(offsetOf(pane, 10), -400)
  await click(req(pane, '[data-seq="10"] [data-post-fold="less"]'))
  assert.equal(offsetOf(pane, 10), 0)
})

test('2,000 loaded posts: opening, a poll and a scroll measure, draw and ask no more than before', async () => {
  const proto = window.HTMLElement.prototype
  const dates = Intl.DateTimeFormat.prototype
  const format = Object.getOwnPropertyDescriptor(dates, 'format')
  const seen = { rects: 0, posts: 0 }
  // A drawn post writes its exact time once.
  Object.defineProperty(dates, 'format', {
    configurable: true,
    get() {
      const own = format.get.call(this)
      return (...args) => {
        if (this.resolvedOptions().dateStyle) seen.posts += 1
        return own(...args)
      }
    },
  })
  onTeardown(() => Object.defineProperty(dates, 'format', format))
  const { env, pane } = await board(makePosts(2000))
  await click(req(pane, '[data-board-filter-toggle]'))
  await click(req(pane, '[data-board-resume-history]'))
  await click(req(pane, '[data-board-filter-toggle]'))
  await env.advance(DWELL)
  await click(button(pane, 'Overview'))
  const rect = proto.getBoundingClientRect
  proto.getBoundingClientRect = function () {
    seen.rects += 1
    return rect.call(this)
  }
  onTeardown(() => { proto.getBoundingClientRect = rect })
  const during = async (step) => {
    Object.assign(seen, { rects: 0, posts: 0 })
    env.clearCalls()
    await step()
    return [seen.rects, seen.posts, env.paths().filter((path) => path.includes('/messages')).length]
  }
  const spent = {
    open: await during(() => click(button(pane, 'Board'))),
    quiet: await during(() => env.tick()),
    following: await during(() => arrive(env)),
    scroll: await during(() => scrollFeed(pane, 7000)),
    reading: await during(() => arrive(env)),
  }
  // [rectangles read, posts drawn, history requests], as measured before the Board kept a reading position
  const limits = { open: [203, 200, 0], quiet: [0, 0, 0], following: [9, 1, 0], scroll: [142, 0, 0], reading: [290, 1, 0] }
  const over = Object.entries(spent).filter(([step, values]) => values.some((value, i) => value > limits[step][i]))
  assert.deepEqual(over, [])
})
