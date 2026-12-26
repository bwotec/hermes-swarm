// Raw tab with History and swarm.json segments.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, hasButton, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const auditFixture = [
  { id: 1, swarm_id: 'sw1', at: 1_800_000_010, actor: 'lead', action: 'swarm_created', detail: { members: 2 } },
  {
    id: 2,
    swarm_id: 'sw1',
    at: 1_800_000_020,
    actor: 'lead',
    action: 'plan_revision',
    detail: { task_count: 2, thread_count: 1 },
  },
  {
    id: 3,
    swarm_id: 'sw1',
    at: 1_800_000_030,
    actor: 'impl-1',
    action: 'checkin',
    detail: { note: '<script>alert(1)</script>' },
  },
]

const walkers = (env) => env.liveIntervals().filter((timer) => timer.ms === 250).length

const assertPhrase = (text, n, words) =>
  assert.match(text, new RegExp(`(^|[^\\d])${n} ${words}(?!\\p{L})`, 'u'), `"${n} ${words}" in: ${text}`)

function isBorderless(el) {
  const b = el.style.border
  const noBox = b === '' || b === 'none' || b === '0px' || (b === 'medium' && el.style.borderStyle === 'none')
  const noSides = !el.style.borderLeft.includes('solid') && !el.style.borderRight.includes('solid')
  return noBox && noSides
}

const isHairline = (value) => /^1px solid var\(--/.test(value)

function deepestExact(root, text) {
  const matches = [...root.querySelectorAll('*')].filter((el) => textOf(el) === text)
  return matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] ?? null
}

function deepestContaining(root, needle) {
  const matches = [...root.querySelectorAll('*')].filter((el) => textOf(el).includes(needle))
  return matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] ?? null
}

