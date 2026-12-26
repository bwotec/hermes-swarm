// Full-history loader through the Mentions view of the Graph tab, scope isolation, polling cadence, and lifecycle.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  act,
  button,
  cleanup,
  click,
  fakeBackend,
  hasButton,
  member,
  openPane,
  setDocumentHidden,
  settle,
  setup,
  textOf,
  type,
  unmount,
} from './harness.mjs'

const cleanups = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  await cleanup()
})

const members = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1', { status: 'working' }),
  member('verifier', { role: 'verifier', status: 'review' }),
]

const plan = {
  goal: 'Ship Graph',
  threads: [
    { title: 'Implementation', tasks: [{ title: 'Build', owner: 'impl-1' }] },
    { title: 'Verification', tasks: [{ title: 'Check', owner: 'verifier' }] },
  ],
}

const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const periods = (env) => env.liveIntervals().map((t) => t.ms).filter((ms) => ms !== 250)
const walkers = (env) => env.liveIntervals().filter((t) => t.ms === 250).length

function requireEl(pane, selector) {
  const el = pane.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

function fiveHundredPosts() {
  return Array.from({ length: 500 }, (_, i) => {
    const seq = i + 1
    if (seq === 12) return { author: 'verifier', text: 'needle-twelve ancient finding' }
    if (seq === 500) return { author: 'impl-1', text: '@verifier ready for review' }
    return { author: seq % 2 === 1 ? 'coordinator' : 'impl-1', text: `step ${seq}` }
  })
}

function twoFiftyPosts(prefix, seqTenText) {
  return Array.from({ length: 250 }, (_, i) => {
    const seq = i + 1
    if (seq === 10) return { author: 'impl-1', text: seqTenText }
    return { author: seq % 2 === 1 ? 'coordinator' : 'impl-1', text: `${prefix} post ${seq}` }
  })
}

/** Intercept `/messages` requests on `env.backend`, holding their answers until `releaseAll()`. */
function holdMessages(env, filter = () => true) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.includes('/messages') && filter(requestPath)) {
      const answer = orig(requestPath, opts)
      return new Promise((resolve) => held.push(() => resolve(answer)))
    }
    return orig(requestPath, opts)
  }
  return {
    count: () => held.length,
    restore() {
      env.backend.handle = orig
    },
    async releaseAll() {
      for (const go of held.splice(0)) go()
      await settle()
    },
  }
}

function trackResizeObservers() {
  const origRO = globalThis.ResizeObserver
  const origWinRO = window.ResizeObserver
  const observers = []
  class TrackingResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      observers.push(this)
    }
    observe() {}
    unobserve() {}
    disconnect() {
      this.disconnected = true
    }
  }
  globalThis.ResizeObserver = TrackingResizeObserver
  window.ResizeObserver = TrackingResizeObserver
  cleanups.push(() => {
    if (origRO === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origRO
    if (origWinRO === undefined) delete window.ResizeObserver
    else window.ResizeObserver = origWinRO
  })
  return {
    liveCount: () => observers.filter((o) => !o.disconnected).length,
  }
}

async function openSwarm(swarms, title = /Ship/) {
  const env = await setup({ swarms })
  const pane = await openPane(env)
  await click(button(pane, title))
  await env.tick()
  return { env, pane }
}

/** The Graph on Mentions, the view that needs the full history. */
async function openMentions(pane) {
  await click(button(pane, 'Graph'))
  await click(requireEl(pane, '[data-graph-view="mentions"]'))
}

// -- Full-history loader through Graph tab ----------------------------------------------------

test('first visit to Mentions on a 500-post Board costs at most 3 /messages requests; later polls and revisits add 0', async () => {
  const { env, pane } = await openSwarm([{ id: 'sw1', title: 'Ship', members, plan, posts: fiveHundredPosts() }])
  assert.equal(messagesCalls(env).length, 0, 'Overview does not fetch older Board pages')

  env.clearCalls()
  await openMentions(pane)
  assert.equal(absent(pane, '[data-graph-tab]'), false)
  assert.match(textOf(requireEl(pane, '[data-graph-tab]')), /\b500 posts\b/)

  const extra = messagesCalls(env).length
  assert.ok(extra >= 1 && extra <= 3, `expected 1..3 /messages requests, got ${extra}: ${env.paths().join(', ')}`)

  env.clearCalls()
  await env.tick()
  await env.tick()
  assert.equal(messagesCalls(env).length, 0, 'later polls add no /messages requests')

  // Board tab reuses the shared loaded history with 0 extra requests.
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 500)
  assert.equal(shownSeqs(pane).at(-1), 301)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '200 stay older')
  assert.equal(messagesCalls(env).length, 0)

  await openMentions(pane)
  assert.equal(messagesCalls(env).length, 0, 'revisiting Mentions adds no /messages requests')
})

