// The live Colony draws one line for the newest handoff: the newest post that has just arrived and names somebody on
// the map. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, member, settle } from './harness.mjs'
import { approx, openGraph, pathEndpoints, req } from './colony-port.mjs'
import { captureMotion } from './motion.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const FRESH_S = 90
const TRIP_MS = 850
const LINE_MS = 3000

const crew = () => [member('coordinator', { role: 'coordinator' }), member('a', { option_hint: 'code' }), member('b', { option_hint: 'review' }), member('c', { option_hint: 'design' })]
const open = (spec = {}) => openGraph({ members: crew(), posts: [{ author: 'coordinator', text: '@a start' }], ...spec }, cleanups, { width: 720 })
const lines = (pane) => [...pane.querySelectorAll('[data-beam]')].map((el) => `${el.getAttribute('data-beam')}#${el.getAttribute('data-beam-seq')}`).sort()
const say = (env, author, text, over = {}) => {
  const seq = env.backend.addPost('sw1', { author, text })
  Object.assign(env.backend.swarm('sw1').posts.at(-1), over)
  return seq
}
/** One poll of the list and of the open Swarm; no timeout runs. */
async function poll(env) {
  await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn())
  await settle()
}
/** The server's clock: `at` is the time of its next answers. */
const serverAt = (env, at) => env.backend.setStall('sw1', { last_activity_at: T, idle_seconds: at - T })

// -- one line, for the newest post ------------------------------------------------------------

test('two posts in one poll draw one line, that of the newer one', async () => {
  const { env, pane } = await open()
  say(env, 'a', '@b first')
  say(env, 'a', '@c second')
  await poll(env)
  assert.deepEqual(lines(pane), ['a->c#3'])
})

test('a post draws a line to each Member that it names, and to nobody else', async () => {
  const { env, pane } = await open()
  say(env, 'a', '@b @c @a both of you')
  await poll(env)
  assert.deepEqual(lines(pane), ['a->b#2', 'a->c#2'])
})

test('the newest post that can be drawn: posts that name nobody on the map are passed over', async () => {
  const { env, pane } = await open()
  say(env, 'a', '@b the handoff')
  say(env, 'c', 'a note to nobody')
  say(env, 'c', '@c to itself')
  say(env, 'c', '@nobody not on the roster')
  await poll(env)
  assert.deepEqual(lines(pane), ['a->b#2'])
})

test('a post between two Members behind one +N has no line, so the one before it is drawn', async () => {
  const workers = Array.from({ length: 8 }, (_, i) => member(`w-${i + 1}`))
  const { env, pane } = await open({ members: [member('coordinator', { role: 'coordinator' }), ...workers] })
  const drawn = new Set([...pane.querySelectorAll('[data-colony-ant]')].map((el) => el.getAttribute('data-colony-ant')))
  const [hidden, other] = workers.map((worker) => worker.name).filter((name) => !drawn.has(name))
  say(env, 'coordinator', `@${hidden} go`)
  say(env, hidden, `@${other} over to you`)
  await poll(env)
  assert.deepEqual([...pane.querySelectorAll('[data-beam]')].map((el) => el.getAttribute('data-beam-seq')), ['2'])
})

test('a post to all draws no line, and one that also names a Member draws the line to that Member only', async () => {
  const { env, pane } = await open()
  say(env, 'a', '@all status')
  await poll(env)
  assert.deepEqual(lines(pane), [])
  say(env, 'a', '@all status, and @b you first')
  await poll(env)
  assert.deepEqual(lines(pane), ['a->b#3'])
  say(env, 'c', '@all noted')
  await poll(env)
  assert.deepEqual(lines(pane), ['a->b#3'], 'a post that cannot be drawn does not cut the trip before it')
})

// -- only a fresh post ------------------------------------------------------------------------

