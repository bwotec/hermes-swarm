// A Replay keeps its place while the operator reads another tab or another Swarm. Never pass a DOM node, document or
// window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { captureMotion } from './motion.mjs'
import { act, cleanup, click, member, openPane, select, setDocumentHidden, settle, setup, showRetired, textOf, type, unmount } from './harness.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const tab = (pane, id) => click(req(pane, `[data-tab="${id}"]`))
const view = (pane, id) => click(req(pane, `[data-graph-view="${id}"]`))
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const crew = () => [member('coordinator', { role: 'coordinator', created_at: T }), member('a', { created_at: T }), member('b', { created_at: T })]
const talk = (count) => Array.from({ length: count }, (_, i) => ({ author: i % 2 ? 'a' : 'b', text: `@${i % 2 ? 'b' : 'a'} step ${i + 1}` }))
const spec = (id, over = {}) => ({ id, title: id, members: crew(), posts: talk(14), ...over })

/** What the operator set and sees of Replay. */
const seen = (pane) => ({
  at: req(pane, '[data-graph-summary]').getAttribute('data-replay-position'),
  total: req(pane, '[data-replay-slider]').max,
  play: ctrl(pane, 'play').getAttribute('aria-label'),
  live: ctrl(pane, 'live').getAttribute('aria-pressed') === 'true',
  view: req(pane, '[data-graph-view][aria-pressed="true"]').getAttribute('data-graph-view'),
  speed: req(pane, '[data-replay-speed]').value,
  pacing: req(pane, '[data-replay-pacing]').value,
})
const FRESH = { at: null, total: '14', play: 'Play', live: true, view: 'colony', speed: '1', pacing: 'even' }

async function openGraph(swarms = [spec('sw1')]) {
  const env = await setup({ swarms })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await openSwarm(env, pane, swarms[0].id)
  return { env, pane }
}
async function openSwarm(env, pane, id) {
  await click(req(pane, `[data-swarm-row="${id}"]`))
  await env.tick()
  await tab(pane, 'graph')
}
const toList = (pane) => click([...pane.querySelectorAll('button')].find((el) => textOf(el) === 'Swarms' || el.getAttribute('aria-label') === 'Swarms'))
async function poll(env) {
  await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn())
  await settle()
}
const paneFront = async (env, front) => { await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(front)); await settle() }

for (const [name, shown] of [['Colony', 'colony'], ['Mentions', 'mentions']]) {
  test(`another tab pauses the Replay, and it waits there at its post, speed and view (${name})`, async () => {
    const { env, pane } = await openGraph()
    await view(pane, shown)
    await select(req(pane, '[data-replay-speed]'), '2')
    await select(req(pane, '[data-replay-pacing]'), 'real')
    await seek(pane, 7)
    await click(ctrl(pane, 'play'))
    await env.advance(150)
    const playing = { at: '8', total: '14', play: 'Pause', live: false, view: shown, speed: '2', pacing: 'real' }
    assert.deepEqual(seen(pane), playing)

    await tab(pane, 'board')
    assert.equal(env.liveTimeouts().filter((timer) => timer.ms === 150).length, 0, 'no step waits')
    await env.advance(60_000)
    await tab(pane, 'graph')
    assert.deepEqual(seen(pane), { ...playing, play: 'Play' })
    assert.equal(req(pane, '[data-replay-caption]').getAttribute('data-seq'), '8')
    await env.advance(60_000)
    assert.equal(seen(pane).at, '8', 'it goes on only when the operator presses Play')

    await click(ctrl(pane, 'play'))
    await env.advance(150)
    assert.equal(seen(pane).at, '9')
  })
}

test('a paused Replay waits too, and what its post had started does not start again', async () => {
  const motion = captureMotion(cleanups)
  const { pane } = await openGraph()
  await view(pane, 'mentions')
  await seek(pane, 6)
  assert.ok(motion.take().length > 0)
  for (const other of ['overview', 'board', 'members', 'history']) {
    await tab(pane, other)
    await tab(pane, 'graph')
    assert.deepEqual([seen(pane).at, seen(pane).view, motion.take()], ['6', 'mentions', []], other)
  }
})

test('the switches of the map come back as they were', async () => {
  const { pane } = await openGraph()
  await view(pane, 'mentions')
  await showRetired(pane)
  await seek(pane, 3)
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  await tab(pane, 'board')
  await tab(pane, 'graph')
  assert.deepEqual(['expand-all', 'hide-retired'].map((name) => req(pane, `[data-mentions-toggle="${name}"]`).getAttribute('aria-checked')), ['true', 'true'])
})

