// Swarm list rows (borderless, queen mark, meta line, right-side state,
// closed heading with count, attention cues) and the empty state with inline SVG anthill.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, hasButton, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const stalledSpec = {
  stalled: true,
  reason: 'idle_unfinished_work',
  idle_seconds: 1560,
  threshold_seconds: 600,
  last_activity_at: 1,
}

const walkers = (env) => env.liveIntervals().filter((timer) => timer.ms === 250).length

const assertPhrase = (text, n, words) =>
  assert.match(text, new RegExp(`(^|[^\\d])${n} ${words}(?!\\p{L})`, 'u'), `"${n} ${words}" in: ${text}`)

function isBorderless(el) {
  const b = el.style.border
  const noBox = b === '' || b === 'none' || b === '0px' || (b === 'medium' && el.style.borderStyle === 'none')
  const noSides = !el.style.borderLeft.includes('solid') && !el.style.borderRight.includes('solid')
  return noBox && noSides
}

function deepestExact(root, text) {
  const matches = [...root.querySelectorAll('*')].filter((el) => textOf(el) === text)
  return matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] ?? null
}

function deepestContaining(root, needle) {
  const matches = [...root.querySelectorAll('*')].filter((el) => textOf(el).includes(needle))
  return matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] ?? null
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

function assertLoud(el, what) {
  assert.equal(el !== null, true, `${what}: [data-needs-you] exists`)
  assert.equal(el.style.background, ATTENTION, `${what}: attention token fill`)
  assert.equal(el.style.color, 'var(--ui-bg-chrome)', `${what}: surface ink on fill`)
  assert.equal(el.style.fontWeight, '600', `${what}: bold weight`)
}

/** Setup and open the list pane, applying per-Swarm timestamps before the first fetch. */
async function openList({ language, swarms = [], updatedAt = {}, times = {} } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const env = await setup({ language, swarms })
  for (const spec of swarms) {
    const swarm = env.backend.swarm(spec.id)
    swarm.updated_at = updatedAt[spec.id] ?? now - 5 * 60
    if (times[spec.id]) Object.assign(swarm, times[spec.id])
  }
  const pane = await openPane(env)
  return { env, pane, now }
}

test('Swarm list renders slim borderless transparent rows instead of bordered cards', async () => {
  const { pane } = await openList({
    swarms: [
      { id: 'sw-live', title: 'Checkout refactor', members: [member('impl-1')], posts: [{ text: 'started' }] },
      { id: 'sw-done', title: 'Catalog migration', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] },
      { id: 'sw-abandoned', title: 'Old spike', state: 'abandoned', members: [] },
    ],
  })
  for (const id of ['sw-live', 'sw-done', 'sw-abandoned']) {
    const row = pane.querySelector(`[data-swarm-row="${id}"]`)
    assert.equal(row !== null, true, `row ${id} rendered`)
    assert.equal(isBorderless(row), true, `row ${id}: borderless (no card box border)`)
    assert.equal(row.style.background, 'transparent', `row ${id}: transparent background`)
  }
})