function hasMonoFont(el, stopAt) {
  let cur = el
  while (cur) {
    if (cur.style.fontFamily.includes('var(--dt-font-mono)')) return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

function hasMutedColor(el, stopAt) {
  let cur = el
  while (cur) {
    if (/--ui-text-secondary|--portal-nav-ink/.test(cur.style.color)) return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

async function openSwarm({ swarm = {}, language } = {}) {
  const env = await setup({
    language,
    swarms: [
      {
        id: 'sw1',
        title: 'Ship the parser',
        members: [member('impl-1')],
        posts: [{ text: 'hello' }],
        audit: auditFixture.map((e) => ({ ...e, detail: { ...e.detail } })),
        ...swarm,
      },
    ],
  })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, pane }
}

async function openRaw(options = {}) {
  const { env, pane } = await openSwarm(options)
  env.clearCalls()
  const rawTab = pane.querySelector('[data-tab="history"]')
  assert.equal(rawTab !== null, true, 'history/raw tab button exists')
  await click(rawTab)
  await env.tick()
  return { env, pane }
}

test('the last tab in the strip is labeled Raw in both languages, keeping id history', async () => {
  for (const [language, expectedLabels] of [
    ['en', ['Overview', 'Board', 'Decisions', 'Members', 'Graph', 'Raw']],
    ['pt-BR', ['Visão geral', 'Board', 'Decisões', 'Membros', 'Grafo', 'Raw']],
  ]) {
    const { pane } = await openSwarm({ language })
    const tabs = [...pane.querySelectorAll('[role="tab"]')]
    const ids = tabs.map((tab) => tab.getAttribute('data-tab'))
    const labels = tabs.map((tab) => textOf(tab.querySelector('[data-tab-label]') ?? tab))
    assert.deepEqual(ids, ['overview', 'board', 'decisions', 'members', 'graph', 'history'], `${language}: tab ids`)
    assert.deepEqual(labels, expectedLabels, `${language}: tab labels`)
    const lastTab = tabs.at(-1)
    assert.equal(lastTab.getAttribute('data-tab'), 'history', `${language}: last tab id stays history`)
    assert.equal(textOf(lastTab), expectedLabels.at(-1), `${language}: last tab has no count`)
    await cleanup()
  }
})

test('opening Raw fetches /swarms/<id>/raw once and renders a role="group" segmented control with History active first', async () => {
  for (const [language, historyLabel] of [
    ['en', 'History'],
    ['pt-BR', 'Histórico'],
  ]) {
    const { env, pane } = await openRaw({ language })
    assert.deepEqual(
      env.paths().filter((p) => p.includes('/raw')),
      ['/swarms/sw1/raw'],
      `${language}: fetches raw export once`,
    )
    // Only the top strip is a tablist; the segmented control uses role="group" + aria-pressed buttons.
    assert.equal(pane.querySelectorAll('[role="tablist"]').length, 1, `${language}: no nested tablist`)
    const histBtn = pane.querySelector('[data-raw-segment="history"]')
    const jsonBtn = pane.querySelector('[data-raw-segment="json"]')
    assert.equal(histBtn !== null, true, `${language}: History segment button exists`)
    assert.equal(jsonBtn !== null, true, `${language}: swarm.json segment button exists`)
    assert.equal(histBtn.tagName, 'BUTTON')
    assert.equal(jsonBtn.tagName, 'BUTTON')
    assert.notEqual(histBtn.getAttribute('role'), 'tab', `${language}: segment is not role="tab"`)
    assert.notEqual(jsonBtn.getAttribute('role'), 'tab', `${language}: segment is not role="tab"`)
    const group = histBtn.closest('[role="group"]')
    assert.equal(group !== null, true, `${language}: segments live inside role="group"`)
    assert.equal(group.contains(jsonBtn), true, `${language}: both segments share the role="group"`)
    assert.equal(textOf(histBtn), historyLabel, `${language}: History segment label`)
    assert.equal(textOf(jsonBtn), 'swarm.json', `${language}: swarm.json segment label`)
    assert.equal(histBtn.getAttribute('aria-pressed'), 'true', `${language}: History starts selected`)
    assert.equal(jsonBtn.getAttribute('aria-pressed'), 'false', `${language}: swarm.json starts unselected`)
    assert.equal(pane.querySelectorAll('[data-audit-event]').length, 3, `${language}: History events shown initially`)
    assert.equal(absent(pane, '[data-raw-json]'), true, `${language}: raw JSON hidden while on History`)
    await cleanup()
  }
})

test('switching between History and swarm.json segments makes zero new GET requests', async () => {
  const { env, pane } = await openRaw()
  env.clearCalls()
  const histBtn = pane.querySelector('[data-raw-segment="history"]')
  const jsonBtn = pane.querySelector('[data-raw-segment="json"]')
  assert.equal(histBtn !== null && jsonBtn !== null, true, 'both segment buttons present')

  await click(jsonBtn)
  assert.deepEqual(env.paths(), [], 'switching to swarm.json makes no GET request')
  assert.equal(jsonBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(histBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(pane.querySelector('[data-raw-json]') !== null, true, 'raw JSON visible')
  assert.equal(absent(pane, '[data-audit-event]'), true, 'History events hidden on swarm.json')

  await click(histBtn)
  assert.deepEqual(env.paths(), [], 'switching back to History makes no GET request')
  assert.equal(histBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(jsonBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(pane.querySelectorAll('[data-audit-event]').length, 3, 'History events shown again')
  assert.equal(absent(pane, '[data-raw-json]'), true, 'raw JSON hidden again')
})

test('leaving Raw while on swarm.json and returning starts on History again', async () => {
  const { pane } = await openRaw()
  const jsonBtn = pane.querySelector('[data-raw-segment="json"]')
  assert.equal(jsonBtn !== null, true, 'swarm.json segment exists')
  await click(jsonBtn)
  assert.equal(jsonBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(pane.querySelector('[data-raw-json]') !== null, true)

  await click(pane.querySelector('[data-tab="overview"]'))
  assert.equal(absent(pane, '[data-raw-segment]'), true, 'left Raw tab')

  await click(pane.querySelector('[data-tab="history"]'))
  const histAfter = pane.querySelector('[data-raw-segment="history"]')
  const jsonAfter = pane.querySelector('[data-raw-segment="json"]')
  assert.equal(histAfter !== null && jsonAfter !== null, true, 'segments present after return')
  assert.equal(histAfter.getAttribute('aria-pressed'), 'true', 'starts on History again')
  assert.equal(jsonAfter.getAttribute('aria-pressed'), 'false', 'swarm.json is unselected again')
  assert.equal(pane.querySelectorAll('[data-audit-event]').length, 3)
  assert.equal(absent(pane, '[data-raw-json]'), true)
})

test('History segment renders newest-first borderless hairline rows, monospace action, @actor, time, safe muted monospace detail, and Refresh', async () => {
  const { env, pane } = await openRaw()
  const rows = [...pane.querySelectorAll('[data-audit-event]')]
  assert.deepEqual(
    rows.map((row) => row.getAttribute('data-audit-event')),
    ['3', '2', '1'],
    'audit events newest first',
  )

  for (const row of rows) {
    assert.equal(isBorderless(row), true, `row ${row.getAttribute('data-audit-event')}: borderless (no box border)`)
    assert.equal(
      row.style.background === '' || row.style.background === 'transparent',
      true,
      `row ${row.getAttribute('data-audit-event')}: no card fill`,
    )
  }
  // Adjacent rows are separated by a 1px hairline using a host CSS variable.
  for (let i = 0; i < rows.length - 1; i += 1) {
    const separated = isHairline(rows[i].style.borderBottom) || isHairline(rows[i + 1].style.borderTop)
    assert.equal(separated, true, `hairline divider between row ${i} and row ${i + 1}`)
  }

  const newest = rows[0]
  const actionEl = deepestExact(newest, 'checkin')
  assert.equal(actionEl !== null, true, 'action text rendered')
  assert.equal(hasMonoFont(actionEl, newest), true, 'action uses var(--dt-font-mono)')
  assert.match(textOf(newest), /@impl-1/, 'actor handle shown')
  assert.match(textOf(newest), /\d{1,2}:\d{2}/, 'formatted time shown')

  // Detail is muted monospace text and never interpreted as HTML.
  const detailEl = deepestContaining(newest, '<script>alert(1)</script>')
  assert.equal(detailEl !== null, true, 'detail payload rendered as text')
  assert.equal(hasMonoFont(detailEl, newest), true, 'detail uses var(--dt-font-mono)')
  assert.equal(hasMutedColor(detailEl, newest), true, 'detail uses muted theme ink')
  assert.equal(absent(pane, 'script'), true, 'no script element injected')

  // Refresh fetches /swarms/<id>/raw again and updates the list.
  env.backend.swarm('sw1').audit.push({
    id: 4,
    swarm_id: 'sw1',
    at: 1_800_000_040,
    actor: 'lead',
    action: 'swarm_closed',
    detail: {},
  })
  env.clearCalls()
  await click(button(pane, 'Refresh'))
  assert.deepEqual(env.paths(), ['/swarms/sw1/raw'])
  const updatedIds = [...pane.querySelectorAll('[data-audit-event]')].map((r) => r.getAttribute('data-audit-event'))
  assert.deepEqual(updatedIds, ['4', '3', '2', '1'])
})

test('History segment Refresh button and empty state are localized in pt-BR', async () => {
  const { env, pane } = await openRaw({ language: 'pt-BR', swarm: { audit: [] } })
  assert.match(textOf(pane), /Nenhum evento no Histórico ainda/)
  assert.equal(hasButton(pane, 'Atualizar'), true, 'pt-BR Refresh button')
  env.backend.swarm('sw1').audit.push({
    id: 1,
    swarm_id: 'sw1',
    at: 1_800_000_010,
    actor: 'lead',
    action: 'swarm_created',
    detail: {},
  })
  env.clearCalls()
  await click(button(pane, 'Atualizar'))
  assert.deepEqual(env.paths(), ['/swarms/sw1/raw'])
  assert.equal(pane.querySelectorAll('[data-audit-event]').length, 1)
})

test('swarm.json segment renders read-only wrapping pre, exact Copy JSON, UTF-8 byte size, line count, and no file path', async () => {
  // Multi-byte UTF-8 characters keep total size < 1000 bytes so UTF-8 byte count differs from .length
  // without rounding to KB.
  const utf8Swarm = {
    id: 'sw1',
    title: 'Ação 🐜',
    goal: 'Verificação da colônia 🐜🐜🐜🐜🐜🐜🐜🐜🐜🐜',
    members: [],
    posts: [],
    audit: [],
  }
  for (const [language, copyLabel, linePlural] of [
    ['en', 'Copy JSON (private)', 'lines'],
    ['pt-BR', 'Copiar JSON (privado)', 'linhas'],
  ]) {
    const { env, pane } = await openRaw({ language, swarm: utf8Swarm })
    const jsonBtn = pane.querySelector('[data-raw-segment="json"]')
    assert.equal(jsonBtn !== null, true, `${language}: swarm.json segment exists`)
    await click(jsonBtn)

    const pres = [...pane.querySelectorAll('[data-raw-json]')]
    assert.equal(pres.length, 3, `${language}: one pre[data-raw-json] for each section`)
    assert.equal(pane.querySelectorAll('textarea, input').length, 0, `${language}: read-only (no inputs)`)
    for (const pre of pres) {
      assert.equal(pre.tagName, 'PRE')
      assert.equal(pre.style.whiteSpace, 'pre-wrap', `${language}: wraps preserving whitespace`)
      assert.equal(pre.style.overflowWrap, 'anywhere', `${language}: breaks long lines`)
    }

    const whole = env.backend.handle('/swarms/sw1/raw')
    assert.deepEqual(Object.assign({}, ...pres.map((pre) => JSON.parse(pre.textContent))), whole, `${language}: full raw export`)
    const text = JSON.stringify(whole, null, 2)

    // Exact string equality on clipboard.
    await click(button(pane, copyLabel))
    assert.equal(env.fake.clipboard.length, 1, `${language}: copied once`)
    assert.equal(env.fake.clipboard[0], text, `${language}: clipboard text is the whole export, indented`)

    // Meta shows UTF-8 byte size (NOT string .length) and exact \n-split line count.
    const meta = pane.querySelector('[data-raw-meta]')
    assert.equal(meta !== null, true, `${language}: [data-raw-meta] present`)
    const metaText = textOf(meta)
    const utf8Bytes = Buffer.byteLength(text, 'utf8')
    const lineCount = text.split('\n').length
    assert.ok(utf8Bytes > text.length && utf8Bytes < 1000, `fixture guarantees UTF-8 bytes (${utf8Bytes}) > length (${text.length}) and < 1000`)
    assert.ok(lineCount > 1, 'multi-line export')
    assert.match(
      metaText,
      new RegExp(`(^|[^\\d])${utf8Bytes}\\s*(?:B|bytes?)(?!\\p{L})`, 'iu'),
      `${language}: shows UTF-8 byte size ${utf8Bytes}, got: ${metaText}`,
    )
    assert.doesNotMatch(
      metaText,
      new RegExp(`(^|[^\\d])${text.length}\\s*(?:B|bytes?)(?!\\p{L})`, 'iu'),
      `${language}: must not show UTF-16 .length ${text.length}`,
    )
    assertPhrase(metaText, lineCount, linePlural)

    // No file path anywhere in the pane.
    const paneText = textOf(pane)
    assert.doesNotMatch(paneText, /\/swarms\//, `${language}: no API route path shown`)
    assert.doesNotMatch(paneText, /\.hermes/, `${language}: no .hermes path shown`)
    assert.doesNotMatch(paneText, /swarm-board\//, `${language}: no repo/plugin path shown`)

    await cleanup()
  }
})

test('swarm.json segment uses singular line count (1 line / 1 linha) when export is one line', async () => {
  for (const [language, singularWord] of [
    ['en', 'line'],
    ['pt-BR', 'linha'],
  ]) {
    const { env, pane } = await openSwarm({ language })
    const origHandle = env.backend.handle
    env.backend.handle = (requestPath, opts) => {
      if (requestPath === '/swarms/sw1/raw') return {}
      return origHandle(requestPath, opts)
    }
    await click(pane.querySelector('[data-tab="history"]'))
    await env.tick()
    const jsonBtn = pane.querySelector('[data-raw-segment="json"]')
    assert.equal(jsonBtn !== null, true, `${language}: swarm.json segment exists`)
    await click(jsonBtn)

    const pre = pane.querySelector('[data-raw-json]')
    assert.equal(pre !== null, true)
    assert.equal(pre.textContent, '{}')
    const meta = pane.querySelector('[data-raw-meta]')
    assert.equal(meta !== null, true, `${language}: [data-raw-meta] present`)
    const metaText = textOf(meta)
    assert.match(metaText, /(^|[^\d])2\s*(?:B|bytes?)(?!\p{L})/iu, `${language}: 2 bytes for "{}"`)
    assertPhrase(metaText, 1, singularWord)
    await cleanup()
  }
})

test('a failed raw export shows role="alert" and renders no segments, no audit events, and no raw JSON', async () => {
  const { env, pane } = await openSwarm()
  env.backend.failNext = Object.assign(new Error('503: {"detail":{"code":"db_unavailable","message":"locked"}}'), {
    status: 503,
  })
  await click(pane.querySelector('[data-tab="history"]'))

  const alert = pane.querySelector('[role="alert"]')
  assert.equal(alert !== null, true, 'error alert is rendered')
  assert.match(textOf(alert), /busy or unavailable/)
  assert.equal(absent(pane, '[data-raw-segment]'), true, 'no segmented control on error')
  assert.equal(absent(pane, '[data-audit-event]'), true, 'no audit events on error')
  assert.equal(absent(pane, '[data-raw-json]'), true, 'no raw JSON on error')
})

test('viewing Raw and switching segments starts zero ant animation timers', async () => {
  const { env, pane } = await openSwarm({
    swarm: {
      members: [member('coordinator', { role: 'coordinator', status: 'working' }), member('impl-1', { status: 'working' })],
    },
  })
  // Overview runs the ant ticker for working Members; switching to Raw must stop it.
  await click(pane.querySelector('[data-tab="history"]'))
  await env.tick()
  assert.equal(walkers(env), 0, 'zero ant tickers on Raw History segment')
  const liveCount = env.liveIntervals().length

  const jsonBtn = pane.querySelector('[data-raw-segment="json"]')
  const histBtn = pane.querySelector('[data-raw-segment="history"]')
  assert.equal(jsonBtn !== null && histBtn !== null, true, 'segment buttons exist')

  await click(jsonBtn)
  assert.equal(walkers(env), 0, 'zero ant tickers on swarm.json segment')
  assert.equal(env.liveIntervals().length, liveCount, 'live interval count unchanged on swarm.json')

  await click(histBtn)
  assert.equal(walkers(env), 0, 'zero ant tickers back on History segment')
  assert.equal(env.liveIntervals().length, liveCount, 'live interval count unchanged back on History')
})
