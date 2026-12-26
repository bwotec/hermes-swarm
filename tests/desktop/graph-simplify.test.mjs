// Graph tab timer, zoom, selection, and pan behaviour:
// 1. Replay background timer stops on a Swarm switch (fails on base daa3e2e due to latent leak).
// 3. Colony zoom and selection survive Colony -> Mentions -> Colony and reset on a Swarm switch.
// 4. Dragging an ant pans the zoomed stage via DOM styles with zero Graph/sibling re-renders (fails on base daa3e2e with 2 commits).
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
  settle,
  setup,
  textOf,
} from './harness.mjs'
import { approx, fourThreadSwarm, mockGraphWidth, req } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const GraphTab = plugin.TABS.find((entry) => entry.id === 'graph').view
const T = 1_800_000_000

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const ctrl = (root, name) => req(root, `[data-replay-control="${name}"]`)
const pos = (root) => req(root, '[data-graph-summary]').getAttribute('data-replay-position')
const accName = (el) => (el.getAttribute('aria-label') || textOf(el)).trim()
const radiusOf = (root) => Number(req(root, '[data-colony-map]').getAttribute('data-colony-radius'))

function boardRootOf(env) {
  const el = env.contribution('statusBar.right').render()
  return { Provider: el.type, app: el.props.value }
}

/** Build an authentic `detail` snapshot through the plugin's own `fullDetail` parser. */
function detailOf(env, swarmId) {
  const swarm = env.backend.swarm(swarmId)
  const raw = env.backend.detail(swarm, new URLSearchParams())
  return plugin.fullDetail(swarmId, raw)
}

/** Mount `GraphTab` directly under the registration's BoardContext so `detail` can switch in place. */
async function mountGraphTab(env, initialDetail, { onRender = null } = {}) {
  const { Provider, app } = boardRootOf(env)
  let setCurrentDetail = null
  function GraphHost() {
    const [current, setCurrent] = React.useState(initialDetail)
    setCurrentDetail = setCurrent
    React.useEffect(() => app.mountPane(), [])
    const view = React.createElement(GraphTab, { detail: current })
    return React.createElement(
      Provider,
      { value: app },
      onRender ? React.createElement(React.Profiler, { id: 'graph-tab', onRender }, view) : view,
    )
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

/** True when the current property read comes from desktop/plugin.js (ignores React 19 dev prop diffing). */
const fromPlugin = () => (new Error().stack ?? '').includes('desktop/plugin.js')

/** Instrument Colony-only inputs (`plan.threads`, `overview.members[].waiting_on`, `window.innerHeight`). */
function makeColonyProbes() {
  const counts = { planThreads: 0, waitingOn: 0, innerHeight: 0 }
  const prevInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight')
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    get() {
      if (fromPlugin()) counts.innerHeight += 1
      return prevInnerH?.get ? prevInnerH.get.call(window) : 768
    },
  })
  cleanups.push(() => {
    if (prevInnerH) Object.defineProperty(window, 'innerHeight', prevInnerH)
    else delete window.innerHeight
  })
  return {
    counts,
    reset() {
      counts.planThreads = 0
      counts.waitingOn = 0
      counts.innerHeight = 0
    },
    snapshot() {
      return { ...counts }
    },
    wrapDetail(detail) {
      const rawThreads = detail.plan?.threads
      const plan = { ...(detail.plan ?? {}) }
      Object.defineProperty(plan, 'threads', {
        enumerable: true,
        configurable: true,
        get() {
          if (fromPlugin()) counts.planThreads += 1
          return rawThreads
        },
      })
      const overviewMembers = (detail.overview?.members ?? []).map((row) => {
        const rawWaiting = row.waiting_on
        const copy = { ...row }
        Object.defineProperty(copy, 'waiting_on', {
          enumerable: true,
          configurable: true,
          get() {
            if (fromPlugin()) counts.waitingOn += 1
            return rawWaiting
          },
        })
        return copy
      })
      return {
        ...detail,
        plan,
        overview: { ...(detail.overview ?? {}), members: overviewMembers },
      }
    },
  }
}

