// The short motions of the pane: a new post, the target of a jump, the filter panel, the change of tab and the loading
// screen. Each test counts the calls of `Element.animate`. Never pass a DOM node to an assert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { React, absent, act, button, click, hasButton, member, mount, openPane, run, scrollFeed, settle, setup, textOf, type, unmount } from './harness.mjs'
import { ROSTER, assertLanded, holdMessages, httpErr, makePosts, onTeardown, openBoard, openSwarm, req, teardown } from './seq-jump.mjs'

afterEach(teardown)

const PANE_ID = 'plugin-workspace:swarm-board'
const LAYOUT = { clientHeight: 300, postHeight: 100 }
const PLACES = [
  ['article[data-seq]', (el) => `post ${el.getAttribute('data-seq')}`],
  ['[data-post-flash]', (el) => `flash ${el.closest('[data-seq]').getAttribute('data-seq')}`],
  ['[data-board-filter-panel]', () => 'panel'],
  ['[role="tabpanel"]', () => 'tab'],
  ['[data-loading-placeholder]', () => 'loading'],
]

/** Every animation of these parts of the pane while the test runs: `{ part, frames, options, ended }`. */
function countMotions() {
  const all = []
  const every = []
  const proto = window.Element.prototype
  const before = Object.getOwnPropertyDescriptor(proto, 'animate')
  proto.animate = function animate(frames, options) {
    const place = PLACES.find(([selector]) => this.matches(selector))
    const motion = { part: place ? place[1](this) : 'other', frames, options, ended: false }
    if (place) all.push(motion)
    every.push(place ? motion.part : ([...this.attributes].map((a) => a.name).find((name) => name.startsWith('data-')) ?? this.tagName))
    return { cancel: () => { motion.ended = true } }
  }
  onTeardown(() => (before ? Object.defineProperty(proto, 'animate', before) : delete proto.animate))
  let seen = 0
  return {
    /** The parts that started one since the last call, in order of their name. */
    news: () => {
      const parts = all.slice(seen).map((motion) => motion.part).sort()
      seen = all.length
      return parts
    },
    /** The same for every animation of the pane: these parts, and any other by its first data attribute. */
    all: () => every.splice(0).sort(),
    of: (part) => all.filter((motion) => motion.part === part),
    running: () => all.filter((motion) => !motion.ended).map((motion) => motion.part).sort(),
  }
}

const arrive = async (env, count = 1, author = 'impl-1') => {
  env.backend.addPosts('sw1', count, author)
  await env.tick()
}
const goTab = (pane, tab) => click(req(pane, `[data-tab="${tab}"]`))
const goLatest = (pane) => click(req(pane, '[data-board-resume], [data-jump-latest]'))
const showPane = (env, shown) => act(async () => env.fake.pane(PANE_ID).set(shown))
const cite = (seq, target) => (at) => (at === seq ? { author: 'coordinator', text: `see #${target}` } : null)

test('a poll that brings two posts starts two entries, and the next poll none', async () => {
  const motions = countMotions()
  const { env } = await openBoard({ posts: makePosts(4) }, { layout: LAYOUT })
  assert.deepEqual(motions.news().filter((part) => part !== 'loading' && part !== 'tab'), [], 'the first read')
  await arrive(env, 2)
  assert.deepEqual(motions.news(), ['post 5', 'post 6'])
  await env.tick()
  assert.deepEqual(motions.news(), [], 'a poll that brings nothing')
  await arrive(env, 1)
  assert.deepEqual(motions.news(), ['post 7'], 'the older ones do not enter again')
})

test('a post that was there already never enters: Load earlier, a filter, a tab, another Swarm', async () => {
  const motions = countMotions()
  const { env, pane } = await openBoard({ posts: makePosts(230) }, { layout: LAYOUT })
  motions.news()
  await click(req(pane, '[data-board-earlier] button'))
  assert.equal(absent(pane, '[data-seq="1"]'), false, 'older posts are shown')
  assert.deepEqual(motions.news(), [], 'Load earlier')
  await goLatest(pane)

  const search = req(pane, '[data-board-search]')
  await type(search, 'post 23')
  await arrive(env)
  assert.deepEqual(motions.news(), ['post 231'], 'a filter lets a matching new post enter')
  await type(search, 'nothing like it')
  await arrive(env)
  assert.deepEqual(motions.news(), [], 'and one that it hides does not')
  await type(search, '')
  assert.equal(absent(pane, '[data-seq="232"]'), false)
  assert.deepEqual(motions.news(), [], 'nor when the filter is gone')

  await goTab(pane, 'members')
  await arrive(env)
  await goTab(pane, 'board')
  assert.deepEqual(motions.news(), ['tab', 'tab'], 'a post that came while another tab was open')

  await click(button(pane, /Swarms/))
  env.backend.addPosts('sw1', 2, 'impl-1')
  await env.tick()
  await click(button(pane, /Ship/))
  await env.tick()
  await goTab(pane, 'board')
  assert.equal(absent(pane, '[data-seq="235"]'), false)
  assert.deepEqual(motions.news().filter((part) => part !== 'loading'), ['tab'], 'posts that came while the Swarm was closed')
  await arrive(env)
  assert.deepEqual(motions.news(), ['post 236'], 'the pane follows it again')
})

