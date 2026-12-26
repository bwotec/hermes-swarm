// Keeping the last good Swarm detail view across transient failures and clearing on refusals or unknown errors.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { PLUGIN_PATH, absent, act, button, cleanup, click, fakeBackend, hasButton, member, mount, openPane, settle, setup, textOf } from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(cleanup)

const err = (msg, extra = {}) => Object.assign(new Error(msg), extra)
const liveText = (pane) => textOf(pane.querySelector('[data-live-state]'))
const liveAttr = (pane) => pane.querySelector('[data-live-state]')?.getAttribute('data-live-state') ?? null
const alertText = (pane) => textOf(pane.querySelector('[role="alert"]'))
const noticeText = (pane) => textOf(pane.querySelector('[data-stale-notice]'))
const selectedTab = (pane) => pane.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab') ?? null
const staleStrings = (t0, t1, lang) => [...new Set([t0, t1].map((t) => `${lang === 'pt-BR' ? 'Reconectando · última atualização ' : 'Reconnecting · last update '}${plugin.formatClock(t, lang)}`))]
const swarmSpec = (id, title, worker, text, goal = 'Ship checkout') => ({ id, title, goal, members: [member('coordinator', { role: 'coordinator' }), member(worker, { last_post_seq: 1 }), member('rev-1')], posts: [{ author: worker, text }] })
const failDetail = (env, prefix, failure) => {
  const orig = env.backend.handle
  env.backend.handle = (p, o) => { if (p.startsWith(prefix)) throw failure; return orig(p, o) }
  return () => { env.backend.handle = orig }
}
async function openSwarm(swarms, title, tab) {
  const env = await setup({ swarms })
  const pane = await openPane(env)
  await click(button(pane, title)); await env.tick()
  if (tab) await click(button(pane, tab))
  return { env, pane }
}

test('failureKind classifies statuses, IPC prefixes, backend codes, and transport errors', () => {
  const net = [
    'connect ECONNREFUSED', 'Timed out connecting to Hermes backend', 'socket hang up',
    'Network request failed for /swarms', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT',
    'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH',
  ]
  const groups = {
    transient: [
      err('503', { status: 503, body: '{"detail":{"code":"db_unavailable"}}' }),
      new Error("Error invoking remote method 'hermes:api': Error: 503: unavailable"),
      err('503', { status: 503, body: { detail: { code: 'db_unavailable' } } }),
      err('locked', { body: { detail: { code: 'db_unavailable' } } }),
      err('gw', { statusCode: 502 }),
      ...['BrowserNetworkError', 'BrowserTimeoutError', 'TimeoutError'].map((name) => err('x', { name })),
      new TypeError('Failed to fetch'),
      ...net.map((m) => new Error(m)),
      ...[500, 502, 503, 504, 408].map((status) => err(String(status), { status })),
    ],
    refused: [
      err('401', { status: 401, body: '{"detail":"denied"}' }),
      new Error("Error invoking remote method 'hermes:api': Error: 401: Unauthorized"),
      err('404', { status: 404, body: { detail: { code: 'not_found' } } }),
      err('404', { body: { detail: { code: 'not_found' } } }),
      err('missing', { body: { detail: { code: 'not_found' } } }),
      err('denied', { statusCode: 403 }),
      ...[401, 403, 404].map((status) => err(String(status), { status })),
    ],
    unknown: [
      err('400', { status: 400, body: '{"detail":{"code":"bad_request"}}' }),
      new TypeError('Cannot read properties'),
      ...[400, 405, 409, 429].map((status) => err(String(status), { status })),
      new Error('boom'),
    ],
  }
  for (const [expected, list] of Object.entries(groups))
    for (const input of list) assert.equal(plugin.failureKind(input), expected, `${input?.name}:${input?.message}:${input?.status ?? ''}`)
})

