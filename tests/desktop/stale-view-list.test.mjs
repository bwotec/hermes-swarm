// Keeping the last good Swarm list across transient failures and clearing on refusals, unknown errors, or scope changes.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, act, button, cleanup, click, fakeBackend, member, openPane, settle, setup, textOf } from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(cleanup)

const err = (msg, extra = {}) => Object.assign(new Error(msg), extra)
const isListPath = (p) => p === '/swarms' || p.startsWith('/swarms?')
const liveText = (pane) => textOf(pane.querySelector('[data-live-state]'))
const liveAttr = (pane) => pane.querySelector('[data-live-state]')?.getAttribute('data-live-state') ?? null
const alertText = (pane) => textOf(pane.querySelector('[role="alert"]'))
const staleStrings = (t0, t1, lang = 'en') => {
  const pre = lang === 'pt-BR' ? 'Reconectando · última atualização ' : 'Reconnecting · last update '
  return [...new Set([t0, t1].map((t) => `${pre}${plugin.formatClock(t, lang)}`))]
}
const swarmSpec = (id = 'sw1', title = 'Alpha') => ({
  id, title,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ author: 'impl-1', text: 'selected-secret-post' }],
})
function failList(env, failure) {
  const orig = env.backend.handle
  env.backend.handle = (reqPath, opts) => {
    if (isListPath(reqPath)) throw failure
    return orig(reqPath, opts)
  }
  return () => { env.backend.handle = orig }
}

test('transient list failures (503, network error) keep rows with stale header until recovery', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  const pane = await openPane(env)
  const cases = [
    ['503 db_unavailable', err('503', { status: 503, body: { detail: { code: 'db_unavailable' } } })],
    ['network error', err('Network request failed for /swarms', { name: 'BrowserNetworkError' })],
  ]
  for (const [label, failure] of cases) {
    const t0 = Math.floor(Date.now() / 1000)
    await env.tick()
    const t1 = Math.floor(Date.now() / 1000)
    const restore = failList(env, failure)
    for (let i = 1; i <= 3; i += 1) {
      await env.advance(1500)
      await env.tick()
      assert.equal(absent(pane, '[data-swarm-row="sw1"]'), false, `${label} keeps row on failure ${i}`)
      assert.match(textOf(pane), /Alpha/)
      assert.equal(absent(pane, '[role="alert"]'), true, `${label} no alert on failure ${i}`)
      if (i < 3) assert.equal(liveText(pane), 'Live')
    }
    const expected = staleStrings(t0, t1)
    assert.equal(liveAttr(pane), 'reconnecting')
    assert.equal(expected.includes(liveText(pane)), true, `${label}: got ${liveText(pane)}, expected ${expected.join(' | ')}`)
    restore()
    await env.tick()
    assert.deepEqual([liveAttr(pane), liveText(pane)], ['live', 'Live'])
  }
})

test('list refusals (401, 403, 404) clear rows immediately with the right alert and Connecting header', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  const pane = await openPane(env)
  const cases = [
    ['en', '401', err('401', { status: 401 }), 'The Swarm Board backend refused access for the active profile. Retrying.', 'Connecting…'],
    ['en', '403', err('403', { status: 403 }), 'The Swarm Board backend refused access for the active profile. Retrying.', 'Connecting…'],
    ['en', '404', err('404', { status: 404, body: { detail: { code: 'not_found' } } }), 'Could not reach the Swarm Board backend. Retrying.', 'Connecting…'],
    ['pt-BR', '403', err('403', { status: 403 }), 'O backend do Swarm Board recusou o acesso do perfil ativo. Tentando de novo.', 'Conectando…'],
  ]
  for (const [lang, label, failure, expectedAlert, expectedHeader] of cases) {
    await act(async () => { env.fake.locale = lang })
    const restore = failList(env, failure)
    await env.tick()
    assert.equal(absent(pane, '[data-swarm-row="sw1"]'), true, `${lang} ${label} clears row`)
    assert.doesNotMatch(textOf(pane), /Alpha/)
    assert.equal(alertText(pane), expectedAlert, `${lang} ${label} alert`)
    assert.deepEqual([liveAttr(pane), liveText(pane)], ['connecting', expectedHeader])
    restore()
    await env.tick()
    assert.equal(absent(pane, '[data-swarm-row="sw1"]'), false, `${lang} ${label} recovers`)
    assert.equal(liveAttr(pane), 'live')
  }
})