test('Graph-loaded history survives both a delta answer and a full backend answer with 0 extra /messages requests', async () => {
  const { env, pane } = await openSwarm([{ id: 'sw1', title: 'Ship', members, plan, posts: fiveHundredPosts() }])
  await openMentions(pane)
  await click(requireEl(pane, '[data-graph-view="colony"]'))
  assert.equal(absent(pane, '[data-graph-tab]'), false)

  env.clearCalls()
  env.backend.addPost('sw1', { author: 'verifier', text: '@impl-1 delta post 501' })
  await env.tick()
  assert.match(textOf(requireEl(pane, '[data-graph-tab]')), /\b501 posts\b/)
  assert.equal(requireEl(pane, '[data-beam="verifier->impl-1"]').getAttribute('data-beam-seq'), '501')
  assert.equal(messagesCalls(env).length, 0)

  // Force the backend to answer mode: 'full' with only the newest 200 posts [302..501].
  const orig = env.backend.handle
  let fullServed = false
  env.backend.handle = (requestPath, opts) => {
    if (!fullServed && requestPath.startsWith('/swarms/sw1?')) {
      fullServed = true
      return env.backend.detail(env.backend.swarm('sw1'), new URLSearchParams({ tail: '200' }))
    }
    return orig(requestPath, opts)
  }
  await env.tick()
  assert.equal(fullServed, true)
  assert.equal(messagesCalls(env).length, 0)

  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 501)
  assert.equal(shownSeqs(pane).at(-1), 302)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '201 stay older')
  await type(requireEl(pane, '[data-board-search]'), 'needle-twelve')
  assert.deepEqual(shownSeqs(pane), [12])
  assert.equal(messagesCalls(env).length, 0)
})

// -- Scope isolation (profile, connection, Swarm switches) ------------------------------------

test('profile switch drops Graph-loaded history and never merges a held in-flight /messages answer from the old profile', async () => {
  const { env, pane } = await openSwarm(
    [{ id: 'sw1', title: 'Default Swarm', members, plan, posts: twoFiftyPosts('default', 'DEFAULT-GRAPH-SECRET') }],
    /Default Swarm/,
  )
  await openMentions(pane)
  assert.ok(messagesCalls(env).length >= 1)

  const workBackend = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Work Swarm', members, plan, posts: twoFiftyPosts('work', 'WORK-GRAPH-LATE-SECRET') }],
  })
  env.backend.handle = workBackend.handle
  await act(async () => env.fake.profile.set('work'))
  await env.tick()
  await click(button(pane, /Work Swarm/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200, 'default history dropped on profile switch')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /DEFAULT-GRAPH-SECRET/)

  // Hold work's in-flight /messages load started by opening Mentions, then switch to personal.
  const held = holdMessages(env)
  await openMentions(pane)
  assert.equal(held.count(), 1)

  const personalBackend = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Personal Swarm', members, plan, posts: twoFiftyPosts('personal', 'PERSONAL-ARCHIVE') }],
  })
  env.backend.handle = personalBackend.handle
  await act(async () => env.fake.profile.set('personal'))
  await env.tick()
  await click(button(pane, /Personal Swarm/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  await held.releaseAll()
  assert.equal(shownSeqs(pane).length, 200, 'late /messages answer from work was never merged')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /WORK-GRAPH-LATE-SECRET/)
})

test('connection switch drops Graph-loaded history and never merges a held in-flight /messages answer from the old connection', async () => {
  const { env, pane } = await openSwarm(
    [{ id: 'sw1', title: 'Local Swarm', members, plan, posts: twoFiftyPosts('local', 'LOCAL-GRAPH-SECRET') }],
    /Local Swarm/,
  )
  await openMentions(pane)
  assert.ok(messagesCalls(env).length >= 1)

  const remote1 = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Remote 1', members, plan, posts: twoFiftyPosts('r1', 'REMOTE1-GRAPH-LATE-SECRET') }],
  })
  env.backend.handle = remote1.handle
  await act(async () => env.fake.connectionId.set('remote-1'))
  await env.tick()
  await click(button(pane, /Remote 1/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200, 'local history dropped on connection switch')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /LOCAL-GRAPH-SECRET/)

  const held = holdMessages(env)
  await openMentions(pane)
  assert.equal(held.count(), 1)

  const remote2 = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Remote 2', members, plan, posts: twoFiftyPosts('r2', 'REMOTE2-ARCHIVE') }],
  })
  env.backend.handle = remote2.handle
  await act(async () => env.fake.connectionId.set('remote-2'))
  await env.tick()
  await click(button(pane, /Remote 2/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  await held.releaseAll()
  assert.equal(shownSeqs(pane).length, 200, 'late /messages answer from remote-1 was never merged')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /REMOTE1-GRAPH-LATE-SECRET/)
})