const BUSY = 'The Swarm database is busy or unavailable. Retrying.'
const UNREACHABLE = 'Could not reach the Swarm Board backend. Retrying.'
const transientCases = [
  ['503 db_unavailable', () => err('503', { status: 503, body: { detail: { code: 'db_unavailable' } } }), BUSY],
  ['502', () => err('502 Bad Gateway', { status: 502 }), UNREACHABLE],
  ['network error', () => err('Network request failed', { name: 'BrowserNetworkError' }), UNREACHABLE],
  ['timeout', () => err('Timed out connecting to Hermes backend', { name: 'TimeoutError' }), UNREACHABLE],
]
const tabCases = [['Overview', 'overview', /Ship checkout/], ['Board', 'board', /board-post-alpha/], ['Members', 'members', /impl-1/]]

test('a transient failure of the Swarm read (list answering) keeps the tab with a stale notice at once and recovers on the next good read', async () => {
  const { env, pane } = await openSwarm([swarmSpec('sw1', 'Alpha', 'impl-1', 'board-post-alpha')], /Alpha/)
  for (const [tabLabel, tabId, needle] of tabCases) {
    for (const [label, failure, alert] of transientCases) {
      await click(button(pane, tabLabel))
      const t0 = Math.floor(Date.now() / 1000); await env.tick(); const t1 = Math.floor(Date.now() / 1000)
      assert.match(textOf(pane), needle)
      const restore = failDetail(env, '/swarms/sw1', failure())
      for (let i = 1; i <= 3; i += 1) {
        await env.advance(1500); await env.tick()
        assert.match(textOf(pane), needle, `${tabId} ${label}: Swarm content stays on failure ${i}`)
        assert.equal(noticeText(pane).endsWith(alert), true, `${tabId} ${label}: notice on failure ${i}`)
        assert.equal(alertText(pane), '')
        assert.equal(selectedTab(pane), tabId)
        if (i < 3) assert.deepEqual([liveAttr(pane), liveText(pane)], ['live', 'Live'], `${tabId} ${label}: header on failure ${i}`)
      }
      assert.equal(liveAttr(pane), 'reconnecting')
      assert.equal(staleStrings(t0, t1, 'en').includes(liveText(pane)), true, `got ${liveText(pane)}`)
      assert.equal(absent(pane, '[data-stale-note]'), true)
      restore(); await env.tick()
      assert.match(textOf(pane), needle, `${tabId} ${label}: back on the next good read`)
      assert.equal(noticeText(pane), '')
      assert.equal(selectedTab(pane), tabId)
      assert.deepEqual([liveAttr(pane), liveText(pane)], ['live', 'Live'])
    }
  }
})

test('when every request fails transiently (the list first), Overview, Board, and Members stay until recovery', async () => {
  const { env, pane } = await openSwarm([swarmSpec('sw1', 'Alpha', 'impl-1', 'board-post-alpha')], /Alpha/)
  for (const [tabLabel, tabId, needle] of tabCases) {
    await click(button(pane, tabLabel))
    const t0 = Math.floor(Date.now() / 1000); await env.tick(); const t1 = Math.floor(Date.now() / 1000)
    const orig = env.backend.handle
    env.backend.handle = () => { throw err('503', { status: 503, body: { detail: { code: 'db_unavailable' } } }) }
    for (let i = 1; i <= 3; i += 1) {
      await env.advance(1500); await env.tick()
      assert.match(textOf(pane), needle, `${tabId} keeps content on failure ${i}`)
      assert.equal(absent(pane, '[role="alert"]'), true, `${tabId} no alert on failure ${i}`)
      assert.equal(selectedTab(pane), tabId)
      if (i < 3) assert.deepEqual([liveAttr(pane), liveText(pane)], ['live', 'Live'], `${tabId} header on failure ${i}`)
    }
    assert.equal(liveAttr(pane), 'reconnecting')
    assert.equal(staleStrings(t0, t1, 'en').includes(liveText(pane)), true, `got ${liveText(pane)}`)
    if (tabId === 'members') {
      await act(async () => { env.fake.locale = 'pt-BR' })
      assert.equal(staleStrings(t0, t1, 'pt-BR').includes(liveText(pane)), true, `got ${liveText(pane)}`)
      await act(async () => { env.fake.locale = 'en' })
    }
    env.backend.handle = orig; await env.tick()
    assert.match(textOf(pane), needle)
    assert.deepEqual([liveAttr(pane), liveText(pane)], ['live', 'Live'])
  }
})