test('Follow gives the place up', async () => {
  const { pane } = await openGraph()
  await seek(pane, 5)
  await click(ctrl(pane, 'live'))
  await tab(pane, 'board')
  await tab(pane, 'graph')
  assert.deepEqual(seen(pane), FRESH)
})

test('each Swarm has its own place', async () => {
  const { env, pane } = await openGraph([spec('sw1'), spec('sw2')])
  await view(pane, 'mentions')
  await select(req(pane, '[data-replay-speed]'), '4')
  await seek(pane, 5)
  await toList(pane)
  await openSwarm(env, pane, 'sw2')
  assert.deepEqual(seen(pane), FRESH)
  await seek(pane, 9)
  await toList(pane)
  await openSwarm(env, pane, 'sw1')
  assert.deepEqual(seen(pane), { ...FRESH, at: '5', live: false, view: 'mentions', speed: '4' })
  await toList(pane)
  await openSwarm(env, pane, 'sw2')
  assert.deepEqual(seen(pane), { ...FRESH, at: '9', live: false })
})

test('a closed Swarm keeps its place across tabs, and starts live when it is opened again', async () => {
  const { env, pane } = await openGraph([spec('sw1', { state: 'closed' }), spec('sw2')])
  await seek(pane, 5)
  await tab(pane, 'board')
  await poll(env)
  await tab(pane, 'graph')
  assert.deepEqual(seen(pane), { ...FRESH, at: '5', live: false })
  await toList(pane)
  await openSwarm(env, pane, 'sw1')
  assert.deepEqual(seen(pane), FRESH)
})

test('a Swarm that closed while another one was open starts live', async () => {
  const { env, pane } = await openGraph([spec('sw1'), spec('sw2')])
  await seek(pane, 5)
  await toList(pane)
  await openSwarm(env, pane, 'sw2')
  env.backend.setState('sw1', 'closed')
  await poll(env)
  await toList(pane)
  await poll(env)
  await openSwarm(env, pane, 'sw1')
  assert.deepEqual(seen(pane), FRESH)
})

test('a hidden pane pauses and keeps its place', async () => {
  const { env, pane } = await openGraph()
  await view(pane, 'mentions')
  await seek(pane, 5)
  for (const [hide, show] of [[() => paneFront(env, false), () => paneFront(env, true)], [() => setDocumentHidden(true), () => setDocumentHidden(false)]]) {
    await click(ctrl(pane, 'play'))
    assert.equal(seen(pane).play, 'Pause')
    await hide()
    await env.advance(60_000)
    await show()
    assert.deepEqual(seen(pane), { ...FRESH, at: '5', live: false, view: 'mentions' })
  }
})

test('a closed pane gives the places up, also those of other Swarms', async () => {
  const { env, pane } = await openGraph([spec('sw1'), spec('sw2')])
  await seek(pane, 5)
  await toList(pane)
  await openSwarm(env, pane, 'sw2')
  await seek(pane, 6)
  await act(async () => env.fake.lastWorkspace().options.onClose())
  await unmount(pane)
  const again = await openPane(env)
  if (again.querySelector('[data-swarm-row="sw1"]')) await openSwarm(env, again, 'sw2')
  else await tab(again, 'graph')
  assert.deepEqual(seen(again), FRESH)
  await toList(again)
  await openSwarm(env, again, 'sw1')
  assert.deepEqual(seen(again), FRESH)
})

test('a Swarm that a read refused gives its place up', async () => {
  const { env, pane } = await openGraph()
  await seek(pane, 5)
  const answer = env.backend.handle
  env.backend.handle = (path, opts) => {
    if (path.startsWith('/swarms/sw1')) throw Object.assign(new Error('403 Forbidden'), { status: 403 })
    return answer(path, opts)
  }
  await poll(env)
  assert.equal(pane.querySelectorAll('[data-graph-summary]').length, 0)
  env.backend.handle = answer
  await poll(env)
  assert.deepEqual(seen(pane), FRESH)
})

test('nothing of the place goes into the storage', async () => {
  const { env, pane } = await openGraph()
  const written = []
  const { set } = env.ctx.storage
  env.ctx.storage.set = (key, value) => { written.push(key); set(key, value) }
  await seek(pane, 5)
  await tab(pane, 'overview')
  await tab(pane, 'graph')
  assert.deepEqual([seen(pane).at, written], ['5', []])
})