test('Swarm switch drops Graph-loaded history and never merges a held in-flight /messages answer from the previous Swarm', async () => {
  const { env, pane } = await openSwarm(
    [
      { id: 'sw-a', title: 'Alpha', members, plan, posts: twoFiftyPosts('alpha', 'ALPHA-GRAPH-LATE-SECRET') },
      { id: 'sw-b', title: 'Beta', members, plan, posts: twoFiftyPosts('beta', 'BETA-ARCHIVE') },
    ],
    /Alpha/,
  )
  await openMentions(pane)
  assert.ok(messagesCalls(env).length >= 1)

  // Leaving and re-selecting Alpha drops previously loaded history.
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  // Hold Alpha's Graph history request, switch to Beta, release Alpha's answer late.
  const heldA = holdMessages(env, (p) => p.includes('/swarms/sw-a/messages'))
  await openMentions(pane)
  assert.equal(heldA.count(), 1)

  await click(button(pane, 'Swarms'))
  await click(button(pane, /Beta/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  await heldA.releaseAll()
  assert.equal(shownSeqs(pane).length, 200, 'late Alpha /messages answer was not merged into Beta')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /ALPHA-GRAPH-LATE-SECRET/)
})

// -- Polling cadence, active-tab rendering, and timer/observer lifecycle ----------------------

test('Graph renders only while its tab is in front and leaves other tabs polling cadence unchanged', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, plan, posts: twoFiftyPosts('p', 'x') }] })
  await env.tick()
  assert.deepEqual(periods(env), [10000], 'pane closed')

  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()

  for (const tab of ['Overview', 'Board', 'Members', 'Raw']) {
    await click(button(pane, tab))
    assert.deepEqual(periods(env), [1500], `${tab} keeps 1.5s visible cadence`)
    assert.equal(absent(pane, '[data-graph-tab]'), true, `Graph not rendered on ${tab}`)
    assert.equal(absent(pane, '[data-colony-map]'), true, `Colony map not rendered on ${tab}`)
  }
  assert.equal(messagesCalls(env).length, 0, 'visiting other tabs did not trigger Graph history load')

  await click(button(pane, 'Graph'))
  assert.deepEqual(periods(env), [1500], 'Graph keeps 1.5s visible cadence')
  assert.equal(absent(pane, '[data-graph-tab]'), false)
  assert.equal(absent(pane, '[data-colony-map]'), false)

  await setDocumentHidden(true)
  assert.deepEqual(periods(env), [10000], 'hidden window slows to 10s while on Graph')
  await setDocumentHidden(false)
  assert.deepEqual(periods(env), [1500], 'visible window returns to 1.5s')

  await click(button(pane, 'Overview'))
  assert.equal(absent(pane, '[data-graph-tab]'), true, 'Graph unmounted on tab leave')
  assert.deepEqual(periods(env), [1500])

  await click(button(pane, 'Graph'))
  env.backend.setState('sw1', 'closed')
  await env.tick()
  assert.deepEqual(periods(env), [10000], 'closed Swarm pauses to 10s even while on Graph')
})

test('live timers and observers created by Graph stop on tab leave and unload', async () => {
  const ro = trackResizeObservers()
  const { env, pane } = await openSwarm([{ id: 'sw1', title: 'Ship', members, plan }])

  await click(button(pane, 'Raw'))
  assert.equal(ro.liveCount(), 0, 'no live ResizeObserver on Raw')
  assert.equal(walkers(env), 0, 'no walking ant timer on Raw')

  await click(button(pane, 'Graph'))
  assert.equal(absent(pane, '[data-graph-tab]'), false)
  assert.equal(walkers(env), 1, 'walking ant ticker runs through ctx while Graph is active')
  assert.deepEqual(periods(env), [1500])

  // Leaving Graph stops its walking ant ticker and disconnects any ResizeObserver it created.
  await click(button(pane, 'Raw'))
  assert.equal(ro.liveCount(), 0, 'Graph ResizeObservers disconnected on tab leave')
  assert.equal(walkers(env), 0, 'walking ant ticker stopped on tab leave')
  assert.deepEqual(periods(env), [1500])

  // Back on Graph -> document hidden stops walker; unload + unmount clears every timer, listener and observer.
  await click(button(pane, 'Graph'))
  assert.equal(walkers(env), 1)
  await setDocumentHidden(true)
  assert.equal(walkers(env), 0, 'walker stops while document hidden')
  await setDocumentHidden(false)
  assert.equal(walkers(env), 1)

  await act(async () => env.unload())
  assert.equal(env.liveIntervals().length, 0)
  assert.equal(env.liveTimeouts().length, 0)
  assert.equal(env.liveListeners().length, 0)

  await unmount(pane)
  assert.equal(ro.liveCount(), 0, 'no live ResizeObserver remains after unmount')
})
