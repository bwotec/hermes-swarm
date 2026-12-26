// Header live-state truth: Connecting before first good read, and ended Swarms with a quiet stale note.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, React, absent, act, button, cleanup, click, member, mount, openPane, settle, setup, textOf } from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(cleanup)

const err = (msg, extra = {}) => Object.assign(new Error(msg), extra)
const isListPath = (p) => p === '/swarms' || p.startsWith('/swarms?')
const liveEl = (pane) => pane.querySelector('[data-live-state]')
const liveText = (pane) => textOf(liveEl(pane))
const liveAttr = (pane) => liveEl(pane)?.getAttribute('data-live-state') ?? null
const dotBg = (pane) => pane.querySelector('[data-live-state] > span[aria-hidden="true"]')?.style.background ?? null
const staleNote = (pane) => pane.querySelector('[data-live-state] [data-stale-note]')
const staleStrings = (t0, t1, lang) => {
  const pre = lang === 'pt-BR' ? 'Reconectando · última atualização ' : 'Reconnecting · last update '
  return [...new Set([t0, t1].map((t) => `${pre}${plugin.formatClock(t, lang)}`))]
}

const swarmSpec = (state = 'active') => ({
  id: 'sw1',
  title: 'Ship release',
  state,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ author: 'impl-1', text: 'final post' }],
})

/** Mount the pane without running `env.tick()`, so the caller controls the first `/swarms` response. */
async function mountPaneDirect(env) {
  const row = env.contribution('palette').data
  await mount(React.createElement(row.icon))
  await act(async () => { row.run() })
  return mount(env.fake.lastWorkspace().options.render())
}

test('header reads Connecting and never Live while the first /swarms request is pending, in en and pt-BR', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  const orig = env.backend.handle
  let release = null
  env.backend.handle = (reqPath, opts) => {
    if (isListPath(reqPath)) return new Promise((resolve) => { release = () => resolve(orig(reqPath, opts)) })
    return orig(reqPath, opts)
  }
  const pane = await mountPaneDirect(env)
  const pending = env.liveTimeouts().map((t) => ((t.live = false), t.fn()))
  await settle()
  assert.equal(liveEl(pane)?.getAttribute('role'), 'status')
  assert.equal(liveAttr(pane), 'connecting')
  assert.equal(liveText(pane), 'Connecting…')
  assert.notEqual(dotBg(pane), 'var(--ui-success)', 'connecting dot is never green')

  await act(async () => { env.fake.locale = 'pt-BR' })
  assert.equal(liveAttr(pane), 'connecting')
  assert.equal(liveText(pane), 'Conectando…')
  assert.notEqual(dotBg(pane), 'var(--ui-success)', 'pt-BR connecting dot is never green')

  await act(async () => { env.fake.locale = 'en' })
  env.backend.handle = orig
  await act(async () => { release(); await Promise.all(pending) })
  await settle()
  assert.equal(liveAttr(pane), 'live')
  assert.equal(liveText(pane), 'Live')
})

test('first three transient list failures stay Connecting with an alert until the first good read', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  const orig = env.backend.handle
  env.backend.handle = (reqPath, opts) => {
    if (isListPath(reqPath)) throw err('503', { status: 503, body: { detail: { code: 'db_unavailable' } } })
    return orig(reqPath, opts)
  }
  const pane = await mountPaneDirect(env)
  // The startup reads run (the pane shows no text until /health settles); their list polls fail too.
  for (const timer of env.liveTimeouts()) { timer.live = false; await act(async () => { await timer.fn() }) }
  await settle()
  const poll = env.liveIntervals().find((t) => t.ms !== 250)
  for (let i = 1; i <= 3; i += 1) {
    await act(async () => { await poll.fn() })
    await settle()
    assert.equal(liveAttr(pane), 'connecting', `failure ${i} stays connecting, never live or reconnecting`)
    assert.equal(liveText(pane), 'Connecting…', `failure ${i} reads Connecting…`)
    assert.notEqual(dotBg(pane), 'var(--ui-success)')
    assert.equal(absent(pane, '[role="alert"]'), false, `failure ${i} shows alert`)
  }
  env.backend.handle = orig
  await act(async () => { await poll.fn() })
  await settle()
  assert.equal(liveAttr(pane), 'live')
  assert.equal(liveText(pane), 'Live')
  assert.equal(absent(pane, '[role="alert"]'), true)
  assert.equal(absent(pane, '[data-swarm-row="sw1"]'), false)
})

async function checkEndedSwarm(state, enWord, ptWord) {
  const env = await setup({ swarms: [swarmSpec(state)] })
  const pane = await openPane(env)
  await click(button(pane, /Ship release/))
  const t0 = Math.floor(Date.now() / 1000)
  await env.tick()
  const t1 = Math.floor(Date.now() / 1000)

  assert.equal(liveAttr(pane), state)
  assert.equal(liveText(pane), enWord)
  assert.notEqual(dotBg(pane), 'var(--ui-success)', `${state} dot is never green`)
  assert.equal(absent(pane, '[data-stale-note]'), true, `${state} has no stale note while connected`)
  await act(async () => { env.fake.locale = 'pt-BR' })
  assert.equal(liveText(pane), ptWord)
  assert.equal(absent(pane, '[data-stale-note]'), true)
  await act(async () => { env.fake.locale = 'en' })

  const orig = env.backend.handle
  env.backend.handle = (reqPath, opts) => {
    if (isListPath(reqPath)) throw err('503', { status: 503, body: { detail: { code: 'db_unavailable' } } })
    return orig(reqPath, opts)
  }
  await env.advance(1500)
  await env.tick()
  await env.advance(1500)
  await env.tick()
  assert.equal(absent(pane, '[data-stale-note]'), true, 'two failures do not show stale note yet')
  await env.advance(1500)
  await env.tick()

  assert.equal(liveAttr(pane), state, 'data-live-state stays ended state')
  assert.notEqual(dotBg(pane), 'var(--ui-success)', 'dot stays non-green when stale')
  assert.equal(staleNote(pane) !== null, true, 'stale note appears inside [data-live-state]')
  const enExpected = staleStrings(t0, t1, 'en')
  assert.equal(enExpected.includes(textOf(staleNote(pane))), true, `got ${textOf(staleNote(pane))}`)
  assert.equal(liveText(pane).startsWith(enWord), true, `header keeps ${enWord}: ${liveText(pane)}`)

  await act(async () => { env.fake.locale = 'pt-BR' })
  const ptExpected = staleStrings(t0, t1, 'pt-BR')
  assert.equal(ptExpected.includes(textOf(staleNote(pane))), true, `got ${textOf(staleNote(pane))}`)
  assert.equal(liveText(pane).startsWith(ptWord), true, `header keeps ${ptWord}: ${liveText(pane)}`)
  assert.notEqual(dotBg(pane), 'var(--ui-success)')

  await act(async () => { env.fake.locale = 'en' })
  env.backend.handle = orig
  await env.tick()
  assert.equal(absent(pane, '[data-stale-note]'), true, 'recovery removes stale note')
  assert.equal(liveAttr(pane), state)
  assert.equal(liveText(pane), enWord)
  assert.notEqual(dotBg(pane), 'var(--ui-success)')
}

test('closed Swarm keeps Closed, non-green dot, and quiet stale note in en and pt-BR', () =>
  checkEndedSwarm('closed', 'Closed', 'Encerrado'))

test('abandoned Swarm keeps Abandoned, non-green dot, and quiet stale note in en and pt-BR', () =>
  checkEndedSwarm('abandoned', 'Abandoned', 'Abandonado'))
