// Replay transport, freeze isolation, pacing timers, and lifecycle cleanup.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent, act, button, cleanup, click, member, openPane, select, setDocumentHidden, settle, setup, textOf, type,
} from './harness.mjs'

const T = 1_800_000_000
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier', status: 'review' })]
const req = (pane, sel) => { const el = pane.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const accName = (el) => (el.getAttribute('aria-label') || textOf(el)).trim()
const periods = (env) => env.liveIntervals().map((t) => t.ms).filter((ms) => ms !== 250)
const pos = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')
const summary = (pane) => textOf(req(pane, '[data-graph-summary]'))

async function poll(env) {
  const timer = env.liveIntervals().find((t) => t.ms !== 250)
  if (!timer) throw new Error('missing polling interval')
  await act(async () => timer.fn())
  await settle()
}

async function openGraph(offsets) {
  const posts = offsets.map((_, i) => ({
    author: i % 2 === 0 ? 'coordinator' : 'impl-1',
    text: i % 2 === 0 ? `@impl-1 step ${i + 1}` : `@verifier step ${i + 1}`,
  }))
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  cleanups.push(() => env.unload())
  const sw = env.backend.swarm('sw1')
  sw.created_at = T
  offsets.forEach((sec, i) => { sw.posts[i].created_at = T + sec })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
  return { env, pane, sw }
}

test('starts live, follows arriving posts, holds its post on back/slider while posts join, and rejoins on Live', async () => {
  const { env, pane, sw } = await openGraph([0, 60, 180, 300])
  assert.deepEqual(
    [ctrl(pane, 'live').getAttribute('aria-pressed'), ctrl(pane, 'forward').getAttribute('aria-disabled'), pos(pane), summary(pane)],
    ['true', 'true', null, '4 posts in 5 min 00 s'],
  )

  env.backend.addPost('sw1', { author: 'impl-1', text: '@coordinator fifth' }); sw.posts.at(-1).created_at = T + 360
  await poll(env)
  assert.equal(summary(pane), '5 posts in 6 min 00 s')

  await click(ctrl(pane, 'back'))
  const slider = req(pane, '[data-replay-slider]')
  assert.equal(pos(pane), '4')
  assert.match(summary(pane), /^4 of 5 · #4 at .+ \(\+5 min 00 s\) 2 min 00 s after #3$/)
  assert.deepEqual([ctrl(pane, 'live').getAttribute('aria-pressed'), slider.max, slider.value], ['false', '5', '4'])

  env.backend.addPost('sw1', { author: 'verifier', text: '@impl-1 sixth' }); sw.posts.at(-1).created_at = T + 420
  await poll(env)
  assert.match(summary(pane), /^4 of 6 · #4 at .+ \(\+5 min 00 s\) 2 min 00 s after #3$/)
  assert.deepEqual([slider.max, slider.value], ['6', '4'])

  await type(slider, '5')
  assert.deepEqual([pos(pane), ctrl(pane, 'live').getAttribute('aria-pressed'), absent(pane, '[data-replay-caption]')], ['5', 'false', false])
  assert.equal(req(pane, '[data-replay-caption]').getAttribute('data-seq'), '5')
  assert.match(summary(pane), /^5 of 6 · #5 at .+ \(\+6 min 00 s\) 1 min 00 s after #4$/)

  await click(ctrl(pane, 'live'))
  assert.deepEqual([ctrl(pane, 'live').getAttribute('aria-pressed'), pos(pane), summary(pane)], ['true', null, '6 posts in 7 min 00 s'])

  env.backend.addPost('sw1', { author: 'coordinator', text: '@impl-1 seventh' }); sw.posts.at(-1).created_at = T + 480
  await poll(env)
  assert.equal(summary(pane), '7 posts in 8 min 00 s')
})

test('Play steps at hold, even 1x/8x, real-time gaps, pauses/resumes, stops at N, goes on with news, and restarts from N', async () => {
  const { env, pane, sw } = await openGraph([0, 6, 66, 666])
  const play = () => ctrl(pane, 'play')
  const stepCheck = async (ms, prev, next) => {
    await env.advance(ms - 1); assert.equal(pos(pane), prev)
    await env.advance(1); assert.equal(pos(pane), next)
  }

  await click(play())
  assert.deepEqual([pos(pane), summary(pane), accName(play())], ['0', '0 of 4', 'Pause'])
  await stepCheck(300, '0', '1')
  await stepCheck(1400, '1', '2')

  await click(play())
  assert.deepEqual([env.liveTimeouts().length, accName(play())], [0, 'Play'])
  await click(play())
  assert.deepEqual([env.liveTimeouts().length, env.liveTimeouts()[0]?.ms], [1, 300])

  await env.advance(300); assert.equal(pos(pane), '3')
  await env.advance(1400)
  assert.deepEqual([pos(pane), accName(play()), ctrl(pane, 'live').getAttribute('aria-pressed'), env.liveTimeouts().length], ['4', 'Play', 'false', 0])

  env.backend.addPost('sw1', { author: 'impl-1', text: '@coordinator arriving at end' }); sw.posts.at(-1).created_at = T + 720
  await poll(env)
  assert.equal(pos(pane), '4'); assert.match(summary(pane), /^4 of 5 · #4 /)

  await click(play()); await stepCheck(300, '4', '5')
  await click(play()); assert.deepEqual([pos(pane), summary(pane)], ['0', '0 of 5']); await click(play())

  await select(req(pane, '[data-replay-speed]'), '8')
  await click(ctrl(pane, 'start')); await click(play())
  await env.advance(300); assert.equal(pos(pane), '1')
  await stepCheck(175, '1', '2')
  await click(play())

  await select(req(pane, '[data-replay-speed]'), '1')
  await select(req(pane, '[data-replay-pacing]'), 'real')
  await click(ctrl(pane, 'start')); await click(play())
  for (const [wait, nextPos] of [[300, '1'], [150, '2'], [1000, '3'], [2000, '4']]) {
    await stepCheck(wait, String(Number(nextPos) - 1), nextPos)
  }
})

test('interruptions clear play timeouts keeping only the polling interval, and unload clears all', async () => {
  const { env, pane } = await openGraph([0, 60, 120, 180])
  const startPlay = async () => {
    await click(ctrl(pane, 'start')); await click(ctrl(pane, 'play'))
    assert.equal(env.liveTimeouts().length, 1)
  }
  const cases = [
    ['pause', () => click(ctrl(pane, 'play')), [1500], null],
    ['leave tab', () => click(button(pane, 'Raw')), [1500], () => click(button(pane, 'Graph'))],
    ['pane hidden', async () => { await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false)); await settle() }, [10000],
      async () => { await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(true)); await settle() }],
    ['document hidden', () => setDocumentHidden(true), [10000], () => setDocumentHidden(false)],
  ]
  for (const [label, trigger, wantPeriods, restore] of cases) {
    await startPlay()
    await trigger()
    assert.deepEqual([env.liveTimeouts().length, periods(env)], [0, wantPeriods], label)
    if (restore) await restore()
  }
  await startPlay()
  await act(async () => env.unload())
  assert.deepEqual([env.liveIntervals().length, env.liveTimeouts().length, env.liveListeners().length], [0, 0, 0], 'unload')
})