function replayFixturePosts(prefix) {
  return [
    { author: 'coordinator', text: `@impl-1 ${prefix} step 1` },
    { author: 'impl-1', text: `@verifier ${prefix} step 2` },
    { author: 'verifier', text: `@impl-1 ${prefix} step 3` },
    { author: 'impl-1', text: `@coordinator [done] ${prefix} step 4` },
  ]
}

// -- 1. Replay timer stops on a Swarm switch --------------------------------------------------

test('1. Replay background timer stops immediately on a Swarm switch and does not tick in the background', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1'),
    member('verifier', { role: 'verifier', status: 'review' }),
  ]
  const env = await setup({
    swarms: [
      { id: 'sw-a', title: 'Alpha', members, posts: replayFixturePosts('alpha') },
      { id: 'sw-b', title: 'Beta', members, posts: replayFixturePosts('beta') },
    ],
  })
  cleanups.push(() => env.unload())
  for (const id of ['sw-a', 'sw-b']) {
    const sw = env.backend.swarm(id)
    sw.created_at = T
    sw.posts.forEach((p, i) => {
      p.created_at = T + i * 60
    })
  }

  const detailA = detailOf(env, 'sw-a')
  const detailB = detailOf(env, 'sw-b')
  const host = await mountGraphTab(env, detailA)
  const root = host.container

  assert.deepEqual(
    { livePressed: ctrl(root, 'live').getAttribute('aria-pressed'), liveTimeouts: env.liveTimeouts().length },
    { livePressed: 'true', liveTimeouts: 0 },
    'precondition: Graph starts live with zero pending timeouts',
  )

  await click(ctrl(root, 'play'))
  assert.deepEqual(
    {
      position: pos(root),
      playLabel: accName(ctrl(root, 'play')),
      liveTimeouts: env.liveTimeouts().length,
      timeoutMs: env.liveTimeouts()[0]?.ms ?? null,
    },
    { position: '0', playLabel: 'Pause', liveTimeouts: 1, timeoutMs: 300 },
    'Play arms the 300 ms hold timeout',
  )

  await env.advance(300)
  assert.deepEqual(
    {
      position: pos(root),
      liveTimeouts: env.liveTimeouts().length,
      timeoutMs: env.liveTimeouts()[0]?.ms ?? null,
    },
    { position: '1', liveTimeouts: 1, timeoutMs: 1400 },
    'Replay advances to step 1 and arms the 1400 ms step timeout',
  )

  // Switch Swarm in place (the exact boundary guarded by <GraphSwarm key={detail.id}>).
  await host.setDetail(detailB)
  assert.deepEqual(
    {
      livePressed: ctrl(root, 'live').getAttribute('aria-pressed'),
      position: pos(root),
      playLabel: accName(ctrl(root, 'play')),
      liveTimeouts: env.liveTimeouts().length,
      timeoutMs: env.liveTimeouts().map((t) => t.ms),
    },
    { livePressed: 'true', position: null, playLabel: 'Play', liveTimeouts: 0, timeoutMs: [] },
    'switching Swarm must cancel the Replay background timeout immediately',
  )

  // Advancing past the old 1400 ms deadline must neither fire nor re-arm any timer.
  await env.advance(1400)
  assert.deepEqual(
    {
      livePressed: ctrl(root, 'live').getAttribute('aria-pressed'),
      position: pos(root),
      liveTimeouts: env.liveTimeouts().length,
    },
    { livePressed: 'true', position: null, liveTimeouts: 0 },
    'no background Replay timer ticks or re-arms while viewing Beta',
  )

  // Returning to Alpha starts cleanly live rather than reviving old historical playback.
  await host.setDetail(detailA)
  assert.deepEqual(
    {
      livePressed: ctrl(root, 'live').getAttribute('aria-pressed'),
      position: pos(root),
      playLabel: accName(ctrl(root, 'play')),
      liveTimeouts: env.liveTimeouts().length,
    },
    { livePressed: 'true', position: null, playLabel: 'Play', liveTimeouts: 0 },
    'returning to Alpha starts live with no residual playback state or timer',
  )
})

// -- 3. Colony zoom and selection survive Colony -> Mentions -> Colony and reset on Swarm switch --

