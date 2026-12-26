// Graph tab screen-parity tests for live Mentions slots, Replay travel-dot eligibility, and Colony zoom:
// A. Live Mentions slots survive Colony round trips; Replay keeps canonical slots; Swarm switch resets.
// B. Replay travel-dot eligibility stays latched for the active step across mid-step Speed/Pacing changes.
// C. Resizing while Mentions is open clamps stored Colony zoom and preserves selection on return.
// C'. Live Plan/geometry changes while Mentions is open keep Colony zoom parity with main.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  React,
  absent,
  act,
  button,
  cleanup,
  click,
  member,
  mount,
  openPane,
  select,
  settle,
  setup,
} from './harness.mjs'
import { byThread, fourThreadSwarm, mockGraphWidth, openGraph, req, stubReducedMotion } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const GraphTab = plugin.TABS.find((entry) => entry.id === 'graph').view
const { REPLAY_EVEN_MS, REPLAY_HOLD_MS, REPLAY_TRAVEL_MS, colonyLayout } = plugin

const T = 1_800_000_000
const FOUR_THREAD_IDS = ['thread-0', 'thread-1', 'thread-2', 'thread-3']

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const ctrl = (root, name) => req(root, `[data-replay-control="${name}"]`)
const pos = (root) => req(root, '[data-graph-summary]').getAttribute('data-replay-position')
const radiusOf = (root) => Number(req(root, '[data-colony-map]').getAttribute('data-colony-radius'))

function nodeBox(root, name) {
  const el = req(root, `[data-mentions-node="${name}"]`)
  const left = parseFloat(el.style.left)
  const top = parseFloat(el.style.top)
  const width = parseFloat(el.style.width)
  const height = parseFloat(el.style.height)
  return {
    left,
    top,
    cx: Number((left + width / 2).toFixed(2)),
    cy: Number((top + height / 2).toFixed(2)),
  }
}

function setMemberCreatedAt(env, map) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.members) res.members = res.members.map((m) => (m.name in map ? { ...m, created_at: map[m.name] } : m))
    return res
  }
}

function boardRootOf(env) {
  const el = env.contribution('statusBar.right').render()
  return { Provider: el.type, app: el.props.value }
}

function detailOf(env, swarmId) {
  const swarm = env.backend.swarm(swarmId)
  const raw = env.backend.detail(swarm, new URLSearchParams())
  return plugin.fullDetail(swarmId, raw)
}

async function mountGraphTab(env, initialDetail) {
  const { Provider, app } = boardRootOf(env)
  let setCurrentDetail = null
  function GraphHost() {
    const [current, setCurrent] = React.useState(initialDetail)
    setCurrentDetail = setCurrent
    React.useEffect(() => app.mountPane(), [])
    return React.createElement(Provider, { value: app }, React.createElement(GraphTab, { detail: current }))
  }
  const container = await mount(React.createElement(GraphHost))
  await env.tick()
  return {
    app,
    container,
    async setDetail(nextDetail) {
      await act(async () => {
        setCurrentDetail(nextDetail)
      })
      await settle()
    },
  }
}

function captureDotAnimations() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const records = []
  proto.animate = function animate(_frames, options) {
    const beam = this.getAttribute?.('data-beam-dot') ?? null
    const replay = this.getAttribute?.('data-replay-dot') ?? null
    const record = { beam, replay, duration: options?.duration ?? null, cancelled: 0 }
    if (beam !== null || replay !== null) records.push(record)
    return {
      cancel() {
        record.cancelled += 1
      },
      finish() {},
      onfinish: null,
    }
  }
  cleanups.push(() => {
    if (orig === undefined) delete proto.animate
    else proto.animate = orig
  })
  return {
    records: () => records.map((r) => ({ ...r })),
    clear: () => records.splice(0),
  }
}

// -- A. Live Mentions slots across Colony round trip ------------------------------------------