test('the first read after a failure brings its posts without a motion', async () => {
  // The open Swarm is read before the list, so a list that fails keeps back no post.
  for (const [name, path, error, before = []] of [
    ['the Swarm did not answer', '/swarms/sw1', httpErr(503, 'db_unavailable')],
    ['the list did not answer', '/swarms', httpErr(503, 'db_unavailable'), ['post 6']],
    ['the Swarm was refused', '/swarms/sw1', httpErr(403)],
  ]) {
    const motions = countMotions()
    const { env, pane } = await openBoard({ posts: makePosts(4) }, { layout: LAYOUT })
    await arrive(env)
    motions.news()
    const handle = env.backend.handle.bind(env.backend)
    env.backend.handle = (url, opts) => {
      if (url.split('?')[0] === path) throw error
      return handle(url, opts)
    }
    await arrive(env)
    assert.deepEqual(motions.news(), before, name)
    env.backend.handle = handle
    await arrive(env)
    await env.tick()
    assert.equal(absent(pane, '[data-seq="7"]'), false, `${name}: the posts are there`)
    assert.deepEqual(motions.news(), [], name)
    await arrive(env)
    assert.deepEqual(motions.news(), ['post 8'], `${name}: then new posts enter again`)
    await teardown()
  }
})

test('each jump flashes its post once, also a second jump to the same post, and the ring stays', async () => {
  const motions = countMotions()
  const { env, pane } = await openBoard({ posts: makePosts(12, cite(12, 3)) }, { layout: LAYOUT })
  motions.news()
  const jump = () => click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
  await jump()
  assertLanded(pane, 3)
  assert.deepEqual(motions.news(), ['flash 3'])
  const post = req(pane, '[data-seq="3"]')
  assert.match(post.style.outline, /^2px solid/, 'the ring')
  await env.tick()
  await scrollFeed(pane, 500)
  assert.deepEqual(motions.news(), [], 'neither a poll nor a scroll flashes it again')
  await jump()
  assert.deepEqual(motions.news(), ['flash 3'], 'the second jump')
  const [first, second] = motions.of('flash 3')
  assert.deepEqual([first.ended, second.ended, second.options.iterations ?? 1], [true, false, 1], 'one at a time, and it ends by itself')
  assert.equal(second.frames.at(-1).opacity, 0)
})

test('a jump that has to load flashes when it lands, and one that fails does not', async () => {
  const motions = countMotions()
  const { env, pane } = await openBoard({ posts: makePosts(230, cite(230, 3)) }, { layout: LAYOUT })
  motions.news()
  const pages = holdMessages(env)
  await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
  await pages.rejectAll(httpErr(500))
  assert.deepEqual(motions.news(), [], 'on its way and failed')
  await click(req(pane, '[data-board-jump-action]'))
  await pages.releaseAll()
  assertLanded(pane, 3)
  assert.deepEqual(motions.news(), ['flash 3'])
})

test('a Board that comes back to the target of a jump does not flash it again', async () => {
  const motions = countMotions()
  const { env, pane } = await openBoard({ posts: makePosts(12, cite(12, 3)) }, { layout: LAYOUT })
  await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
  motions.news()
  await goTab(pane, 'overview')
  await goTab(pane, 'board')
  assert.deepEqual(motions.news(), ['tab', 'tab'])
  await click(req(pane, '[data-board-resume]'))
  await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
  motions.news()
  // The host moves the pane to another zone: the same render, mounted again.
  const render = env.fake.lastWorkspace().options.render
  await unmount(pane)
  const moved = await mount(React.createElement(React.Fragment, null, render()))
  assert.equal(req(moved, '[data-seq="3"]').getAttribute('data-focused'), 'true')
  assert.deepEqual(motions.news(), [])
})