test('each row shows a small still queen mark (no worker ants), bold title on active, and muted meta line', async () => {
  const { pane } = await openList({
    swarms: [
      {
        id: 'sw1',
        title: 'Checkout refactor',
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('impl-1', { status: 'working' }),
          member('impl-2', { status: 'working' }),
        ],
        posts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }],
      },
      {
        id: 'sw2',
        title: 'Catalog migration',
        state: 'closed',
        members: [member('impl-1', { run_state: 'stopped', status: 'done' })],
        posts: [{ text: 'done' }],
      },
    ],
  })

  for (const id of ['sw1', 'sw2']) {
    const row = pane.querySelector(`[data-swarm-row="${id}"]`)
    assert.equal(row !== null, true, `row ${id} exists`)
    const ants = [...row.querySelectorAll('[data-ant]')]
    assert.equal(ants.length, 1, `row ${id}: exactly one ant (queen mark only, no worker ants)`)
    assert.equal(absent(row, '[data-ant^="hue-"]'), true, `row ${id}: no worker ants on list rows`)
    assert.equal(ants[0].getAttribute('data-ant'), 'queen', `row ${id}: queen mark`)
    assert.equal(ants[0].getAttribute('data-ant-pose'), 'still', `row ${id}: still pose`)
    assert.equal(ants[0].getAttribute('aria-hidden'), 'true', `row ${id}: decorative mark`)
    assert.equal(ants[0].querySelector('svg') !== null, true, `row ${id}: queen renders svg`)
    const tileWidth = parseInt(ants[0].style.width, 10)
    assert.ok(Number.isFinite(tileWidth) && tileWidth > 0 && tileWidth < 50, `row ${id}: small queen mark (${ants[0].style.width})`)
  }

  const activeRow = pane.querySelector('[data-swarm-row="sw1"]')
  const titleEl = deepestExact(activeRow, 'Checkout refactor')
  assert.equal(titleEl !== null, true, 'active Swarm title present')
  assert.equal(titleEl.style.fontWeight, '600', 'active Swarm title is bold (600)')

  const meta = activeRow.querySelector('[data-row-meta]')
  assert.equal(meta !== null, true, 'meta line rendered with [data-row-meta]')
  assert.equal(hasMutedColor(meta, activeRow), true, 'meta line uses muted ink')
  const parts = textOf(meta).split('·').map((part) => part.trim())
  assert.equal(parts.length, 2, `meta line has 2 dot-separated parts: ${textOf(meta)}`)
  assertPhrase(parts[0], 2, 'members')
  assertPhrase(parts[1], 3, 'posts')
  assert.equal(activeRow.querySelector('[data-row-times]') !== null, true, 'times line rendered with [data-row-times]')
})

test('row meta line handles singular and plural counts for members and posts in en and pt-BR', async () => {
  const cases = [
    { language: 'en', memberOne: 'member', memberMany: 'members', postOne: 'post', postMany: 'posts' },
    { language: 'pt-BR', memberOne: 'membro', memberMany: 'membros', postOne: 'post', postMany: 'posts' },
  ]
  for (const { language, memberOne, memberMany, postOne, postMany } of cases) {
    const { pane } = await openList({
      language,
      swarms: [
        { id: 'sw-zero', title: 'Zero work', members: [member('coordinator', { role: 'coordinator' })], posts: [] },
        { id: 'sw-one', title: 'Solo task', members: [member('coordinator', { role: 'coordinator' }), member('impl-1')], posts: [{ text: 'hi' }] },
        { id: 'sw-many', title: 'Team work', members: [member('impl-1'), member('impl-2')], posts: [{ text: 'a' }, { text: 'b' }] },
      ],
    })
    const metaZero = pane.querySelector('[data-swarm-row="sw-zero"] [data-row-meta]')
    const metaOne = pane.querySelector('[data-swarm-row="sw-one"] [data-row-meta]')
    const metaMany = pane.querySelector('[data-swarm-row="sw-many"] [data-row-meta]')
    assert.equal(metaZero !== null && metaOne !== null && metaMany !== null, true, `${language}: [data-row-meta] on every row`)

    assertPhrase(textOf(metaZero), 0, memberMany)
    assertPhrase(textOf(metaZero), 0, postMany)
    assertPhrase(textOf(metaOne), 1, memberOne)
    assertPhrase(textOf(metaOne), 1, postOne)
    assertPhrase(textOf(metaMany), 2, memberMany)
    assertPhrase(textOf(metaMany), 2, postMany)
    await cleanup()
  }
})