for (const how of ['delta', 'full']) {
  test(`a post draws its line up to ${FRESH_S} s after it was written, by the clock of the server in the ${how} answer`, async () => {
    const { env, pane } = await open()
    const { detail } = env.backend
    if (how === 'full') env.backend.detail = (swarm, query) => detail(swarm, new URLSearchParams(query.get('rev') === String(swarm.rev) ? query : { tail: '200' }))
    const at = T + 10_000
    // The clock of the browser is 9,400 s behind the server here, so its age for each post would be negative.
    serverAt(env, at)
    say(env, 'a', '@b in time', { created_at: at - FRESH_S })
    await poll(env)
    assert.deepEqual(lines(pane), ['a->b#2'])
    await env.advance(LINE_MS)
    say(env, 'a', '@c too late', { created_at: at - FRESH_S - 1 })
    await poll(env)
    assert.deepEqual(lines(pane), [])
  })
}

test('a clock of the browser that runs ahead keeps no fresh post back', async () => {
  const { env, pane } = await open()
  serverAt(env, T + 5)
  say(env, 'a', '@b new', { created_at: T + 4 })
  await poll(env) // the browser says T + 600
  assert.deepEqual(lines(pane), ['a->b#2'])
})

test('a post that is too old is not replaced by an older one', async () => {
  const { env, pane } = await open()
  serverAt(env, T + 1000)
  say(env, 'a', '@b older', { created_at: T + 990 }) // the clock of the server was set back after it
  say(env, 'a', '@c old', { created_at: T + 200 })
  await poll(env)
  assert.deepEqual(lines(pane), [])
})

test('what is there when the map opens is no news, and neither is what came while it was away', async () => {
  const { env, pane } = await open()
  assert.deepEqual(lines(pane), [], 'the map opens on a post of just now')
  for (const [away, back] of [['[data-graph-view="mentions"]', '[data-graph-view="colony"]'], ['[data-tab="members"]', '[data-tab="graph"]'], ['[data-replay-control="start"]', '[data-replay-control="live"]']]) {
    await click(req(pane, away))
    say(env, 'a', '@b while away')
    await poll(env)
    await click(req(pane, back))
    assert.deepEqual(lines(pane), [], away)
  }
  const seq = say(env, 'a', '@b now')
  await poll(env)
  assert.deepEqual(lines(pane), [`a->b#${seq}`])
})

// -- the trip, the rest at the target, the fade and the end -----------------------------------

test('the dot ends at the target, then the line fades and is removed, once', async () => {
  const motion = captureMotion(cleanups)
  const { env, pane } = await open()
  say(env, 'a', '@b go')
  await poll(env)
  const [dot, fade] = ['dot', 'fade'].map((part) => motion.calls.find((call) => call.part === part))
  assert.deepEqual(motion.take(), ['dot a->b', 'fade a->b'])
  const circle = req(pane, '[data-beam-dot]')
  const { end } = pathEndpoints(req(pane, '[data-beam] path'))
  approx(Number(circle.getAttribute('cx')), end[0], 0.06, 'the dot rests at the end, x')
  approx(Number(circle.getAttribute('cy')), end[1], 0.06, 'the dot rests at the end, y')
  assert.equal(dot.frames.at(-1).transform, 'translate(0.00px, 0.00px)', 'the trip ends where the dot rests')
  assert.notEqual(dot.frames[0].transform, 'translate(0.00px, 0.00px)')
  assert.equal(dot.options.duration, TRIP_MS)
  assert.ok(fade.options.delay > TRIP_MS, 'a rest at the target before the fade')
  assert.equal(fade.options.delay + fade.options.duration, LINE_MS)
  assert.deepEqual([fade.frames.at(-1).opacity, fade.options.fill], [0, 'forwards'])

  await env.advance(LINE_MS / 2)
  await poll(env)
  await env.advance(LINE_MS / 2 - 1)
  assert.deepEqual(lines(pane), ['a->b#2'], 'a poll that brings nothing leaves the line alone')
  await env.advance(1)
  assert.deepEqual([lines(pane), pane.querySelectorAll('[data-beam-dot]').length], [[], 0])
  await poll(env)
  await env.advance(LINE_MS)
  assert.deepEqual([lines(pane), motion.take()], [[], []], 'nothing comes back and nothing moves again')
})