test('list 403 while a Swarm is selected clears Swarm content to refused alert and Connecting header', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  const pane = await openPane(env)
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.match(textOf(pane), /selected-secret-post/)
  failList(env, err('403 Forbidden', { status: 403 }))
  await env.tick()
  assert.doesNotMatch(textOf(pane), /selected-secret-post|Alpha|impl-1/)
  assert.equal(alertText(pane), 'The Swarm Board backend refused access for the active profile. Retrying.')
  assert.deepEqual([liveAttr(pane), liveText(pane)], ['connecting', 'Connecting…'])
})

test('unclassified list failures (400, 429, bare Error) clear the list at once with Connecting header', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  const pane = await openPane(env)
  const cases = [
    ['400', err('400', { status: 400, body: { detail: { code: 'bad_request' } } })],
    ['429', err('429', { status: 429 })],
    ['bare Error', new Error('boom')],
  ]
  for (const [label, failure] of cases) {
    const restore = failList(env, failure)
    await env.tick()
    assert.equal(absent(pane, '[data-swarm-row="sw1"]'), true, `${label} clears rows`)
    assert.doesNotMatch(textOf(pane), /Alpha/)
    assert.equal(absent(pane, '[role="alert"]'), false, `${label} shows alert`)
    assert.deepEqual([liveAttr(pane), liveText(pane)], ['connecting', 'Connecting…'])
    restore()
    await env.tick()
    assert.equal(absent(pane, '[data-swarm-row="sw1"]'), false)
    assert.equal(liveAttr(pane), 'live')
  }
})

test('profile and connection changes while stale clear rows and show Connecting until the new scope loads', async () => {
  const env = await setup({ swarms: [swarmSpec('sw1', 'Alpha')] })
  const pane = await openPane(env)
  const switches = [
    ['profile', 'Alpha', 'sw2', 'Beta', () => env.fake.profile.set('work')],
    ['connection', 'Beta', 'sw3', 'Gamma', () => env.fake.connectionId.set('remote-1')],
  ]
  for (const [label, oldTitle, nextId, nextTitle, trigger] of switches) {
    const restore = failList(env, err('503', { status: 503 }))
    for (let i = 0; i < 3; i += 1) {
      await env.advance(1500)
      await env.tick()
    }
    assert.equal(liveAttr(pane), 'reconnecting', `${label} starts stale`)
    assert.match(textOf(pane), new RegExp(oldTitle))
    restore()
    const nextBackend = fakeBackend({ swarms: [swarmSpec(nextId, nextTitle)] })
    let release = null
    env.backend.handle = (reqPath, opts) => {
      if (isListPath(reqPath)) return new Promise((resolve) => { release = () => resolve(nextBackend.handle(reqPath, opts)) })
      return nextBackend.handle(reqPath, opts)
    }
    await act(async () => trigger())
    assert.equal(absent(pane, '[data-swarm-row]'), true, `${label} clears old rows immediately`)
    assert.doesNotMatch(textOf(pane), new RegExp(oldTitle))
    assert.deepEqual([liveAttr(pane), liveText(pane)], ['connecting', 'Connecting…'])
    const pending = env.liveTimeouts().map((t) => ((t.live = false), t.fn()))
    await settle()
    assert.equal(liveAttr(pane), 'connecting')
    env.backend.handle = nextBackend.handle
    await act(async () => { release(); await Promise.all(pending) })
    await settle()
    assert.match(textOf(pane), new RegExp(nextTitle))
    assert.deepEqual([liveAttr(pane), liveText(pane)], ['live', 'Live'])
  }
})