test('rows show start/end from created_at/closed_at, never updated_at, in en and pt-BR', async () => {
  const created = 1_800_000_000
  const closed = created + 47 * 60
  const staleUpdated = created + 86_400
  const cases = [
    {
      id: 'sw-open',
      title: 'Open work',
      state: 'active',
      closedAt: null,
      expected: { en: 'started 5:00 AM · active 10:00', 'pt-BR': 'iniciado 05:00 · ativo 10:00' },
    },
    {
      id: 'sw-done',
      title: 'Closed work',
      state: 'closed',
      closedAt: closed,
      expected: { en: '5:00 AM–5:47 AM · 47 min 00 s', 'pt-BR': '05:00–05:47 · 47 min 00 s' },
    },
  ]

  for (const language of ['en', 'pt-BR']) {
    const { env, pane } = await openList({
      language,
      swarms: cases.map(({ id, title, state }) => ({
        id,
        title,
        state,
        members: [member('impl-1', state === 'closed' ? { run_state: 'stopped', status: 'done' } : {})],
      })),
      times: Object.fromEntries(
        cases.map(({ id, closedAt }) => [id, { created_at: created, closed_at: closedAt, updated_at: staleUpdated }]),
      ),
    })

    for (const { id, expected } of cases) {
      const times = pane.querySelector(`[data-swarm-row="${id}"] [data-row-times]`)
      assert.equal(times !== null, true, `${language} ${id}: [data-row-times] present`)
      assert.equal(textOf(times), expected[language], `${language} ${id}: start/end from created_at and closed_at`)
      const row = pane.querySelector(`[data-swarm-row="${id}"]`)
      const meta = row.querySelector('[data-row-meta]')
      assert.equal(textOf(meta).split('·').length, 2, `${language} ${id}: meta line carries no date`)
      assert.equal(
        textOf(row).includes(language === 'en' ? '1/16/27' : '16/01/2027'),
        false,
        `${language} ${id}: updated_at date never shown`,
      )
    }

    assert.deepEqual(
      env.liveIntervals().map((timer) => timer.ms).sort((a, b) => a - b),
      [1000, 1500],
      `${language}: shared clock plus polling interval`,
    )
    await cleanup()
  }
})

test('right-side state shows accent dot + running count for active running Swarms, else the localized state word', async () => {
  const locales = [
    { language: 'en', running: '2 running', active: 'Active', closed: 'Closed', abandoned: 'Abandoned' },
    { language: 'pt-BR', running: '2 em execução', active: 'Ativo', closed: 'Encerrado', abandoned: 'Abandonado' },
  ]
  for (const { language, running, active, closed, abandoned } of locales) {
    const { pane } = await openList({
      language,
      swarms: [
        { id: 'sw-run', title: 'Running work', members: [member('impl-1'), member('impl-2')] },
        { id: 'sw-idle', title: 'Idle active', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] },
        { id: 'sw-closed', title: 'Closed work', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] },
        { id: 'sw-abandoned', title: 'Abandoned work', state: 'abandoned', members: [] },
      ],
    })

    const runState = pane.querySelector('[data-swarm-row="sw-run"] [data-row-state]')
    assert.equal(runState !== null, true, `${language}: [data-row-state] on running Swarm`)
    assert.equal(textOf(runState), running, `${language}: running count text`)
    const dot = runState.querySelector('[aria-hidden="true"]')
    assert.equal(dot !== null, true, `${language}: running state shows decorative dot`)
    assert.equal(dot.style.borderRadius, '50%', `${language}: dot is circular`)
    const inAccent =
      /--ui-accent/.test(runState.style.color) ||
      [...runState.querySelectorAll('*')].some((el) => /--ui-accent/.test(el.style.color))
    assert.equal(inAccent, true, `${language}: running state uses var(--ui-accent) ink`)
    const dotAccent = /--ui-accent/.test(dot.style.background) || (dot.style.background === 'currentColor' && inAccent)
    assert.equal(dotAccent, true, `${language}: dot uses var(--ui-accent)`)

    const idleState = pane.querySelector('[data-swarm-row="sw-idle"] [data-row-state]')
    assert.equal(idleState !== null, true, `${language}: [data-row-state] on active 0-running Swarm`)
    assert.equal(textOf(idleState), active, `${language}: active with 0 running says Active/Ativo`)
    assert.equal(absent(idleState, '[aria-hidden="true"]'), true, `${language}: no running dot when 0 running`)

    const closedState = pane.querySelector('[data-swarm-row="sw-closed"] [data-row-state]')
    assert.equal(closedState !== null, true, `${language}: [data-row-state] on closed Swarm`)
    assert.equal(textOf(closedState), closed)

    const abandonedState = pane.querySelector('[data-swarm-row="sw-abandoned"] [data-row-state]')
    assert.equal(abandonedState !== null, true, `${language}: [data-row-state] on abandoned Swarm`)
    assert.equal(textOf(abandonedState), abandoned)

    await cleanup()
  }
})

