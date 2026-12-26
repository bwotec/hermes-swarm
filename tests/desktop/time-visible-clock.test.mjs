// One shared visible clock drives every live timer: one 1 s interval only while a live timer is
// mounted and the pane is on screen; a tick rewrites timer text only and makes no request.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH, React, WALL_START_SECONDS, act, cleanup, mount, openPane, setDocumentHidden, setup, textOf, unmount,
} from './harness.mjs'

const { LiveDuration, LiveText } = await import(pathToFileURL(PLUGIN_PATH).href)
const h = React.createElement

afterEach(cleanup)

const PANE = 'plugin-workspace:swarm-board'
const clockIntervals = (env) => env.liveIntervals().filter((t) => t.ms === 1000).length

/** An open pane plus a probe view, rendered under the same registration as the pane, that holds
 *  two live durations (65 s and 125 s old) and counts its own renders. */
async function withTimers({ timers = true } = {}) {
  // A closed Swarm keeps the list free of live timers so these probes own the clock.
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', state: 'closed' }] })
  await openPane(env)
  const provider = env.contribution('statusBar.right').render()
  const renders = { count: 0 }
  function Probe() {
    renders.count += 1
    return h(
      'div',
      null,
      h('span', { 'data-static': '' }, 'static'),
      timers ? h(LiveDuration, { since: WALL_START_SECONDS - 65, language: 'en', 'data-probe': 'a' }) : null,
      timers ? h(LiveDuration, { since: WALL_START_SECONDS - 125, language: 'pt-BR', 'data-probe': 'b' }) : null,
    )
  }
  const probe = await mount(h(provider.type, provider.props, h(Probe)))
  const text = (name) => textOf(probe.querySelector(`[data-probe="${name}"]`))
  return { env, probe, renders, text }
}

/** One second of wall time and one clock tick. */
async function second(env) {
  await env.advance(1000)
  await env.fireIntervals(1000)
}

test('no live timer mounted means no clock interval', async () => {
  const { env } = await withTimers({ timers: false })
  assert.equal(clockIntervals(env), 0)
})

test('any number of live timers share one 1 s interval and tick without re-rendering or requests', async () => {
  const { env, renders, text } = await withTimers()
  assert.equal(clockIntervals(env), 1)
  assert.deepEqual([text('a'), text('b')], ['01:05', '02:05'])
  const before = { renders: renders.count, calls: env.calls.length }
  await second(env)
  await second(env)
  assert.deepEqual([text('a'), text('b')], ['01:07', '02:07'])
  assert.deepEqual({ renders: renders.count, calls: env.calls.length }, before, 'no re-render and no request')
  await env.advance(3600 * 1000)
  await env.fireIntervals(1000)
  assert.deepEqual([text('a'), text('b')], ['1 h 01 min', '1 h 02 min'])
})

test('an unchanged poll answer still moves the timers', async () => {
  const { env, text } = await withTimers()
  await env.advance(10_000)
  env.clearCalls()
  await env.tick()
  assert.equal(env.calls.length > 0, true, 'a poll ran')
  assert.equal(text('a'), '01:15')
})

test('the clock stops while the window or the pane is hidden and catches up when shown again', async () => {
  const { env, text } = await withTimers()
  await setDocumentHidden(true)
  assert.equal(clockIntervals(env), 0, 'window hidden')
  await env.advance(60_000)
  assert.equal(text('a'), '01:05', 'nothing ran while hidden')
  await setDocumentHidden(false)
  assert.equal(clockIntervals(env), 1)
  assert.equal(text('a'), '02:05', 'recomputed from the timestamp on return, before any tick')

  await act(async () => env.fake.pane(PANE).set(false))
  assert.equal(clockIntervals(env), 0, 'pane behind another tab')
  await env.advance(30_000)
  await act(async () => env.fake.pane(PANE).set(true))
  assert.equal(clockIntervals(env), 1)
  assert.equal(text('a'), '02:35')

  await act(async () => env.fake.lastWorkspace().options.onClose())
  assert.equal(clockIntervals(env), 0, 'pane closed')
})

test('unmounting the last live timer stops the clock', async () => {
  const { env, probe } = await withTimers()
  assert.equal(clockIntervals(env), 1)
  await unmount(probe)
  assert.equal(clockIntervals(env), 0)
})

test('a live text can carry an accessible name that follows the clock', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship' }] })
  await openPane(env)
  const provider = env.contribution('statusBar.right').render()
  const probe = await mount(
    h(
      provider.type,
      provider.props,
      h(LiveText, {
        'data-probe': 'live',
        text: (now) => `${Math.floor(now - WALL_START_SECONDS)}`,
        label: (now) => `running for ${Math.floor(now - WALL_START_SECONDS)} s`,
      }),
    ),
  )
  const el = probe.querySelector('[data-probe="live"]')
  assert.deepEqual([textOf(el), el.getAttribute('aria-label')], ['0', 'running for 0 s'])
  await second(env)
  assert.deepEqual([textOf(el), el.getAttribute('aria-label')], ['1', 'running for 1 s'])
  assert.equal(el.getAttribute('aria-live'), null, 'the tick is not announced')
})