test('3. Colony zoom and selection survive Colony -> Mentions -> Colony and reset on a Swarm switch', async (t) => {
  await t.test('full Pane flow: preserves zoom and selected cell across view toggles and resets on Swarm switch', async () => {
    const stage = mockGraphWidth(336, cleanups)
    const fxA = fourThreadSwarm()
    const fxB = fourThreadSwarm()
    const env = await setup({
      swarms: [
        { id: 'sw-a', title: 'Alpha', ...fxA },
        { id: 'sw-b', title: 'Beta', ...fxB },
      ],
    })
    cleanups.push(() => env.unload())

    const pane = await openPane(env)
    await click(button(pane, /Alpha/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await stage.resize(336)

    const fitR = radiusOf(pane)
    await click(button(pane, 'Zoom in'))
    const zoomedR = radiusOf(pane)
    approx(zoomedR, fitR * 1.6, 0.25, 'Zoom in enlarges Colony radius')
    assert.equal(req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'), 'true')

    await click(req(pane, '[data-colony-cell="job:Checkout pipeline validation"]'))
    assert.deepEqual(
      {
        cardOpen: !absent(pane, '[data-colony-card="job:Checkout pipeline validation"]'),
        selectedAttr: req(pane, '[data-colony-cell="job:Checkout pipeline validation"]').getAttribute('data-selected'),
      },
      { cardOpen: true, selectedAttr: 'true' },
      'precondition: the first job cell is selected on Colony',
    )

    // Colony -> Mentions -> Colony keeps zoom and selection intact.
    await click(req(pane, '[data-graph-view="mentions"]'))
    assert.deepEqual(
      { mentionsShown: !absent(pane, '[data-mentions-graph]'), colonyAbsent: absent(pane, '[data-colony-map]') },
      { mentionsShown: true, colonyAbsent: true },
    )
    await click(req(pane, '[data-graph-view="colony"]'))
    assert.deepEqual(
      {
        zoomed: req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'),
        radius: radiusOf(pane),
        cardOpen: !absent(pane, '[data-colony-card="job:Checkout pipeline validation"]'),
        selectedAttr: req(pane, '[data-colony-cell="job:Checkout pipeline validation"]').getAttribute('data-selected'),
      },
      { zoomed: 'true', radius: zoomedR, cardOpen: true, selectedAttr: 'true' },
      'Colony zoom and selection survive Colony -> Mentions -> Colony',
    )

    // Switching Swarm resets zoom and selection.
    await click(button(pane, 'Swarms'))
    await click(button(pane, /Beta/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await stage.resize(336)
    assert.deepEqual(
      {
        zoomed: req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'),
        radius: radiusOf(pane),
        cardAbsent: absent(pane, '[data-colony-card]'),
        selectedAttr: req(pane, '[data-colony-cell="job:Checkout pipeline validation"]').getAttribute('data-selected'),
      },
      { zoomed: 'false', radius: fitR, cardAbsent: true, selectedAttr: null },
      'Swarm switch in Pane resets Colony zoom and selection',
    )
  })

  await t.test('in-place GraphTab detail switch: preserves across view toggle and resets on detail.id change', async () => {
    const stage = mockGraphWidth(336, cleanups)
    const fxA = fourThreadSwarm()
    const fxB = fourThreadSwarm()
    const env = await setup({
      swarms: [
        { id: 'sw-a', title: 'Alpha', ...fxA },
        { id: 'sw-b', title: 'Beta', ...fxB },
      ],
    })
    cleanups.push(() => env.unload())

    const detailA = detailOf(env, 'sw-a')
    const detailB = detailOf(env, 'sw-b')
    const host = await mountGraphTab(env, detailA)
    const root = host.container
    await stage.resize(336)

    const fitR = radiusOf(root)
    await click(button(root, 'Zoom in'))
    const zoomedR = radiusOf(root)
    await click(req(root, '[data-colony-cell="job:Payment webhook hardening"]'))
    assert.equal(absent(root, '[data-colony-card="job:Payment webhook hardening"]'), false)

    await click(req(root, '[data-graph-view="mentions"]'))
    await click(req(root, '[data-graph-view="colony"]'))
    assert.deepEqual(
      {
        zoomed: req(root, '[data-colony-scroll]').getAttribute('data-zoomed'),
        radius: radiusOf(root),
        cardOpen: !absent(root, '[data-colony-card="job:Payment webhook hardening"]'),
      },
      { zoomed: 'true', radius: zoomedR, cardOpen: true },
      'in-place GraphTab keeps Colony zoom and selection across view switches',
    )

    await host.setDetail(detailB)
    assert.deepEqual(
      {
        zoomed: req(root, '[data-colony-scroll]').getAttribute('data-zoomed'),
        radius: radiusOf(root),
        cardAbsent: absent(root, '[data-colony-card]'),
      },
      { zoomed: 'false', radius: fitR, cardAbsent: true },
      'switching detail.id resets Colony zoom and selection',
    )

    await host.setDetail(detailA)
    assert.deepEqual(
      {
        zoomed: req(root, '[data-colony-scroll]').getAttribute('data-zoomed'),
        radius: radiusOf(root),
        cardAbsent: absent(root, '[data-colony-card]'),
      },
      { zoomed: 'false', radius: fitR, cardAbsent: true },
      'returning to Alpha stays reset',
    )
  })
})

// -- 4. Dragging an ant pans cleanly with zero Graph/sibling re-renders -----------------------

test('4. dragging an ant pans the zoomed stage via DOM styles without re-rendering Graph or Colony siblings', async (t) => {
  await t.test('full drag on an ant updates scroll/cursor/userSelect, suppresses click, and triggers zero React commits', async () => {
    const stage = mockGraphWidth(336, cleanups)
    const fx = fourThreadSwarm()
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', ...fx }] })
    cleanups.push(() => env.unload())

    const probes = makeColonyProbes()
    let commits = 0
    const host = await mountGraphTab(env, probes.wrapDetail(detailOf(env, 'sw1')), {
      onRender() {
        commits += 1
      },
    })
    const root = host.container
    await stage.resize(336)

    // Zoom in and open a ColonyCard sibling so every Colony sibling is mounted during drag.
    await click(button(root, 'Zoom in'))
    await click(req(root, '[data-colony-cell="job:Checkout pipeline validation"]'))
    assert.equal(absent(root, '[data-colony-card="job:Checkout pipeline validation"]'), false, 'ColonyCard sibling is mounted')

    const scroll = req(root, '[data-colony-scroll]')
    const ant = req(root, '[data-colony-ant="alpha-1"]')
    const maxL = Math.max(0, scroll.scrollWidth - scroll.clientWidth)
    const maxT = Math.max(0, scroll.scrollHeight - scroll.clientHeight)
    assert.deepEqual(
      { zoomed: scroll.getAttribute('data-zoomed'), cursor: scroll.style.cursor, canPanX: maxL >= 50, canPanY: maxT >= 50 },
      { zoomed: 'true', cursor: 'grab', canPanX: true, canPanY: true },
      `precondition: zoomed scroll box overflows (maxL=${maxL}, maxT=${maxT})`,
    )

    scroll.scrollLeft = 10
    scroll.scrollTop = 10
    commits = 0
    probes.reset()

    // Separate act() turns match real browser event dispatch where React flushes between pointer events.
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointerdown', { bubbles: true, clientX: 120, clientY: 120, pointerId: 41, button: 0, buttons: 1 }),
      )
    })
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointermove', { bubbles: true, clientX: 118, clientY: 119, pointerId: 41, button: 0, buttons: 1 }),
      )
    })
    assert.deepEqual(
      { left: scroll.scrollLeft, top: scroll.scrollTop, cursor: scroll.style.cursor },
      { left: 10, top: 10, cursor: 'grab' },
      'sub-5px move does not start drag',
    )

    // Cross the 5 px threshold: stage scrolls and enters grabbing/userSelect=none.
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointermove', { bubbles: true, clientX: 90, clientY: 95, pointerId: 41, button: 0, buttons: 1 }),
      )
    })
    const duringFirstMove = {
      left: scroll.scrollLeft,
      top: scroll.scrollTop,
      cursor: scroll.style.cursor,
      userSelect: scroll.style.userSelect,
    }
    assert.deepEqual(
      duringFirstMove,
      { left: 40, top: 35, cursor: 'grabbing', userSelect: 'none' },
      'crossing 5 px threshold pans stage and applies grabbing cursor + userSelect none',
    )

    // Continue dragging further.
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointermove', { bubbles: true, clientX: 75, clientY: 80, pointerId: 41, button: 0, buttons: 1 }),
      )
    })
    assert.deepEqual(
      { left: scroll.scrollLeft, top: scroll.scrollTop, cursor: scroll.style.cursor },
      { left: 55, top: 50, cursor: 'grabbing' },
      'continued drag pans smoothly',
    )

    // Release pointer: cursor and userSelect restore cleanly.
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointerup', { bubbles: true, clientX: 75, clientY: 80, pointerId: 41, button: 0, buttons: 0 }),
      )
    })
    assert.deepEqual(
      {
        left: scroll.scrollLeft,
        top: scroll.scrollTop,
        cursor: scroll.style.cursor,
        userSelect: scroll.style.userSelect,
      },
      { left: 55, top: 50, cursor: 'grab', userSelect: '' },
      'pointerup keeps scrolled offset and restores grab cursor + userSelect',
    )

    // Trailing mouse click (detail: 1) after drag must be suppressed (must not navigate to Members).
    await act(async () => {
      ant.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    await settle()
    assert.deepEqual(
      {
        focusMember: host.app.store.get().focusMember,
        cardStillOpen: !absent(root, '[data-colony-card="job:Checkout pipeline validation"]'),
      },
      { focusMember: null, cardStillOpen: true },
      'trailing click after ant drag is suppressed and ColonyCard stays open',
    )

    const duringDrag = { commits, ...probes.snapshot() }
    assert.deepEqual(
      duringDrag,
      { commits: 0, planThreads: 0, waitingOn: 0, innerHeight: 0 },
      `dragging an ant must cause zero React commits and zero Colony layout recomputations (observed: ${JSON.stringify(duringDrag)})`,
    )
  })

  await t.test('pointercancel ends drag with zero commits, and a plain ant click still opens Members', async () => {
    const stage = mockGraphWidth(336, cleanups)
    const fx = fourThreadSwarm()
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', ...fx }] })
    cleanups.push(() => env.unload())

    let commits = 0
    const host = await mountGraphTab(env, detailOf(env, 'sw1'), {
      onRender() {
        commits += 1
      },
    })
    const root = host.container
    await stage.resize(336)
    await click(button(root, 'Zoom in'))

    const scroll = req(root, '[data-colony-scroll]')
    const ant = req(root, '[data-colony-ant="alpha-1"]')
    scroll.scrollLeft = 20
    scroll.scrollTop = 20
    commits = 0

    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId: 42, button: 0, buttons: 1 }),
      )
    })
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointermove', { bubbles: true, clientX: 80, clientY: 85, pointerId: 42, button: 0, buttons: 1 }),
      )
    })
    assert.deepEqual(
      { left: scroll.scrollLeft, top: scroll.scrollTop, cursor: scroll.style.cursor, userSelect: scroll.style.userSelect },
      { left: 40, top: 35, cursor: 'grabbing', userSelect: 'none' },
    )
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointercancel', { bubbles: true, clientX: 80, clientY: 85, pointerId: 42, button: 0, buttons: 0 }),
      )
    })
    assert.deepEqual(
      { cursor: scroll.style.cursor, userSelect: scroll.style.userSelect, commits },
      { cursor: 'grab', userSelect: '', commits: 0 },
      `pointercancel restores DOM styles with zero React commits (observed commits=${commits})`,
    )

    // Subsequent plain click on the ant (no drag) opens the Member on the Members tab.
    await act(async () => {
      ant.dispatchEvent(
        new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId: 43, button: 0, buttons: 1 }),
      )
      ant.dispatchEvent(
        new window.PointerEvent('pointerup', { bubbles: true, clientX: 100, clientY: 100, pointerId: 43, button: 0, buttons: 0 }),
      )
      ant.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    await settle()
    assert.deepEqual(
      { tab: host.app.store.get().tab, focusMember: host.app.store.get().focusMember },
      { tab: 'members', focusMember: 'alpha-1' },
      'plain non-drag click on ant still opens Members tab for that Member',
    )
  })
})