test('A. Live Mentions slots survive Colony round trip, Replay uses canonical slots, and Swarm switch resets cleanly', async (t) => {
  const makeMembers = () => [member('coordinator', { role: 'coordinator' }), member('alpha'), member('beta')]
  const enlistTimes = { coordinator: T, alpha: T + 60, beta: T + 180 }

  await t.test('post arrives on Mentions: Colony round trip preserves live slots, Replay stays canonical, Swarm switch resets', async () => {
    const stage = mockGraphWidth(380, cleanups)
    const env = await setup({
      swarms: [
        {
          id: 'sw-a',
          title: 'Alpha',
          members: makeMembers(),
          posts: [{ author: 'coordinator', text: '@alpha kickoff' }],
        },
        {
          id: 'sw-b',
          title: 'Beta',
          members: makeMembers(),
          posts: [
            { author: 'coordinator', text: '@alpha kickoff' },
            { author: 'beta', text: '@alpha already posted before opening' },
          ],
        },
      ],
    })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, enlistTimes)
    env.backend.swarm('sw-a').posts[0].created_at = T + 200
    env.backend.swarm('sw-b').posts[0].created_at = T + 200
    env.backend.swarm('sw-b').posts[1].created_at = T + 380

    const pane = await openPane(env)
    await click(button(pane, /Alpha/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await click(req(pane, '[data-graph-view="mentions"]'))
    await stage.resize(380)

    const initial = { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') }
    assert.notEqual(initial.alpha.left, initial.beta.left, 'precondition: alpha and beta occupy distinct ring slots')

    // Later-enlisted beta posts #2 before alpha posts anything; live slots stay put on poll.
    env.backend.addPost('sw-a', { author: 'beta', text: '@alpha first worker post' })
    env.backend.swarm('sw-a').posts[1].created_at = T + 380
    await env.tick()
    assert.equal(absent(pane, '[data-mentions-edge="beta->alpha"]'), false, 'poll renders new beta->alpha edge')
    assert.deepEqual(
      { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') },
      initial,
      'live poll keeps established alpha/beta slots',
    )

    // Toggle Colony -> Mentions: live alpha/beta slots must NOT swap.
    await click(req(pane, '[data-graph-view="colony"]'))
    assert.deepEqual(
      { colonyShown: !absent(pane, '[data-colony-map]'), mentionsAbsent: absent(pane, '[data-mentions-graph]') },
      { colonyShown: true, mentionsAbsent: true },
    )
    await click(req(pane, '[data-graph-view="mentions"]'))
    assert.deepEqual(
      { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') },
      initial,
      'returning from Colony keeps live Mentions slots without swapping alpha and beta',
    )

    // Replay still uses canonical author-first slots (beta posted before silent alpha).
    await click(ctrl(pane, 'back'))
    assert.equal(pos(pane), '1')
    const canonical = { alpha: initial.beta, beta: initial.alpha }
    assert.deepEqual(
      { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') },
      canonical,
      'Replay uses canonical author-first slots',
    )

    // Returning to Live restores the preserved live slots.
    await click(ctrl(pane, 'live'))
    assert.equal(pos(pane), null)
    assert.deepEqual(
      { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') },
      initial,
      'exiting Replay returns to the preserved live slots',
    )

    // Switching to Swarm Beta (where beta already authored #2 before first view) starts with fresh canonical slots.
    await click(button(pane, 'Swarms'))
    await click(button(pane, /Beta/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await click(req(pane, '[data-graph-view="mentions"]'))
    await stage.resize(380)
    assert.deepEqual(
      { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') },
      canonical,
      'switching Swarm resets live Mentions slots cleanly',
    )
  })

  await t.test('post arrives while on Colony: returning to Mentions preserves established live slots', async () => {
    const stage = mockGraphWidth(380, cleanups)
    const env = await setup({
      swarms: [
        {
          id: 'sw-a',
          title: 'Alpha',
          members: makeMembers(),
          posts: [{ author: 'coordinator', text: '@alpha kickoff' }],
        },
      ],
    })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, enlistTimes)
    env.backend.swarm('sw-a').posts[0].created_at = T + 200

    const pane = await openPane(env)
    await click(button(pane, /Alpha/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await click(req(pane, '[data-graph-view="mentions"]'))
    await stage.resize(380)

    const initial = { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') }
    await click(req(pane, '[data-graph-view="colony"]'))

    // While viewing Colony, later-enlisted beta posts #2 -> alpha.
    env.backend.addPost('sw-a', { author: 'beta', text: '@alpha arrived while on Colony' })
    env.backend.swarm('sw-a').posts[1].created_at = T + 380
    await env.tick()

    await click(req(pane, '[data-graph-view="mentions"]'))
    assert.equal(absent(pane, '[data-mentions-edge="beta->alpha"]'), false, 'new edge appears on Mentions return')
    assert.deepEqual(
      { alpha: nodeBox(pane, 'alpha'), beta: nodeBox(pane, 'beta') },
      initial,
      'established live Mentions slots stay put even when #2 arrives during Colony view',
    )
  })

  await t.test('in-place GraphTab detail switch resets live Mentions slots per Swarm id', async () => {
    const stage = mockGraphWidth(380, cleanups)
    const env = await setup({
      swarms: [
        {
          id: 'sw-a',
          title: 'Alpha',
          members: makeMembers(),
          posts: [{ author: 'coordinator', text: '@alpha kickoff' }],
        },
        {
          id: 'sw-b',
          title: 'Beta',
          members: makeMembers(),
          posts: [
            { author: 'coordinator', text: '@alpha kickoff' },
            { author: 'beta', text: '@alpha already posted' },
          ],
        },
      ],
    })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, enlistTimes)
    env.backend.swarm('sw-a').posts[0].created_at = T + 200
    env.backend.swarm('sw-b').posts[0].created_at = T + 200
    env.backend.swarm('sw-b').posts[1].created_at = T + 380

    const host = await mountGraphTab(env, detailOf(env, 'sw-a'))
    const root = host.container
    await click(req(root, '[data-graph-view="mentions"]'))
    await stage.resize(380)

    const initial = { alpha: nodeBox(root, 'alpha'), beta: nodeBox(root, 'beta') }
    env.backend.addPost('sw-a', { author: 'beta', text: '@alpha late first post' })
    env.backend.swarm('sw-a').posts[1].created_at = T + 380
    await host.setDetail(detailOf(env, 'sw-a'))
    assert.deepEqual({ alpha: nodeBox(root, 'alpha'), beta: nodeBox(root, 'beta') }, initial)

    await host.setDetail(detailOf(env, 'sw-b'))
    if (absent(root, '[data-mentions-graph]')) {
      await click(req(root, '[data-graph-view="mentions"]'))
    }
    assert.deepEqual(
      { alpha: nodeBox(root, 'alpha'), beta: nodeBox(root, 'beta') },
      { alpha: initial.beta, beta: initial.alpha },
      'in-place Swarm switch does not leak previous Swarm live slots',
    )
  })
})

// -- B. Replay motion on a mid-step Speed/Pacing change ---------------------------------------

test('B. Replay dot travel eligibility stays latched for the active step on mid-step Speed/Pacing changes', async (t) => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1'),
    member('verifier', { role: 'verifier' }),
  ]
  const plan = {
    goal: 'Ship',
    threads: [
      { title: 'Build', tasks: [{ title: 'Work', owner: 'impl-1' }] },
      { title: 'Verify', tasks: [{ title: 'Check', owner: 'verifier' }] },
    ],
  }
  const posts = [
    { author: 'coordinator', text: '@impl-1 kickoff' },
    { author: 'impl-1', text: '@verifier check' },
    { author: 'verifier', text: '@impl-1 ok' },
    { author: 'impl-1', text: '@coordinator [done] done' },
  ]

  async function openReplayPane() {
    stubReducedMotion(false, cleanups)
    const anim = captureDotAnimations()
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, plan, posts }] })
    cleanups.push(() => env.unload())
    const sw = env.backend.swarm('sw1')
    sw.created_at = T
    sw.posts.forEach((p, i) => {
      p.created_at = T + i * 30
    })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, 'Graph'))
    return { env, pane, anim }
  }

  const slowToFastCases = [
    {
      name: 'speed 1x -> 8x (even)',
      initSpeed: '1',
      initPacing: 'even',
      step1Ms: REPLAY_EVEN_MS,
      change: { speed: '8' },
      step2Ms: REPLAY_EVEN_MS / 8,
    },
    {
      name: 'speed 0.5x -> 4x (even)',
      initSpeed: '0.5',
      initPacing: 'even',
      step1Ms: REPLAY_EVEN_MS / 0.5,
      change: { speed: '4' },
      step2Ms: REPLAY_EVEN_MS / 4,
    },
    {
      name: 'pacing even -> real (30 s gap = 500 ms)',
      initSpeed: '1',
      initPacing: 'even',
      step1Ms: REPLAY_EVEN_MS,
      change: { pacing: 'real' },
      step2Ms: 500,
    },
  ]

  for (const [view, dotAttr, animKey] of [
    ['mentions', 'data-replay-dot', 'replay'],
    ['colony', 'data-beam-dot', 'beam'],
  ]) {
    for (const tc of slowToFastCases) {
      await t.test(`${view}: slow -> fast mid-step (${tc.name}) keeps step 1 animating and skips step 2`, async () => {
        const { env, pane, anim } = await openReplayPane()
        await click(req(pane, `[data-graph-view="${view}"]`))
        await select(req(pane, '[data-replay-speed]'), tc.initSpeed)
        await select(req(pane, '[data-replay-pacing]'), tc.initPacing)
        await settle()

        await click(ctrl(pane, 'start'))
        await click(ctrl(pane, 'play'))
        assert.equal(env.liveTimeouts()[0]?.ms, REPLAY_HOLD_MS)

        anim.clear()
        await env.advance(REPLAY_HOLD_MS)
        assert.deepEqual(
          {
            pos: pos(pane),
            timerMs: env.liveTimeouts()[0]?.ms ?? null,
            dotPresent: !absent(pane, `[${dotAttr}="coordinator->impl-1"]`),
            animCount: anim.records().length,
            animTarget: anim.records()[0]?.[animKey] ?? null,
            animDuration: anim.records()[0]?.duration ?? null,
            cancelled: anim.records()[0]?.cancelled ?? null,
          },
          {
            pos: '1',
            timerMs: tc.step1Ms,
            dotPresent: true,
            animCount: 1,
            animTarget: 'coordinator->impl-1',
            animDuration: REPLAY_TRAVEL_MS,
            cancelled: 0,
          },
          'step 1 starts travel animation under slow delay',
        )

        // Mid-step change across the 850 ms threshold must NOT cancel or remove step 1's dot.
        await env.advance(200)
        if (tc.change.speed) await select(req(pane, '[data-replay-speed]'), tc.change.speed)
        if (tc.change.pacing) await select(req(pane, '[data-replay-pacing]'), tc.change.pacing)
        await settle()

        assert.deepEqual(
          {
            pos: pos(pane),
            timerMs: env.liveTimeouts()[0]?.ms ?? null,
            dotPresent: !absent(pane, `[${dotAttr}="coordinator->impl-1"]`),
            animCount: anim.records().length,
            cancelled: anim.records()[0]?.cancelled ?? null,
          },
          {
            pos: '1',
            timerMs: tc.step1Ms,
            dotPresent: true,
            animCount: 1,
            cancelled: 0,
          },
          `${view} (${tc.name}): mid-step change must not cancel step 1 animation or hide the dot`,
        )

        // Once step 1's original timer finishes, step 2 reflects the new fast setting with zero travel animation.
        anim.clear()
        await env.advance(tc.step1Ms - 200)
        assert.deepEqual(
          {
            pos: pos(pane),
            timerMs: env.liveTimeouts()[0]?.ms ?? null,
            animCount: anim.records().length,
            mentionsDotAbsent: view === 'mentions' ? absent(pane, '[data-replay-dot]') : true,
          },
          {
            pos: '2',
            timerMs: tc.step2Ms,
            animCount: 0,
            mentionsDotAbsent: true,
          },
          `${view} (${tc.name}): step 2 applies new speed/pacing and skips travel animation`,
        )
      })
    }

    const fastToSlowCases = [
      {
        name: 'speed 2x -> 1x (even)',
        initSpeed: '2',
        initPacing: 'even',
        step1Ms: REPLAY_EVEN_MS / 2,
        change: { speed: '1' },
        step2Ms: REPLAY_EVEN_MS,
      },
      {
        name: 'pacing real -> even (30 s gap = 500 ms -> 1400 ms)',
        initSpeed: '1',
        initPacing: 'real',
        step1Ms: 500,
        change: { pacing: 'even' },
        step2Ms: REPLAY_EVEN_MS,
      },
    ]

    for (const tc of fastToSlowCases) {
      await t.test(`${view}: fast -> slow mid-step (${tc.name}) does not animate step 1 early and animates step 2`, async () => {
        const { env, pane, anim } = await openReplayPane()
        await click(req(pane, `[data-graph-view="${view}"]`))
        await select(req(pane, '[data-replay-speed]'), tc.initSpeed)
        await select(req(pane, '[data-replay-pacing]'), tc.initPacing)
        await settle()

        await click(ctrl(pane, 'start'))
        await click(ctrl(pane, 'play'))
        anim.clear()
        await env.advance(REPLAY_HOLD_MS)

        assert.deepEqual(
          {
            pos: pos(pane),
            timerMs: env.liveTimeouts()[0]?.ms ?? null,
            animCount: anim.records().length,
            mentionsDotAbsent: view === 'mentions' ? absent(pane, '[data-replay-dot]') : true,
          },
          {
            pos: '1',
            timerMs: tc.step1Ms,
            animCount: 0,
            mentionsDotAbsent: true,
          },
          'step 1 runs without travel animation under fast delay',
        )

        // Mid-step slowdown must NOT start a travel animation early on step 1.
        await env.advance(200)
        if (tc.change.speed) await select(req(pane, '[data-replay-speed]'), tc.change.speed)
        if (tc.change.pacing) await select(req(pane, '[data-replay-pacing]'), tc.change.pacing)
        await settle()

        assert.deepEqual(
          {
            pos: pos(pane),
            timerMs: env.liveTimeouts()[0]?.ms ?? null,
            animCount: anim.records().length,
            mentionsDotAbsent: view === 'mentions' ? absent(pane, '[data-replay-dot]') : true,
          },
          {
            pos: '1',
            timerMs: tc.step1Ms,
            animCount: 0,
            mentionsDotAbsent: true,
          },
          `${view} (${tc.name}): mid-step slowdown must not start step 1 travel animation early`,
        )

        // When step 1 finishes and step 2 lands, step 2 animates under the new slow setting.
        anim.clear()
        await env.advance(tc.step1Ms - 200)
        assert.deepEqual(
          {
            pos: pos(pane),
            timerMs: env.liveTimeouts()[0]?.ms ?? null,
            dotPresent: !absent(pane, `[${dotAttr}="impl-1->verifier"]`),
            animCount: anim.records().length,
            animTarget: anim.records()[0]?.[animKey] ?? null,
            animDuration: anim.records()[0]?.duration ?? null,
            cancelled: anim.records()[0]?.cancelled ?? null,
          },
          {
            pos: '2',
            timerMs: tc.step2Ms,
            dotPresent: true,
            animCount: 1,
            animTarget: 'impl-1->verifier',
            animDuration: REPLAY_TRAVEL_MS,
            cancelled: 0,
          },
          `${view} (${tc.name}): step 2 animates once step 1 finishes`,
        )
      })
    }
  }
})

// -- C. Resize in Mentions, then return to a zoomed Colony ------------------------------------

test('C. Resizing while Mentions is open clamps stored Colony zoom and preserves selection on return', async (t) => {
  const resizeCases = [
    {
      name: '356 -> 876 -> 356 (380->900->380 pane stage: widens to full fit and returns narrow, zoom kept)',
      start: 356,
      excursion: [876, 356],
      expectZoomed: 'true',
    },
    {
      name: '380 -> 900 -> 380 (widens to full fit and returns narrow, zoom kept)',
      start: 380,
      excursion: [900, 380],
      expectZoomed: 'true',
    },
    {
      name: '380 -> 460 -> 420 (modest widen + correction clamps to zmax(460))',
      start: 380,
      excursion: [460, 420],
      expectZoomed: 'true',
    },
    {
      name: '356 -> 436 -> 396 (380->460->420 pane stage: clamps to zmax(436))',
      start: 356,
      excursion: [436, 396],
      expectZoomed: 'true',
    },
  ]

  for (const tc of resizeCases) {
    await t.test(tc.name, async () => {
      const { pane, stage } = await openGraph(fourThreadSwarm(), cleanups, { width: tc.start })

      const startFit = colonyLayout(FOUR_THREAD_IDS, tc.start, 1)
      assert.equal(radiusOf(pane), Number(startFit.R.toFixed(2)), 'precondition: starts at fit radius')

      await click(button(pane, 'Zoom in'))
      const zoomedLayout = colonyLayout(FOUR_THREAD_IDS, tc.start, 1.6)
      assert.deepEqual(
        {
          radius: radiusOf(pane),
          zoomed: req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'),
        },
        {
          radius: Number(zoomedLayout.R.toFixed(2)),
          zoomed: 'true',
        },
        'precondition: Zoom in once zooms Colony',
      )

      await click(req(pane, '[data-colony-cell="job:Checkout pipeline validation"]'))
      assert.deepEqual(
        {
          cardOpen: !absent(pane, '[data-colony-card="job:Checkout pipeline validation"]'),
          selectedAttr: req(pane, '[data-colony-cell="job:Checkout pipeline validation"]').getAttribute('data-selected'),
        },
        { cardOpen: true, selectedAttr: 'true' },
        'precondition: the first job cell is selected before switching to Mentions',
      )

      await click(req(pane, '[data-graph-view="mentions"]'))
      assert.deepEqual(
        { mentionsShown: !absent(pane, '[data-mentions-graph]'), colonyAbsent: absent(pane, '[data-colony-map]') },
        { mentionsShown: true, colonyAbsent: true },
      )

      // Compute expected sequential zoom clamping across every observed width in Mentions.
      let expectedZoom = zoomedLayout.zoom
      for (const nextWidth of tc.excursion) {
        await stage.resize(nextWidth)
        expectedZoom = colonyLayout(FOUR_THREAD_IDS, nextWidth, expectedZoom).zoom
      }
      const endWidth = tc.excursion.at(-1)
      const expectedLayout = colonyLayout(FOUR_THREAD_IDS, endWidth, expectedZoom)

      await click(req(pane, '[data-graph-view="colony"]'))
      assert.deepEqual(
        {
          radius: radiusOf(pane),
          zoomed: req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'),
          cardOpen: !absent(pane, '[data-colony-card="job:Checkout pipeline validation"]'),
          selectedAttr: req(pane, '[data-colony-cell="job:Checkout pipeline validation"]').getAttribute('data-selected'),
        },
        {
          radius: Number(expectedLayout.R.toFixed(2)),
          zoomed: tc.expectZoomed,
          cardOpen: true,
          selectedAttr: 'true',
        },
        `${tc.name}: returning to Colony uses clamped zoom and preserves the first job cell selection`,
      )
    })
  }
})

// -- C'. Live Plan/geometry changes while Mentions is open ------------------------------------

const handleCount = (root) => root.querySelectorAll('[data-colony-handle]').length

// The first stream keeps the four-thread Swarm's first title, so alpha-1 keeps its job cell in both shapes.
function planWithThreads(n, goal = `${n} streams`) {
  const tasks = fourThreadSwarm().plan.threads.flatMap((thread) => thread.tasks)
  const threads = Array.from({ length: n }, (_, i) => ({ title: i === 0 ? 'Checkout pipeline validation' : `Stream ${i + 1}`, tasks: [] }))
  tasks.forEach((task, index) => {
    threads[index % n].tasks.push({ ...task })
  })
  return { goal, threads }
}

/** A Plan change regroups the Members by job: each Member takes its new thread's title as its route. */
function regroup(env, plan, members = fourThreadSwarm().members) {
  env.backend.setPlan('sw1', plan)
  env.backend.setMembers('sw1', byThread({ members, plan }).members)
}

async function runColonyZoomScenario({
  swarm,
  startWidth,
  selectThread = null,
  checkOther = false,
  update,
  widths,
  viaMentions,
}) {
  const localCleanups = []
  try {
    const { env, pane, stage } = await openGraph(swarm(), localCleanups, { width: startWidth })
    if (checkOther) {
      assert.equal(absent(pane, '[data-colony-cell="job:Worker"]'), true, 'precondition: starts without a Worker cell')
    }

    await click(button(pane, 'Zoom in'))
    assert.equal(
      req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'),
      'true',
      'precondition: Zoom in once zooms Colony',
    )

    if (selectThread) {
      await click(req(pane, `[data-colony-cell="${selectThread}"]`))
      assert.deepEqual(
        {
          cardOpen: !absent(pane, `[data-colony-card="${selectThread}"]`),
          selectedAttr: req(pane, `[data-colony-cell="${selectThread}"]`).getAttribute('data-selected'),
        },
        { cardOpen: true, selectedAttr: 'true' },
        `precondition: ${selectThread} is selected before live update`,
      )
    }

    if (viaMentions) {
      await click(req(pane, '[data-graph-view="mentions"]'))
      assert.deepEqual(
        { mentionsShown: !absent(pane, '[data-mentions-graph]'), colonyAbsent: absent(pane, '[data-colony-map]') },
        { mentionsShown: true, colonyAbsent: true },
        'precondition: switched to Mentions before live update',
      )
    }

    update(env)
    await env.tick()
    await settle()

    for (const width of widths) {
      await stage.resize(width)
    }

    if (viaMentions) {
      await click(req(pane, '[data-graph-view="colony"]'))
      assert.deepEqual(
        { colonyShown: !absent(pane, '[data-colony-map]'), mentionsAbsent: absent(pane, '[data-mentions-graph]') },
        { colonyShown: true, mentionsAbsent: true },
        'precondition: returned to Colony after resize',
      )
    }

    const result = {
      radius: radiusOf(pane),
      zoomed: req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'),
      handles: handleCount(pane),
    }
    if (selectThread) {
      result.cardOpen = !absent(pane, `[data-colony-card="${selectThread}"]`)
      result.selectedAttr = req(pane, `[data-colony-cell="${selectThread}"]`).getAttribute('data-selected')
    }
    if (checkOther) {
      result.workerCellPresent = !absent(pane, '[data-colony-cell="job:Worker"]')
    }
    return result
  } finally {
    await cleanup()
    for (const undo of localCleanups.splice(0).reverse()) undo()
  }
}

test("C'. Live Plan/geometry changes while Mentions is open keep Colony zoom parity with main", async (t) => {
  await t.test('expand 4 -> 8 jobs in Mentions then widen 356 -> 576 keeps zoom and 8 worker handles', async () => {
    const scenario = {
      swarm: () => fourThreadSwarm(),
      startWidth: 356,
      update: (env) => regroup(env, planWithThreads(8)),
      widths: [576],
    }
    const control = await runColonyZoomScenario({ ...scenario, viaMentions: false })
    const viaMentions = await runColonyZoomScenario({ ...scenario, viaMentions: true })

    const expected = { radius: 108, zoomed: 'true', handles: 8 }
    assert.deepEqual(control, expected, 'stay-in-Colony control keeps zoom and 8 worker handles at 576 px')
    assert.deepEqual(viaMentions, expected, 'returning from Mentions keeps zoom and 8 worker handles at 576 px')
    assert.deepEqual(viaMentions, control, 'returning from Mentions matches stay-in-Colony control')
  })

  await t.test('shrink 8 -> 4 jobs in Mentions then resize 356 -> 576 -> 356 keeps the zoom factor and the first job cell selected', async () => {
    const scenario = {
      swarm: () => byThread({ members: fourThreadSwarm().members, plan: planWithThreads(8) }),
      startWidth: 356,
      selectThread: 'job:Checkout pipeline validation',
      update: (env) => regroup(env, fourThreadSwarm().plan),
      widths: [576, 356],
    }
    const control = await runColonyZoomScenario({ ...scenario, viaMentions: false })
    const viaMentions = await runColonyZoomScenario({ ...scenario, viaMentions: true })

    const expected = { radius: 105.76, zoomed: 'true', handles: 8, cardOpen: true, selectedAttr: 'true' }
    assert.deepEqual(control, expected, 'stay-in-Colony control keeps 1.6x zoom at 356 px with the first job cell selected')
    assert.deepEqual(viaMentions, expected, 'returning from Mentions keeps 1.6x zoom at 356 px with the first job cell selected')
    assert.deepEqual(viaMentions, control, 'returning from Mentions matches stay-in-Colony control')
  })

  await t.test('a Member with no task adding a Worker cell in Mentions (6 jobs) then widen 356 -> 576 keeps zoom', async () => {
    const scenario = {
      swarm: () => byThread({ members: fourThreadSwarm().members, plan: planWithThreads(6) }),
      startWidth: 356,
      checkOther: true,
      update: (env) => regroup(env, planWithThreads(6), [...fourThreadSwarm().members, member('echo-1', { status: 'working' })]),
      widths: [576],
    }
    const control = await runColonyZoomScenario({ ...scenario, viaMentions: false })
    const viaMentions = await runColonyZoomScenario({ ...scenario, viaMentions: true })

    const expected = { radius: 134.22, zoomed: 'true', handles: 9, workerCellPresent: true }
    assert.deepEqual(control, expected, 'stay-in-Colony control keeps zoom with a Worker cell at 576 px')
    assert.deepEqual(viaMentions, expected, 'returning from Mentions keeps zoom with a Worker cell at 576 px')
    assert.deepEqual(viaMentions, control, 'returning from Mentions matches stay-in-Colony control')
  })
})