test('the filter panel and the tabs open with a short motion that nothing waits for', async () => {
  const motions = countMotions()
  const { pane } = await openBoard({ posts: makePosts(4) }, { layout: LAYOUT })
  assert.deepEqual(motions.news(), ['loading', 'tab'], 'from the Overview, on which the Swarm opened without one')
  const toggle = req(pane, '[data-board-filter-toggle]')
  await click(toggle)
  assert.deepEqual(motions.news(), ['panel'])
  await click(req(pane, '[data-member-chip="impl-1"]'))
  assert.equal(textOf(req(pane, '[data-board-scope-label]')), 'From or to @impl-1', 'a press right after the panel opened')
  await goTab(pane, 'overview')
  await goTab(pane, 'board')
  assert.equal(absent(pane, '[data-board-filter-panel]'), false, 'the panel is still open')
  assert.deepEqual(motions.news(), ['tab', 'tab'], 'and it does not open again')
  await click(toggle.isConnected ? toggle : req(pane, '[data-board-filter-toggle]'))
  assert.deepEqual([absent(pane, '[data-board-filter-panel]'), motions.news()], [true, []], 'it closes at once')

  const press = (key) => act(async () => {
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  req(pane, '[data-tab="board"]').focus()
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight']) await press(key)
  assert.equal(document.activeElement.getAttribute('data-tab'), 'graph', 'three keys in a row move three tabs')
  assert.equal(document.activeElement.getAttribute('aria-selected'), 'true')
  assert.deepEqual(motions.news(), ['tab', 'tab', 'tab'])
  assert.deepEqual(motions.running().filter((part) => part === 'tab'), ['tab'], 'only the last one still runs')
  for (const { options } of [...motions.of('tab'), ...motions.of('panel')]) assert.equal(options.duration <= 200, true)
})

test('a link that opens another Swarm shows its Overview without the motion of a tab', async () => {
  const motions = countMotions()
  const swarms = [{ id: 'sw1', title: 'Ship', posts: makePosts(4) }, { id: 'sw2', title: 'Dock', posts: makePosts(2) }]
  const { env, pane } = await openBoard({}, { layout: LAYOUT, swarms })
  const link = await mount(env.contribution('transcript.directives').data.render({ attrs: { id: 'sw2' } }))
  motions.news()
  await click(req(link, 'button'))
  await env.tick()
  assert.deepEqual([req(pane, '[role="tab"][aria-selected="true"]').getAttribute('data-tab'), /Dock/.test(textOf(pane))], ['overview', true])
  assert.deepEqual(motions.news(), ['loading'])
})

/** Two Swarms whose chats the operator can go to. The pane follows the chat and keeps its tab, here the Board. */
async function boardOfTwoChats(posts) {
  const swarms = ['sw1', 'sw2'].map((id) => ({ id, title: `Title ${id}`, lead_session_id: `lead-${id}`, members: ROSTER, posts: id === 'sw1' ? posts : makePosts(2) }))
  const env = await setup({ swarms })
  const pane = await openPane(env)
  const chat = async (id) => {
    await act(async () => env.fake.focusChat(`lead-${id}`))
    await env.advance(0)
  }
  await chat('sw1')
  await goTab(pane, 'board')
  return { env, pane, chat }
}

test('on a Board that comes back from what the pane kept, the posts of the fresh read do not enter, and the next one does', async () => {
  // One missed post comes as a delta, 250 as a full read of the newest ones.
  for (const missed of [1, 250]) for (const failsFirst of [false, true]) {
    const name = `${missed} missed${failsFirst ? ', and the first read fails' : ''}`
    const motions = countMotions()
    const { env, pane, chat } = await boardOfTwoChats(makePosts(5))
    await chat('sw2')
    env.backend.addPosts('sw1', missed, 'impl-1')
    await env.tick() // the list says how far the kept posts are behind
    const handle = env.backend.handle.bind(env.backend)
    const waiting = []
    env.backend.handle = (path, opts) => {
      if (path.split('?')[0] !== '/swarms/sw1') return handle(path, opts)
      return new Promise((resolve, reject) => waiting.push(() => (failsFirst ? reject(httpErr(503, 'db_unavailable')) : resolve(handle(path, opts)))))
    }
    motions.news()
    await chat('sw1')
    assert.deepEqual([absent(pane, '[data-seq="5"]'), absent(pane, `[data-seq="${5 + missed}"]`)], [false, true], `${name}: the kept posts are on screen`)
    assert.deepEqual(motions.news(), [], `${name}: they start nothing, nor does the change of Swarm`)
    env.backend.handle = handle
    await act(async () => { for (const go of waiting.splice(0)) go() })
    await env.tick()
    assert.equal(absent(pane, `[data-seq="${5 + missed}"]`), false, `${name}: the fresh read is on the same Board`)
    assert.deepEqual(motions.news(), [], name)
    await arrive(env)
    assert.deepEqual(motions.news(), [`post ${6 + missed}`], `${name}: the pane follows it again`)
    await teardown()
  }
})

const T = 1_800_000_000
/** A Swarm with something on every tab: an interrupted Member, one that failed, and the line of a handoff on the Colony. */
const FULL = {
  members: [
    member('coordinator', { role: 'coordinator', state: 'lead' }),
    member('impl-1', { option_hint: 'code', created_at: T, last_post_seq: 1, status: 'idle', rule: 'run_interrupted', state: 'interrupted', state_reason: null }),
    member('verifier', { role: 'verifier', option_hint: 'review', created_at: T, last_post_seq: 1, status: 'idle', rule: 'run_ended', state: 'must_act', state_reason: 'stopped_without_done', run_state: 'stopped' }),
  ],
  runs: [run('impl-1', { started_at: T }), run('verifier', { started_at: T, ended_at: T + 1, end_status: 'error' })],
  posts: makePosts(3, () => ({ author: 'impl-1' })),
}
const TABS = ['overview', 'members', 'decisions', 'graph', 'history', 'board']

test('a change of tab moves the content of the new tab once, and starts no line, dot or mark of it again', async () => {
  const motions = countMotions()
  const { env, pane } = await openSwarm(FULL, { layout: LAYOUT })
  assert.equal(absent(pane, '[data-interrupted-line]'), false, 'the Overview has the line of the restart')
  await goTab(pane, 'graph')
  motions.all()
  env.backend.addPost('sw1', { author: 'impl-1', text: '@verifier over to you' })
  await env.fireIntervals(1500)
  assert.deepEqual(motions.all().filter((part) => part.startsWith('data-beam')), ['data-beam', 'data-beam-dot'], 'the Colony draws the handoff once')
  for (const tab of [...TABS, 'graph', 'overview']) {
    await goTab(pane, tab)
    assert.deepEqual(motions.all(), ['tab'], tab)
  }
})

test('with reduced motion nothing at all starts, on no tab', async () => {
  const own = window.matchMedia
  onTeardown(() => { window.matchMedia = own })
  window.matchMedia = (query) => ({ matches: /reduced-motion: reduce/.test(query), addEventListener() {}, removeEventListener() {} })
  const motions = countMotions()
  const { env, pane } = await openSwarm(FULL, { layout: LAYOUT })
  for (const tab of TABS) {
    await goTab(pane, tab)
    env.backend.addPost('sw1', { author: 'impl-1', text: '@verifier see #2' })
    await env.fireIntervals(1500)
  }
  await click(req(pane, '[data-seq="9"] [data-seq-ref="2"]'))
  assertLanded(pane, 2)
  assert.deepEqual(motions.all(), [])
})

test('only the filter panel moves; a post, a flash and a tab keep the rectangles that the reading position uses', async () => {
  const motions = countMotions()
  const { env, pane } = await openBoard({ posts: makePosts(12, cite(12, 3)) }, { layout: LAYOUT })
  await arrive(env)
  await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
  for (const part of ['post 13', 'flash 3', 'tab']) {
    const properties = motions.of(part).flatMap(({ frames }) => frames.flatMap(Object.keys))
    assert.deepEqual([...new Set(properties)], ['opacity'], part)
  }
})

/** The list of Swarms with one, Ship, that was not opened yet. */
async function listWithShip(posts) {
  const swarms = [{ id: 'sw0', title: 'Dock', posts: makePosts(2) }, { id: 'sw1', title: 'Ship', members: ROSTER, posts }]
  const { env, pane } = await openSwarm({}, { layout: LAYOUT, swarms, title: /Dock/ })
  await click(button(pane, /Swarms/))
  return { env, pane }
}

/** Opens Ship while the backend does not answer; the returned function lets it answer. */
async function openWithoutAnswer(env, pane) {
  const handle = env.backend.handle.bind(env.backend)
  const waiting = []
  env.backend.handle = (path, opts) =>
    path.startsWith('/swarms/sw1') ? new Promise((resolve) => waiting.push(() => resolve(handle(path, opts)))) : handle(path, opts)
  await click(button(pane, /Ship/))
  return async () => {
    env.backend.handle = handle
    for (const go of waiting.splice(0)) go()
    await env.tick()
  }
}

test('the loading screen pulses until the first answer', async () => {
  const motions = countMotions()
  const { env, pane } = await listWithShip(makePosts(4))
  motions.news()
  const answer = await openWithoutAnswer(env, pane)
  const [pulse] = motions.of('loading').slice(-1)
  assert.deepEqual([motions.news(), pulse.options.iterations, pulse.ended], [['loading'], Infinity, false])
  await answer()
  assert.equal(absent(pane, '[data-loading-placeholder]'), true)
  assert.deepEqual([pulse.ended, motions.news()], [true, []])
})

/** Opens a Swarm that is slow to answer, and does everything that has a motion. */
async function everything(before) {
  const motions = countMotions()
  const { env, pane } = await listWithShip(makePosts(12, cite(12, 3)))
  await before(env, pane, motions)
  motions.news()
  if (hasButton(pane, /Ship/)) await click(button(pane, /Ship/))
  await env.tick()
  await goTab(pane, 'board')
  await click(req(pane, '[data-board-filter-toggle]'))
  await arrive(env)
  await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
  return { env, pane, motions }
}

/** Opens Ship while the pane is hidden, which reads nothing, then lets the pane read it and hides it again. */
async function openOutOfSight(env, pane, motions) {
  await showPane(env, false)
  motions.news()
  await click(button(pane, /Ship/))
  assert.deepEqual([absent(pane, '[data-loading-placeholder]'), motions.news()], [false, []])
  await showPane(env, true)
  await env.tick()
  await showPane(env, false)
}

test('with reduced motion, or while the pane is hidden, none of them starts', async () => {
  const own = window.matchMedia
  onTeardown(() => { window.matchMedia = own })
  const reduce = () => { window.matchMedia = (query) => ({ matches: /reduced-motion: reduce/.test(query), addEventListener() {}, removeEventListener() {} }) }
  for (const [name, before, want] of [
    ['motion as usual', () => {}, ['flash 3', 'loading', 'panel', 'post 13', 'tab']],
    ['reduced motion', reduce, []],
    ['a hidden pane', openOutOfSight, []],
  ]) {
    window.matchMedia = own
    const { env, pane, motions } = await everything(before)
    const isHidden = name === 'a hidden pane'
    assert.equal(absent(pane, '[data-seq="13"]'), isHidden, `${name}: the post is there once the pane reads it`)
    assertLanded(pane, 3, name)
    assert.deepEqual(motions.news(), want, name)
    if (isHidden) {
      await showPane(env, true)
      await settle()
      assert.equal(absent(pane, '[data-seq="13"]'), false)
      assert.deepEqual(motions.news(), [], 'nor does it catch up when the pane shows again')
    }
    await teardown()
  }
})

test('the loading screen pulses again when the pane comes back before the answer', async () => {
  const motions = countMotions()
  const { env, pane } = await listWithShip(makePosts(4))
  await openWithoutAnswer(env, pane)
  motions.news()
  await showPane(env, false)
  assert.deepEqual(motions.running(), [])
  await showPane(env, true)
  assert.deepEqual([motions.news(), motions.running()], [['loading'], ['loading']])
})

test('a motion ends when its part leaves the screen in the middle of it', async () => {
  const leave = {
    'another tab': ({ pane }) => goTab(pane, 'overview'),
    'the list of Swarms': ({ pane }) => click(button(pane, /Swarms/)),
    'the pane goes behind another one': ({ env }) => showPane(env, false),
    'the host takes the pane away': ({ pane }) => unmount(pane),
    'the plugin stops': async ({ env }) => act(async () => { env.unload() }),
  }
  for (const [name, go] of Object.entries(leave)) {
    const { env, pane, motions } = await everything(() => {})
    assert.deepEqual(motions.running(), ['flash 3', 'panel', 'post 13', 'tab'], `${name}: all of them run`)
    await go({ env, pane })
    assert.deepEqual(motions.running(), name === 'another tab' ? ['tab'] : [], `${name}: only the new tab may still move`)
    await teardown()
  }
  // Inside the Board: the panel closes, and the way back to the newest post ends the flash.
  const { pane, motions } = await everything(() => {})
  await click(req(pane, '[data-board-filter-toggle]'))
  await goLatest(pane)
  assert.deepEqual(motions.running(), ['post 13', 'tab'])
})

test('a post that a filter takes away in the middle of its entry ends it', async () => {
  const motions = countMotions()
  const { env, pane } = await openBoard({ posts: makePosts(4), members: [member('coordinator', { role: 'coordinator' }), member('impl-1')] }, { layout: LAYOUT })
  await arrive(env)
  await type(req(pane, '[data-board-search]'), 'post 2')
  assert.deepEqual(motions.running().filter((part) => part.startsWith('post')), [])
})