test('detail refusals (401, 403, 404) clear the tab on the first failure in en and pt-BR', async () => {
  const { env, pane } = await openSwarm([swarmSpec('sw1', 'Alpha', 'impl-1', 'secret-detail-post')], /Alpha/, 'Board')
  const msg = {
    en: ['The Swarm Board backend refused access for the active profile. Retrying.', 'This Swarm was not found in the active profile.'],
    'pt-BR': ['O backend do Swarm Board recusou o acesso do perfil ativo. Tentando de novo.', 'Este Swarm não foi encontrado no perfil ativo.'],
  }
  const errors = [['401', err('401', { status: 401 }), 0], ['403', err('403', { status: 403 }), 0], ['404', err('404', { status: 404, body: { detail: { code: 'not_found' } } }), 1]]
  for (const lang of ['en', 'pt-BR']) {
    await act(async () => { env.fake.locale = lang })
    for (const [label, failure, idx] of errors) {
      const restore = failDetail(env, '/swarms/sw1', failure)
      await env.tick()
      assert.doesNotMatch(textOf(pane), /secret-detail-post|impl-1/, `${lang} ${label} clears tab`)
      assert.equal(alertText(pane), msg[lang][idx], `${lang} ${label} alert`)
      restore(); await env.tick()
      assert.match(textOf(pane), /secret-detail-post/)
    }
  }
})

test('unclassified detail failures (400, 429, bare Error) keep the view with a stale notice, as a transient one does', async () => {
  const { env, pane } = await openSwarm([swarmSpec('sw1', 'Alpha', 'impl-1', 'unclassified-post')], /Alpha/, 'Board')
  for (const [label, failure] of [['400', err('400', { status: 400, body: { detail: { code: 'bad_request' } } })], ['429', err('429', { status: 429 })], ['bare Error', new Error('boom')]]) {
    const restore503 = failDetail(env, '/swarms/sw1', err('503', { status: 503 }))
    await env.tick()
    assert.match(textOf(pane), /unclassified-post/, `503 before ${label} keeps the view`)
    assert.equal(noticeText(pane).endsWith(UNREACHABLE), true, `503 before ${label} shows the stale notice`)
    restore503(); await env.tick()
    assert.match(textOf(pane), /unclassified-post/, `view back before ${label}`)
    const restore = failDetail(env, '/swarms/sw1', failure)
    await env.tick()
    assert.match(textOf(pane), /unclassified-post/, `${label} keeps the content`)
    assert.notEqual(noticeText(pane), '', `${label} shows the stale notice`)
    restore(); await env.tick()
    assert.match(textOf(pane), /unclassified-post/)
  }
})

test('switching Swarms while stale never leaks Swarm A data into Swarm B and keeps stale time', async () => {
  const { env, pane } = await openSwarm([swarmSpec('sw-a', 'Alpha', 'alpha-w', 'alpha-secret-post', 'Alpha goal'), swarmSpec('sw-b', 'Beta', 'beta-w', 'beta-only-post', 'Beta goal')], /Alpha/, 'Board')
  const t0 = Math.floor(Date.now() / 1000); await env.tick(); const t1 = Math.floor(Date.now() / 1000)
  const orig = env.backend.handle
  const restoreA = failDetail(env, '/swarms/', err('503', { status: 503 }))
  for (let i = 0; i < 3; i += 1) { await env.advance(1500); await env.tick() }
  assert.match(textOf(pane), /alpha-secret-post/); assert.equal(noticeText(pane).endsWith(UNREACHABLE), true)
  const beforeSwitch = liveText(pane)
  assert.equal(staleStrings(t0, t1, 'en').includes(beforeSwitch), true, `got ${beforeSwitch}`)
  restoreA()
  let rejectB = null
  env.backend.handle = (p, o) => (p.startsWith('/swarms/sw-b') ? new Promise((_, rej) => { rejectB = () => rej(err('503', { status: 503 })) }) : orig(p, o))
  await click(button(pane, 'Swarms')); await click(button(pane, /Beta/))
  const pending = env.liveTimeouts().map((t) => ((t.live = false), t.fn()))
  await settle()
  assert.doesNotMatch(textOf(pane), /alpha-secret-post|alpha-w/); assert.equal(liveText(pane), beforeSwitch)
  await act(async () => { rejectB(); await Promise.all(pending) }); await settle()
  assert.doesNotMatch(textOf(pane), /alpha-secret-post|alpha-w/); assert.equal(liveText(pane), beforeSwitch)
  env.backend.handle = orig; await env.tick()
  assert.match(textOf(pane), /Beta goal/); assert.equal(liveText(pane), 'Live')
})