test('a Board that went back draws the line of a new post, also when the number is one that had its line', async () => {
  const { env, pane } = await open()
  say(env, 'a', '@b go')
  await poll(env)
  await env.advance(LINE_MS)
  assert.deepEqual(lines(pane), [])
  const swarm = env.backend.swarm('sw1')
  swarm.posts.pop()
  swarm.rev += 1
  await poll(env)
  assert.deepEqual(lines(pane), [])
  say(env, 'a', '@c go again')
  await poll(env)
  assert.deepEqual(lines(pane), ['a->c#2'])
  await env.advance(LINE_MS)
  assert.deepEqual(lines(pane), [], 'and it leaves')
})

test('another handoff in the middle of the trip takes the place of the line, and has its whole time', async () => {
  const motion = captureMotion(cleanups)
  const { env, pane } = await open()
  say(env, 'a', '@b go')
  await poll(env)
  const first = motion.calls.splice(0)
  await env.advance(1000)
  say(env, 'a', '@b @c again')
  await poll(env)
  assert.deepEqual(lines(pane), ['a->b#3', 'a->c#3'])
  assert.deepEqual(first.map((call) => call.cancelled), [true, true], 'nothing of the first line goes on')
  assert.deepEqual(motion.take(), ['dot a->b', 'dot a->c', 'fade a->b', 'fade a->c'])
  await env.advance(LINE_MS - 1)
  assert.deepEqual(lines(pane), ['a->b#3', 'a->c#3'])
  await env.advance(1)
  assert.deepEqual(lines(pane), [])
})

test('leaving in the middle of the trip ends the line: no animation and no timer is left', async () => {
  for (const [away, back] of [['[data-tab="members"]', '[data-tab="graph"]'], ['[data-graph-view="mentions"]', '[data-graph-view="colony"]'], ['[data-replay-control="start"]', '[data-replay-control="live"]']]) {
    const motion = captureMotion(cleanups)
    const { env, pane } = await open()
    const idle = env.liveTimeouts().length
    say(env, 'a', '@b go')
    await poll(env)
    const trip = motion.calls.splice(0)
    assert.equal(env.liveTimeouts().length, idle + 1, away)
    await click(req(pane, away))
    assert.deepEqual([trip.map((call) => call.cancelled), env.liveTimeouts().length], [[true, true], idle], away)
    await click(req(pane, back))
    assert.deepEqual([lines(pane), motion.take()], [[], []], `${away}: the trip does not start again`)
    await cleanup()
    cleanups.pop()()
  }
})

test('the number of a joined line leaves with it', async () => {
  const motion = captureMotion(cleanups)
  const workers = Array.from({ length: 8 }, (_, i) => member(`w-${i + 1}`))
  const { env, pane } = await open({ members: [member('coordinator', { role: 'coordinator' }), ...workers] })
  const drawn = new Set([...pane.querySelectorAll('[data-colony-ant]')].map((el) => el.getAttribute('data-colony-ant')))
  const hidden = workers.map((worker) => worker.name).filter((name) => !drawn.has(name))
  say(env, 'coordinator', `@${hidden[0]} @${hidden[1]} go`)
  await poll(env)
  const key = req(pane, '[data-colony-line-count]').getAttribute('data-colony-line-count')
  assert.deepEqual(motion.take(), [`dot ${key}`, `fade ${key}`, `fade ${key}`])
  await env.advance(LINE_MS)
  assert.equal(pane.querySelectorAll('[data-beam], [data-colony-line-count]').length, 0)
})

test('the lines of the waits, and their numbers, stay where they are when the line leaves', async () => {
  const coders = Array.from({ length: 5 }, (_, i) => member(`code-${i + 1}`, { option_hint: 'code', waiting_on: ['rev-1'] }))
  const { env, pane } = await open({ members: [member('coordinator', { role: 'coordinator' }), ...coders, member('rev-1', { option_hint: 'review' }), member('rev-2', { option_hint: 'review' })] })
  const waits = () => [...pane.querySelectorAll('[data-waiting-link], [data-colony-line-count] rect')].map((el) => ['d', 'x', 'y'].map((name) => el.getAttribute(name)).join())
  const before = waits()
  say(env, 'rev-1', '@code-4 go')
  await poll(env)
  const during = waits()
  assert.equal(during.length, 2, 'one joined line with its number')
  assert.notDeepEqual(during, before, 'the number makes room for the line of the post')
  await env.advance(LINE_MS)
  assert.deepEqual([lines(pane), waits()], [[], during])
})