test('active Swarms come first; non-active follow under an uppercase heading with count, visibly quieter; omitted when all are active', async () => {
  for (const [language, expectedHeading] of [
    ['en', 'Closed 2'],
    ['pt-BR', 'Encerrados 2'],
  ]) {
    const { pane } = await openList({
      language,
      swarms: [
        { id: 'sw-old', title: 'Catalog migration', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] },
        { id: 'sw-a', title: 'Checkout refactor', members: [member('impl-1')] },
        { id: 'sw-gone', title: 'Old spike', state: 'abandoned', members: [] },
        { id: 'sw-b', title: 'Search indexing', members: [member('impl-1')] },
      ],
    })
    const ids = [...pane.querySelectorAll('[data-swarm-row]')].map((row) => row.getAttribute('data-swarm-row'))
    assert.deepEqual(ids.slice(0, 2), ['sw-a', 'sw-b'], `${language}: active Swarms first`)
    assert.deepEqual(ids.slice(2), ['sw-old', 'sw-gone'], `${language}: closed and abandoned follow`)

    const heading = pane.querySelector('[data-closed-heading]')
    assert.equal(heading !== null, true, `${language}: [data-closed-heading] rendered`)
    assert.equal(textOf(heading), expectedHeading, `${language}: closed heading includes count`)
    assert.equal(heading.style.textTransform, 'uppercase', `${language}: closed heading is uppercase`)
    assert.equal(hasMutedColor(heading, pane), true, `${language}: closed heading uses muted ink`)

    const activeRow = pane.querySelector('[data-swarm-row="sw-b"]')
    const closedRow = pane.querySelector('[data-swarm-row="sw-old"]')
    assert.ok(activeRow.compareDocumentPosition(heading) & 4, `${language}: active rows precede heading`)
    assert.ok(heading.compareDocumentPosition(closedRow) & 4, `${language}: closed rows follow heading`)
    assert.equal(closedRow.style.color, 'var(--ui-text-secondary)', `${language}: closed rows visibly quieter`)
    assert.notEqual(closedRow.style.color, activeRow.style.color, `${language}: closed ink differs from active ink`)
    await cleanup()
  }

  // No closed heading when all Swarms are active.
  const { pane } = await openList({
    swarms: [{ id: 'sw-only', title: 'Only active', members: [member('impl-1')] }],
  })
  assert.equal(absent(pane, '[data-closed-heading]'), true, 'no closed heading when all Swarms are active')
})