// The host can move the pane's requests to another backend without the pane knowing. Backend B serves
// only Swarm B and answers every read of Swarm A with a 503; nothing of Swarm A may stay on screen.
const isList = (p) => p === '/swarms' || p.startsWith('/swarms?')
const ALPHA_SEEN = /alpha-secret-post|alpha-w|Alpha/
function twoBackends(env) {
  const onA = env.backend.handle
  const other = fakeBackend({ swarms: [swarmSpec('sw-b', 'Beta', 'beta-w', 'beta-only-post', 'Beta goal')] })
  const onB = (p, o) => { if (p.startsWith('/swarms/sw-a')) throw err('503', { status: 503, body: { detail: { code: 'db_unavailable' } } }); return other.handle(p, o) }
  const sent = []
  let route = () => 'A'
  env.backend.handle = (p, o) => { const to = route(p); sent.push(`${to}:${p}`); return to === 'A' ? onA(p, o) : onB(p, o) }
  return { routeBy: (fn) => { route = fn }, sent: () => sent.splice(0) }
}
const alphaOnly = () => [swarmSpec('sw-a', 'Alpha', 'alpha-w', 'alpha-secret-post', 'Alpha goal')]
/** One tick on B (the list answers `unchanged`, the poll of Swarm A gets a 503), then three more. */
async function assertAlphaGoneOnB(env, pane, net, bList) {
  await env.tick()
  const sent = net.sent()
  assert.equal(sent.length, 2, sent.join(' '))
  assert.match(sent[0], /^B:\/swarms\?rev=.*sw-b/)
  if (bList) assert.equal(sent[0], bList)
  assert.equal(sent[1], 'B:/swarms/sw-a?rev=1&since=1')
  assert.doesNotMatch(textOf(pane), ALPHA_SEEN, 'after the 503 of backend B')
  assert.equal(alertText(pane), BUSY)
  for (let i = 0; i < 3; i += 1) await env.tick()
  assert.doesNotMatch(textOf(pane), ALPHA_SEEN, 'three ticks later')
  assert.equal(alertText(pane), BUSY)
}

test('a list from backend B, a re-validation read answered by backend A, then a 503 from B: Swarm A leaves', async () => {
  const { env, pane } = await openSwarm(alphaOnly(), /Alpha/, 'Board')
  const net = twoBackends(env)
  net.routeBy((p) => (isList(p) ? 'B' : 'A'))
  await env.tick()
  assert.deepEqual(net.sent().map((p) => p.replace(/([?&]rev=).*/, '$1')), ['A:/swarms/sw-a?rev=', 'B:/swarms?state=active&rev=', 'B:/swarms?rev=', 'A:/swarms/sw-a'])
  assert.match(textOf(pane), /alpha-secret-post/)
  net.routeBy(() => 'B')
  await assertAlphaGoneOnB(env, pane, net)
})

test('a list sent to backend B with B\'s rev from the start, Swarm A read on A, then a 503 from B: Swarm A leaves', async () => {
  const env = await setup({ swarms: alphaOnly() })
  const net = twoBackends(env)
  net.routeBy((p) => (isList(p) ? 'B' : 'A'))
  const card = await mount(env.contribution('transcript.directives').data.render({ attrs: { id: 'sw-a' }, sessionId: 's1', streaming: false }))
  await click(button(card, '🐜 Open the Swarm UI'))
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  await click(button(pane, 'Board'))
  await env.tick()
  assert.match(textOf(pane), /alpha-secret-post/)
  assert.equal(hasButton(pane, /Beta/), false)
  const bList = net.sent().find((p) => p.startsWith('B:/swarms?rev='))
  assert.ok(bList, 'the pane already holds the rev of B\'s list')
  net.routeBy(() => 'B')
  await assertAlphaGoneOnB(env, pane, net, bList)
})
