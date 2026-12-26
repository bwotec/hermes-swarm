// Replay controls accessibility, readiness states, wrapping styles, and i18n catalog checks.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const members = [member('coordinator', { role: 'coordinator' }), member('impl-1')]
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const accName = (el) => (el.getAttribute('aria-label') || textOf(el)).trim()
const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()

const REPLAY_KEYS = [
  'replay.controls', 'replay.start', 'replay.back', 'replay.play', 'replay.pause',
  'replay.forward', 'replay.position', 'replay.step', 'replay.positionEmpty', 'replay.slider', 'replay.live',
  'replay.speed', 'replay.speedOption', 'replay.pacing', 'replay.pace.even', 'replay.pace.real',
  'replay.waiting', 'replay.offPartial', 'replay.offEmpty', 'replay.openPost', 'replay.planNote',
  'replay.reached', 'replay.reachedAll', 'replay.reachedNone', 'replay.said',
]

function assertOff(pane, reason) {
  assert.equal(textOf(req(pane, '[data-replay-off]')), reason)
  for (const name of ['start', 'back', 'play', 'forward']) {
    const btn = req(pane, `[data-replay-control="${name}"]`)
    assert.deepEqual([btn.getAttribute('aria-disabled'), btn.hasAttribute('disabled')], ['true', false], `${name} off`)
  }
  assert.deepEqual(
    [req(pane, '[data-replay-slider]').hasAttribute('disabled'), req(pane, '[data-replay-speed]').hasAttribute('disabled'), req(pane, '[data-replay-pacing]').hasAttribute('disabled')],
    [true, false, false],
  )
}

function sliceFullDetail(env, tail = 2) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.mode === 'full' && res.messages.length > tail) { res.messages = res.messages.slice(-tail); res.has_more = true }
    return res
  }
}

test('paused middle frame controls are native, enabled, wrap, and match en and pt-BR accessible names', async () => {
  const locales = [
    ['en', 'Graph', { controls: 'Replay controls', start: 'To the start', back: 'Previous post', play: 'Play', pause: 'Pause', forward: 'Next post', live: 'Follow', slider: 'Position in the history', speed: 'Speed', pacing: 'Pacing' }],
    ['pt-BR', 'Grafo', { controls: 'Controles do replay', start: 'Início', back: 'Post anterior', play: 'Reproduzir', pause: 'Pausar', forward: 'Próximo post', live: 'Acompanhar', slider: 'Posição no histórico', speed: 'Velocidade', pacing: 'Ritmo' }],
  ]
  const posts = [{ author: 'coordinator', text: '@impl-1 one' }, { author: 'impl-1', text: '@coordinator two' }, { author: 'coordinator', text: '@impl-1 three' }]
  for (const [language, graphLabel, want] of locales) {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
    cleanups.push(() => env.unload())
    const pane = await openPane(env)
    await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, graphLabel))
    await click(req(pane, '[data-replay-control="back"]'))

    const transport = req(pane, '[data-replay-transport]')
    const options = req(pane, '[data-replay-options]')
    assert.deepEqual([transport.getAttribute('role'), transport.getAttribute('aria-label')], ['group', want.controls], language)
    assert.deepEqual([transport.style.flexWrap, ['0', '0px'].includes(transport.style.minWidth), options.style.flexWrap, ['0', '0px'].includes(options.style.minWidth)], ['wrap', true, 'wrap', true], `${language} wrap`)

    const controls = [...transport.querySelectorAll('button, select, input'), ...options.querySelectorAll('button, select, input')]
    assert.equal(controls.length, 8, `${language} control count`)
    for (const el of controls) {
      const okTag = el.tagName === 'BUTTON' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && el.type === 'range')
      assert.deepEqual([okTag, el.getAttribute('tabindex') !== '-1', el.hasAttribute('disabled'), Boolean(accName(el))], [true, true, false, true])
    }
    const [slider, speed, pacing] = [req(pane, '[data-replay-slider]'), req(pane, '[data-replay-speed]'), req(pane, '[data-replay-pacing]')]
    assert.deepEqual(
      ['start', 'back', 'play', 'forward', 'live'].map((n) => accName(req(pane, `[data-replay-control="${n}"]`))).concat([accName(slider), accName(speed), accName(pacing)]),
      [want.start, want.back, want.play, want.forward, want.live, want.slider, want.speed, want.pacing],
      language,
    )
    assert.equal(slider.getAttribute('aria-valuetext'), textOf(req(pane, '[data-graph-summary]')))
    assert.deepEqual([[...speed.options].map((o) => o.value), [...pacing.options].map((o) => o.value)], [['0.5', '1', '2', '4', '8'], ['even', 'real']])

    await click(req(pane, '[data-replay-control="play"]'))
    assert.equal(accName(req(pane, '[data-replay-control="play"]')), want.pause, `${language} playing`)
    await click(req(pane, '[data-replay-control="play"]'))
    assert.equal(accName(req(pane, '[data-replay-control="play"]')), want.play, `${language} paused`)

    await click(req(pane, '[data-replay-control="start"]'))
    for (const name of ['start', 'back']) {
      const btn = req(pane, `[data-replay-control="${name}"]`)
      assert.deepEqual([btn.getAttribute('aria-disabled'), btn.hasAttribute('disabled')], ['true', false])
    }
    await cleanup(); env.unload()
  }
})