test('Needs attention uses the neutral cue for active stalled or needs-attention Swarms, Needs you uses S.loud only for needs_you: true, and neither appears on closed/abandoned Swarms', async () => {
  for (const [language, label, youLabel] of [
    ['en', 'Needs attention', 'Needs you'],
    ['pt-BR', 'Precisa de atenção', 'Precisa de você'],
  ]) {
    const { pane } = await openList({
      language,
      swarms: [
        { id: 'sw-ok', title: 'Healthy active', members: [member('impl-1', { status: 'working' })] },
        { id: 'sw-stalled', title: 'Stalled active', members: [member('impl-1', { status: 'idle', run_state: 'stopped' })], stall: stalledSpec },
        { id: 'sw-attn', title: 'Attention active', members: [member('impl-1', { status: 'needs_attention', run_state: 'stopped' })] },
        {
          id: 'sw-needs-you',
          title: 'Human action active',
          members: [member('impl-1', { status: 'idle', run_state: 'stopped' })],
          stall: { ...stalledSpec, reason: 'no_activity', next_actor: 'coordinator', needs_you: true },
        },
        {
          id: 'sw-closed-urgent',
          title: 'Closed with flags',
          state: 'closed',
          members: [member('impl-1', { status: 'needs_attention', run_state: 'stopped' })],
          stall: stalledSpec,
        },
        {
          id: 'sw-abandoned-urgent',
          title: 'Abandoned with flags',
          state: 'abandoned',
          members: [member('impl-1', { status: 'needs_attention', run_state: 'stopped' })],
          stall: stalledSpec,
        },
      ],
    })

    const assertNeutral = (el, what) => {
      assert.equal(el !== null, true, `${what}: [data-needs-attention] exists`)
      assert.notEqual(el.style.background, ATTENTION, `${what}: no attention fill`)
      assert.equal(el.style.border.includes(ATTENTION) || el.style.borderColor === ATTENTION, true, `${what}: attention outline`)
    }

    const stalledMark = pane.querySelector('[data-swarm-row="sw-stalled"] [data-needs-attention]')
    assertNeutral(stalledMark, `${language}: active stalled`)
    assert.equal(textOf(stalledMark), label, `${language}: active stalled text label`)

    const attnMark = pane.querySelector('[data-swarm-row="sw-attn"] [data-needs-attention]')
    assertNeutral(attnMark, `${language}: active needs_attention`)
    assert.equal(textOf(attnMark), label, `${language}: active needs_attention text label`)

    const youMark = pane.querySelector('[data-swarm-row="sw-needs-you"] [data-needs-you]')
    assertLoud(youMark, `${language}: active needs_you`)
    assert.equal(textOf(youMark), youLabel, `${language}: active needs_you text label`)

    const okRow = pane.querySelector('[data-swarm-row="sw-ok"]')
    const closedUrgentRow = pane.querySelector('[data-swarm-row="sw-closed-urgent"]')
    const abandonedUrgentRow = pane.querySelector('[data-swarm-row="sw-abandoned-urgent"]')
    assert.equal(okRow !== null && closedUrgentRow !== null && abandonedUrgentRow !== null, true, `${language}: non-urgent and ended rows rendered`)
    for (const [row, desc] of [
      [okRow, 'healthy active has no cue'],
      [closedUrgentRow, 'closed Swarm never shows an attention cue'],
      [abandonedUrgentRow, 'abandoned Swarm never shows an attention cue'],
    ]) {
      assert.equal(absent(row, '[data-needs-you]'), true, `${language}: ${desc} ([data-needs-you])`)
      assert.equal(absent(row, '[data-needs-attention]'), true, `${language}: ${desc} ([data-needs-attention])`)
    }
    await cleanup()
  }
})

test('picking a row opens that Swarm and clicking the Swarms crumb returns to the list', async () => {
  const { env, pane } = await openList({
    swarms: [{ id: 'sw1', title: 'Checkout refactor', members: [member('impl-1')] }],
  })
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  assert.equal(textOf(pane.querySelector('[data-crumbs]')), 'Swarms / Checkout refactor')
  assert.equal(pane.querySelector('[role="tablist"]') !== null, true, 'Swarm view tab strip opened')

  await click(button(pane, 'Swarms'))
  assert.equal(pane.querySelector('[data-swarm-row="sw1"]') !== null, true, 'returned to Swarm list')
  assert.equal(absent(pane, '[role="tablist"]'), true, 'Swarm view closed')
})

