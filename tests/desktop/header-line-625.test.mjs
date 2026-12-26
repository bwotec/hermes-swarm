// The header of an open Swarm: which Swarm it is, one first line in a narrow pane, and a Live dot that is
// calm and flashes once when a poll brings a post.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, fakeBackend, member, openPane, settle, setup, textOf } from './harness.mjs'
import { modelsHealth, openRouteList } from './members-route.mjs'

const undo = []
afterEach(async () => {
  for (const fn of undo.splice(0).reverse()) fn()
  await cleanup()
})

const TITLE = 'Ship the checkout'
const LANGUAGES = ['en', 'pt-BR']
const swarm = (extra = {}) => ({
  id: 'sw_a1',
  title: TITLE,
  members: [member('coordinator', { role: 'coordinator' }), member('code-1')],
  posts: [{}, {}],
  ...extra,
})
const req = (root, selector) => {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing ${selector}`)
  return el
}
const live = (pane) => req(pane, '[data-live-state]')
const liveKind = (pane) => live(pane).getAttribute('data-live-state')
const openRow = (pane, id) => click(req(pane, `[data-swarm-row="${id}"]`))
const toList = (pane) => click(button(req(pane, '[data-swarm-header]'), 'Swarms'))

async function openSwarm(options = {}) {
  const env = await setup({ swarms: [swarm(options.swarm)], ...options })
  undo.push(() => env.unload())
  const pane = await openPane(env)
  await openRow(pane, 'sw_a1')
  await env.tick()
  return { env, pane }
}

/** Every `animate()` call while the test runs. */
function watchAnimations() {
  const proto = window.HTMLElement.prototype
  const before = Object.getOwnPropertyDescriptor(proto, 'animate')
  const calls = []
  proto.animate = function animate(frames, options) {
    const call = { inHeader: this.closest('[data-live-state]') !== null, dot: this.hasAttribute('data-live-dot'), iterations: options.iterations ?? 1, cancelled: false }
    calls.push(call)
    return { cancel: () => (call.cancelled = true) }
  }
  undo.push(() => (before ? Object.defineProperty(proto, 'animate', before) : delete proto.animate))
  return () => calls.filter((call) => call.inHeader)
}

/** Every read of a Swarm fails until the returned function runs. */
function breakBackend(env, status = 503) {
  const { handle } = env.backend
  env.backend.handle = () => {
    throw Object.assign(new Error(String(status)), { status })
  }
  return () => {
    env.backend.handle = handle
  }
}
async function failingPolls(env, count) {
  for (let i = 0; i < count; i += 1) {
    await env.advance(1500)
    await env.tick()
  }
}

// -- which Swarm it is --------------------------------------------------------------------------

test('the title is a heading at level 2 whose hover has the id, and its words stay the title', async () => {
  const { pane } = await openSwarm()
  const title = req(pane, '[data-swarm-title]')
  assert.equal(textOf(title), TITLE)
  assert.deepEqual([title.getAttribute('role'), title.getAttribute('aria-level')], ['heading', '2'])
  // A heading is named by its words, so its `title` is the description a screen reader gets.
  assert.equal(title.getAttribute('title'), `${TITLE} · sw_a1`)
  assert.equal(title.hasAttribute('aria-label'), false)
  await toList(pane)
  const list = req(pane, '[data-list-heading]')
  assert.deepEqual([textOf(list), list.getAttribute('role'), list.getAttribute('aria-level')], ['Swarms', 'heading', '2'])
})

test('a Swarm without a title shows its id once in the hover', async () => {
  const { pane } = await openSwarm({ swarm: { title: '' } })
  assert.equal(req(pane, '[data-swarm-title]').getAttribute('title'), 'sw_a1')
})

test('the crumb has a back chevron that is not part of its name', async () => {
  const { pane } = await openSwarm()
  const crumb = button(req(pane, '[data-swarm-header]'), 'Swarms')
  assert.equal(crumb.textContent, 'Swarms')
  assert.equal(crumb.hasAttribute('aria-label'), false)
  assert.equal(crumb.querySelector('svg')?.getAttribute('aria-hidden'), 'true')
  assert.equal(crumb.style.cursor, 'pointer')
})

// -- the first line -----------------------------------------------------------------------------

for (const language of LANGUAGES) {
  test(`${language}: the title and the live state share a line that never wraps, and only the width moves the models chip off it`, async () => {
    const { env, pane, selectSwarm } = await openRouteList({
      language,
      swarms: [swarm()],
      health: modelsHealth('auto', { member_models_effective: 'subagents' }),
    })
    undo.push(() => env.unload())
    await selectSwarm(/Ship/)
    const line = req(pane, '[data-header-line]')
    const read = () => ({
      title: line.contains(req(pane, '[data-swarm-title]')),
      live: line.contains(live(pane)),
      chip: line.contains(req(pane, '[data-models-chip]')),
      display: line.style.display,
      wrap: line.style.flexWrap,
      // A fixed basis, and a container whose size ignores its words: Live and Reconnecting weigh the same.
      basis: line.style.flexBasis,
      container: line.style.containerType,
      min: line.style.minWidth,
      titleShrinks: req(pane, '[data-swarm-title]').style.minWidth === '0px' || req(pane, '[data-swarm-title]').style.minWidth === '0',
      liveShrinks: live(pane).style.flexShrink,
    })
    const calm = read()
    assert.deepEqual({ ...calm, basis: /^\d+(\.\d+)?rem$/.test(calm.basis), min: parseFloat(calm.min) }, {
      title: true, live: true, chip: false, display: 'flex', wrap: 'nowrap', basis: true, container: 'inline-size', min: 0, titleShrinks: true, liveShrinks: '0',
    })
    const restore = breakBackend(env)
    await failingPolls(env, 3)
    assert.equal(liveKind(pane), 'reconnecting')
    assert.deepEqual(read(), calm, 'nothing that places the parts changes with the connection')
    restore()
  })
}

test('while Reconnecting the word always shows, and the time leaves as a whole by the width of the line', async () => {
  const { env, pane } = await openSwarm()
  const restore = breakBackend(env)
  await failingPolls(env, 3)
  assert.match(textOf(live(pane)), /^Reconnecting · last update \S/)
  const time = req(pane, '[data-live-since]')
  assert.match(textOf(time), /^· last update \S/)
  assert.match(time.style.maxWidth, /^clamp\(0(px|rem), calc\(.*100cqi.*\* 1000\), \d+rem\)$/)
  assert.deepEqual([time.style.overflow, time.style.whiteSpace], ['hidden', 'pre'])
  restore()
  await env.tick()
  assert.equal(absent(pane, '[data-live-since]'), true)
  await toList(pane)
  breakBackend(env)
  await failingPolls(env, 3)
  // The list has no notice at the bottom, so there the time stays.
  assert.equal(req(pane, '[data-live-since]').style.maxWidth, '')
})

// -- Live ---------------------------------------------------------------------------------------

for (const [language, words] of [['en', 'Updates automatically'], ['pt-BR', 'Atualiza sozinho']]) {
  test(`${language}: Live says in its hover and description that the pane updates by itself, and only Live does`, async () => {
    const { env, pane } = await openSwarm({ language })
    const status = live(pane)
    const tip = () => live(pane).closest('[data-tip]')?.getAttribute('data-tip')
    assert.equal(status.getAttribute('aria-description'), words)
    assert.equal(tip(), words)
    assert.equal(status.hasAttribute('title'), false, 'a title would become the name of the status')
    const restore = breakBackend(env)
    await failingPolls(env, 3)
    assert.equal(live(pane) === status, true, 'the live region stays the same element')
    assert.equal(status.hasAttribute('aria-description'), false)
    assert.equal(tip(), textOf(status), 'the hover has the whole words, which a narrow pane cuts')
    restore()
  })
}

test('the dot is solid under a soft halo of its own colour, and only Live has one', async () => {
  const { env, pane } = await openSwarm()
  const dot = req(pane, '[data-live-dot]')
  const halo = req(dot, '[data-live-halo]')
  assert.equal(dot.style.background, 'var(--ui-success)')
  assert.equal(dot.style.opacity, '')
  assert.equal(halo.style.background, 'var(--ui-success)')
  assert.equal(Number(halo.style.opacity) > 0.1 && Number(halo.style.opacity) < 0.5, true)
  assert.equal(halo.style.position, 'absolute')
  breakBackend(env)
  await failingPolls(env, 3)
  assert.equal(absent(pane, '[data-live-halo]'), true)
})

test('a quiet Swarm starts no animation; a poll that brings posts flashes the halo once', async () => {
  const flashes = watchAnimations()
  const { env, pane } = await openSwarm()
  for (let i = 0; i < 4; i += 1) await env.tick()
  assert.equal(liveKind(pane), 'live')
  assert.deepEqual(flashes(), [], 'the first read and quiet polls')
  env.backend.addPost('sw_a1', { text: 'one' })
  await env.tick()
  assert.deepEqual(flashes().map(({ dot, iterations }) => [dot, iterations]), [[false, 1]], 'one run, on the halo')
  env.backend.addPosts('sw_a1', 3)
  await env.tick()
  await env.tick()
  assert.equal(flashes().length, 2, 'three posts in one poll are one flash')
})

test('more posts than one answer holds are still one flash', async () => {
  const flashes = watchAnimations()
  const { env } = await openSwarm()
  env.backend.addPosts('sw_a1', 450)
  await env.tick()
  assert.equal(flashes().length, 1)
})

test('a change without a post does not flash', async () => {
  const flashes = watchAnimations()
  const { env } = await openSwarm()
  env.backend.setMembers('sw_a1', [member('coordinator', { role: 'coordinator' }), member('code-1'), member('code-2')])
  await env.tick()
  assert.equal(flashes().length, 0)
})

test('another selection never flashes: a second Swarm with more posts, and the first one again with new posts', async () => {
  const flashes = watchAnimations()
  const env = await setup({ swarms: [swarm(), swarm({ id: 'sw_b2', title: 'Other', posts: [{}, {}, {}, {}, {}] })] })
  undo.push(() => env.unload())
  const pane = await openPane(env)
  await openRow(pane, 'sw_a1')
  await env.tick()
  await toList(pane)
  await openRow(pane, 'sw_b2')
  await env.tick()
  await toList(pane)
  env.backend.addPost('sw_a1', { text: 'while away' })
  await env.tick()
  await openRow(pane, 'sw_a1')
  await env.tick()
  await env.tick()
  assert.equal(flashes().length, 0)
  env.backend.addPost('sw_a1', { text: 'now' })
  await env.tick()
  assert.equal(flashes().length, 1, 'control: the next post flashes')
})

for (const [label, change] of [['profile', (fake) => fake.profile.set('work')], ['connection', (fake) => fake.connectionId.set('remote-1')]]) {
  test(`the same Swarm read from another ${label}, with more posts, is a first read`, async () => {
    const flashes = watchAnimations()
    const { env, pane } = await openSwarm()
    env.backend.handle = fakeBackend({ swarms: [swarm({ posts: [{}, {}, {}, {}, {}] })] }).handle
    await act(async () => change(env.fake))
    await env.tick()
    await openRow(pane, 'sw_a1')
    await env.tick()
    await env.tick()
    assert.equal(liveKind(pane), 'live')
    assert.equal(flashes().length, 0)
  })
}

test('leaving and opening the same Swarm again while a poll is out is a new selection', async () => {
  const flashes = watchAnimations()
  const { env, pane } = await openSwarm()
  env.backend.addPost('sw_a1', { text: 'late' })
  const { handle } = env.backend
  let release = null
  env.backend.handle = (path, opts) => {
    if (!release && path.startsWith('/swarms/sw_a1')) {
      const answer = handle(path, opts)
      return new Promise((resolve) => (release = () => resolve(answer)))
    }
    return handle(path, opts)
  }
  const polling = env.liveIntervals().map((timer) => timer.fn())
  await settle()
  assert.equal(typeof release, 'function', 'a poll is out')
  await toList(pane)
  await openRow(pane, 'sw_a1')
  await act(async () => {
    release()
    await Promise.all(polling)
  })
  await env.tick()
  await env.tick()
  assert.equal(liveKind(pane), 'live')
  assert.equal(flashes().length, 0)
})

test('kept data and failed retries do not flash; the good poll that brings a post does, once', async () => {
  const flashes = watchAnimations()
  const { env, pane } = await openSwarm()
  let restore = breakBackend(env)
  await failingPolls(env, 4)
  assert.equal(liveKind(pane), 'reconnecting')
  restore()
  await env.tick()
  assert.equal(liveKind(pane), 'live')
  assert.equal(flashes().length, 0, 'back with nothing new')
  restore = breakBackend(env)
  env.backend.addPost('sw_a1', { text: 'during the outage' })
  await failingPolls(env, 4)
  assert.equal(flashes().length, 0)
  restore()
  await env.tick()
  assert.equal(flashes().length, 1)
})

test('a Swarm that comes back after a refusal is a first read', async () => {
  const flashes = watchAnimations()
  const { env, pane } = await openSwarm()
  const restore = breakBackend(env, 403)
  await env.tick()
  env.backend.addPost('sw_a1', { text: 'while refused' })
  restore()
  await env.tick()
  await env.tick()
  assert.equal(liveKind(pane), 'live')
  assert.equal(flashes().length, 0)
})

test('a Swarm that a failure cleared, because the list no longer had it, is a first read when it is back', async () => {
  const flashes = watchAnimations()
  const { env, pane } = await openSwarm()
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    if (path.startsWith('/swarms/')) throw Object.assign(new Error('503'), { status: 503 })
    const answer = handle(path, opts)
    return path.startsWith('/swarms') ? { rev: 'without', swarms: [] } : answer
  }
  await env.tick()
  assert.equal(pane.querySelectorAll('[role="alert"]').length, 1, 'cleared')
  env.backend.handle = handle
  env.backend.addPost('sw_a1', { text: 'meanwhile' })
  await env.tick()
  await env.tick()
  assert.equal(liveKind(pane), 'live')
  assert.equal(flashes().length, 0)
})

test('the last post of a Swarm that closes does not flash its state', async () => {
  const flashes = watchAnimations()
  const { env, pane } = await openSwarm()
  env.backend.addPost('sw_a1', { text: '[done] closed' })
  env.backend.setState('sw_a1', 'closed')
  await env.tick()
  assert.equal(liveKind(pane), 'closed')
  assert.equal(flashes().length, 0)
})

test('reduced motion never flashes', async () => {
  const flashes = watchAnimations()
  const { matchMedia } = window
  window.matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query })
  undo.push(() => (window.matchMedia = matchMedia))
  const { env } = await openSwarm()
  env.backend.addPost('sw_a1', { text: 'one' })
  await env.tick()
  assert.equal(flashes().length, 0)
})