test('readiness states disable replay with exact reason strings while keeping options enabled', async () => {
  const five = Array.from({ length: 5 }, (_, i) => ({ author: 'coordinator', text: `@impl-1 p${i + 1}` }))

  const envLoad = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts: five }] })
  cleanups.push(() => envLoad.unload())
  sliceFullDetail(envLoad, 2)
  const held = []
  const origLoad = envLoad.backend.handle
  envLoad.backend.handle = (p, o) => (p.includes('/messages') ? new Promise((r) => held.push(() => r(origLoad(p, o)))) : origLoad(p, o))
  const paneLoad = await openPane(envLoad)
  await click(button(paneLoad, /Ship/)); await envLoad.tick(); await click(button(paneLoad, 'Graph'))
  await click(req(paneLoad, '[data-replay-control="start"]'))
  assertOff(paneLoad, 'Loading the full Board history. Replay starts right after.')
  for (const go of held.splice(0)) go()
  await settle()
  assert.deepEqual([absent(paneLoad, '[data-replay-off]'), req(paneLoad, '[data-replay-slider]').hasAttribute('disabled')], [true, false])
  await cleanup(); envLoad.unload()

  for (const [mode, expected] of [
    ['cap', 'Replay is off: only part of the Board history is loaded. Load more'],
    ['error', 'Replay is off: only part of the Board history is loaded. Retry'],
    ['empty', 'No posts to replay yet.'],
  ]) {
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts: mode === 'empty' ? [] : five }] })
    cleanups.push(() => env.unload())
    if (mode === 'error') {
      sliceFullDetail(env, 2)
      const orig = env.backend.handle
      env.backend.handle = (p, o) => { if (p.includes('/messages')) throw new Error('boom'); return orig(p, o) }
    } else if (mode === 'cap') {
      const origDetail = env.backend.detail
      env.backend.detail = (swarm, query) => {
        if (query.get('since') !== null) return { id: swarm.id, rev: swarm.rev, unchanged: true, overview: env.backend.overview(swarm), stall: { ...swarm.stall } }
        const res = origDetail(swarm, query)
        return { ...res, head_seq: 60, swarm: { ...res.swarm, head_seq: 60 }, has_more: true, messages: [{ swarm_id: 'sw1', seq: 60, author: 'coordinator', kind: 'post', text: 'p', mentions: [], mention_all: false, refs: [], created_at: 1_800_000_060 }] }
      }
      const origHandle = env.backend.handle
      env.backend.handle = (p, o) => {
        if (!p.includes('/messages')) return origHandle(p, o)
        const b = Number(new URL(p, 'http://plugin.invalid').searchParams.get('before_seq'))
        return { id: 'sw1', rev: 1, head_seq: 60, before_seq: b, limit: 1, messages: [{ swarm_id: 'sw1', seq: b - 1, author: 'coordinator', kind: 'post', text: 'p', mentions: [], mention_all: false, refs: [], created_at: 1_800_000_000 + b }], has_more: b - 1 > 1, next_before_seq: b - 1 > 1 ? b - 1 : null }
      }
    }
    const pane = await openPane(env)
    await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
    if (mode !== 'empty') await click(req(pane, '[data-replay-control="start"]'))
    assertOff(pane, expected)
    await cleanup(); env.unload()
  }
})

test('all 25 replay.* i18n keys exist in en and pt-BR with identical placeholders', () => {
  const want = [...REPLAY_KEYS].sort()
  assert.deepEqual(Object.keys(MESSAGES.en).filter((k) => k.startsWith('replay.')).sort(), want)
  assert.deepEqual(Object.keys(MESSAGES['pt-BR']).filter((k) => k.startsWith('replay.')).sort(), want)
  for (const key of REPLAY_KEYS) {
    assert.ok(MESSAGES.en[key]?.trim(), `en ${key}`)
    assert.ok(MESSAGES['pt-BR'][key]?.trim(), `pt-BR ${key}`)
    assert.deepEqual(placeholders(MESSAGES['pt-BR'][key]), placeholders(MESSAGES.en[key]), key)
  }
})