test('empty state shows empty-state scene, title, body, quiet waiting line, and Draft a Swarm in chat starter', async () => {
  const locales = [
    {
      language: 'en',
      title: 'No Swarms in this profile yet',
      body: 'Describe a goal in chat. Its board and team will appear here.',
      waiting: 'Waiting for a Swarm',
      start: 'Draft a Swarm in chat',
      copiedNotice: /Copied to the clipboard/,
    },
    {
      language: 'pt-BR',
      title: 'Ainda não há Swarms neste perfil',
      body: 'Descreva um objetivo no chat. O board e a equipe aparecem aqui.',
      waiting: 'Aguardando um Swarm',
      start: 'Rascunhar um Swarm no chat',
      copiedNotice: /Copiado para a área de transferência/,
    },
  ]

  for (const { language, title, body, waiting, start, copiedNotice } of locales) {
    const { env, pane } = await openList({ language, swarms: [] })
    assert.equal(pane.querySelectorAll('input, textarea, select, form').length, 0, `${language}: zero setup form controls`)

    const scenes = [...pane.querySelectorAll('img[data-empty-scene]')]
    assert.equal(scenes.length, 1, `${language}: one img[data-empty-scene] rendered`)
    const scene = scenes[0]
    assert.equal(
      ['H1', 'H2', 'H3'].includes(scene.getAttribute('data-empty-scene')),
      true,
      `${language}: data-empty-scene is H1, H2, or H3`,
    )
    assert.ok((scene.getAttribute('alt') ?? '').trim().length > 0, `${language}: scene has non-empty alt`)
    assert.equal(scene.closest('[aria-hidden]') === null, true, `${language}: scene has no aria-hidden`)
    assert.equal(absent(pane, '[data-anthill]'), true, `${language}: no [data-anthill]`)

    const paneText = textOf(pane)
    assert.ok(paneText.includes(title), `${language}: existing empty title`)
    assert.ok(paneText.includes(body), `${language}: existing empty body`)
    const waitingEl = deepestContaining(pane, waiting)
    assert.equal(waitingEl !== null, true, `${language}: quiet waiting line "${waiting}" present`)
    assert.equal(hasMutedColor(waitingEl, pane), true, `${language}: waiting line uses quiet muted ink`)
    assert.equal(hasButton(pane, start), true, `${language}: Draft a Swarm in chat button present`)

    // Clicking Draft a Swarm in chat prefills the composer without sending.
    await click(button(pane, start))
    assert.equal(env.fake.composerInserts.length, 1, `${language}: inserted starter prompt into composer`)
    assert.match(env.fake.composerInserts[0].text, /swarm-board:coordinator/)
    assert.equal(env.fake.submits.length, 0, `${language}: never auto-sends`)
    assert.equal(env.calls.every((c) => !c.opts || !c.opts.method), true, `${language}: no write REST calls`)

    // Fallback to clipboard when composer refuses.
    env.fake.composerAccepts = false
    await click(button(pane, start))
    assert.equal(env.fake.clipboard.length, 1, `${language}: clipboard fallback`)
    assert.match(env.fake.clipboard[0], /swarm-board:coordinator/)
    assert.match(textOf(pane), copiedNotice, `${language}: clipboard fallback notice`)

    await cleanup()
  }
})

test('zero ant animation timers start on the Swarm list or empty state', async () => {
  // Active Swarm with running workers on the list: queen mark is still, so zero 250ms ant tickers.
  const list = await openList({
    swarms: [
      {
        id: 'sw1',
        title: 'Running Swarm',
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('impl-1', { status: 'working', run_state: 'running' }),
        ],
      },
    ],
  })
  assert.equal(walkers(list.env), 0, 'zero 250ms ant ticker intervals on Swarm list')
  assert.deepEqual(
    list.env.liveIntervals().map((timer) => timer.ms).sort((a, b) => a - b),
    [1000, 1500],
    'one shared timer clock plus the polling interval on Swarm list',
  )
  await cleanup()

  // Empty state: zero 250ms ant tickers.
  const empty = await openList({ swarms: [] })
  assert.equal(walkers(empty.env), 0, 'zero 250ms ant ticker intervals on empty state')
  assert.equal(empty.env.liveIntervals().length, 1, 'only the single polling interval is live on empty state')
})
