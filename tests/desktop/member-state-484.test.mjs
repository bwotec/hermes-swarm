// The Members tab reads the projected `state`: one wording per state (en and pt-BR), one mark per ant
// (`?` waiting, grey-ring ✓ awaiting a verdict, green ✓ accepted or done, `!` must act, outline body
// when not started, half colour once delivered), the Lead row's tally of waits, and a payload without
// `state` that renders exactly as before.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, cleanup, click, member, memberRow, openMembers, textOf } from './harness.mjs'
import { legacyMembers, legacyRuns, stateMembers, statePosts, stateRuns } from './member-state-484-fixture.mjs'
import { DESKTOP_THEME_DATA, compositeOver, contrastRatio, resolveCssColor, withDesktopTheme } from './theme-contrast.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { antMarkTone, antPose, resolveMemberState, translate } = plugin

afterEach(cleanup)

const tOf = (language) => (key, vars) => translate(language, key, vars)

/** The Members tab of `Ship` holding the every-state roster. */
const statesTab = (language = 'en', extra = {}) =>
  openMembers({ language, swarm: { members: stateMembers, runs: stateRuns, posts: statePosts, ...extra } })

const statusText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-control="status"]'))

/** Every mark drawn on one row's ant: the corner discs plus a tile status dot. */
function marksOf(pane, name) {
  const ant = memberRow(pane, name)?.querySelector('[data-ant]')
  if (!ant) return { kinds: [], dots: 0, body: null }
  const kinds = [...ant.querySelectorAll('svg[data-ant-mark], svg[data-ant-done-mark], svg[data-ant-closed-mark]')].map(
    (svg) => svg.getAttribute('data-ant-mark') ?? (svg.hasAttribute('data-ant-closed-mark') ? 'closed' : 'done'),
  )
  const dots = [...ant.parentElement.children].filter(
    (child) => child !== ant && child.getAttribute('aria-hidden') === 'true' && child.style.borderRadius === '50%',
  ).length
  return { kinds, dots, body: ant.getAttribute('data-ant-body') }
}

const WORDS = {
  en: {
    'coder-1': 'Working',
    'coder-2': 'Waiting on @reviewer-1',
    'coder-3': 'Delivered · awaiting verdict from @reviewer-1',
    'coder-4': "Delivered · awaiting the Lead's verdict",
    'coder-5': 'Delivered · Run still open',
    'coder-6': 'Accepted · #12',
    'reviewer-1': 'Done',
    'coder-7': 'Must act · REJECT #14',
    'coder-8': 'Must act · stopped without [done]',
    'coder-9': 'Must act · no activity for 30 min',
    'coder-10': 'Must act · unread Mentions',
    'coder-11': 'Must act · not dispatched',
    'coder-12': 'Not started',
    'coder-13': 'Retired',
  },
  'pt-BR': {
    'coder-1': 'Trabalhando',
    'coder-2': 'Aguardando @reviewer-1',
    'coder-3': 'Entregue · aguardando veredito de @reviewer-1',
    'coder-4': 'Entregue · aguardando o veredito do Lead',
    'coder-5': 'Entregue · Run ainda aberto',
    'coder-6': 'Aceito · #12',
    'reviewer-1': 'Concluído',
    'coder-7': 'Precisa agir · REJECT #14',
    'coder-8': 'Precisa agir · parou sem [done]',
    'coder-9': 'Precisa agir · sem atividade há 30 min',
    'coder-10': 'Precisa agir · Menções não lidas',
    'coder-11': 'Precisa agir · não despachado',
    'coder-12': 'Não iniciado',
    'coder-13': 'Encerrado',
  },
}

const MARKS = {
  'coder-1': { kinds: [], body: null },
  'coder-2': { kinds: ['question'], body: null },
  'coder-3': { kinds: ['pending'], body: 'half' },
  'coder-4': { kinds: ['pending'], body: 'half' },
  'coder-5': { kinds: ['pending'], body: 'half' },
  'coder-6': { kinds: ['done'], body: 'half' },
  'reviewer-1': { kinds: ['done'], body: 'half' },
  'coder-7': { kinds: ['must_act'], body: null },
  'coder-8': { kinds: ['must_act'], body: null },
  'coder-9': { kinds: ['must_act'], body: null },
  'coder-10': { kinds: ['must_act'], body: null },
  'coder-11': { kinds: ['must_act'], body: null },
  'coder-12': { kinds: [], body: 'outline' },
}

const POSES = {
  'coder-1': 'working',
  'coder-2': 'still',
  'coder-3': 'still',
  'coder-6': 'still',
  'reviewer-1': 'still',
  'coder-7': 'resting',
  'coder-12': 'still',
  'coder-13': 'retired',
}

for (const language of ['en', 'pt-BR']) {
  test(`resolveMemberState words every projected state from the row (${language})`, () => {
    const t = tOf(language)
    const got = Object.fromEntries(
      stateMembers
        .filter((m) => m.name in WORDS[language])
        .map((m) => [m.name, resolveMemberState(m, m, t, { stallSeconds: 600 }).text]),
    )
    assert.deepEqual(got, WORDS[language])
  })

  test(`the Members tab shows each state's words in its row (${language})`, async () => {
    const { pane } = await statesTab(language)
    await click(pane.querySelector('[data-member-group="retired"] button'))
    const got = Object.fromEntries(Object.keys(WORDS[language]).map((name) => [name, statusText(pane, name)]))
    assert.deepEqual(got, WORDS[language])
  })
}

test('each ant carries at most one mark: the state mark replaces the tile status dot', async () => {
  const { pane } = await statesTab()
  const got = Object.fromEntries(
    Object.keys(MARKS).map((name) => {
      const { kinds, dots, body } = marksOf(pane, name)
      return [name, { kinds, body, total: kinds.length + dots }]
    }),
  )
  const want = Object.fromEntries(
    Object.entries(MARKS).map(([name, spec]) => [name, { ...spec, total: Math.max(spec.kinds.length, name === 'coder-1' ? 1 : 0) }]),
  )
  assert.deepEqual(got, want)
})

test('a half-colour ant fades the sprite only; an outline ant draws only the outline cells', async () => {
  const { pane } = await statesTab()
  const spriteOf = (name) => memberRow(pane, name).querySelector('[data-ant] > svg')
  assert.equal(spriteOf('coder-6').style.opacity, '0.6')
  assert.equal(spriteOf('coder-6').style.filter, '')
  const markOf = (name) => memberRow(pane, name).querySelector('svg[data-ant-mark]')
  assert.equal(markOf('coder-6').style.opacity, '')
  assert.equal(spriteOf('coder-1').style.opacity, '')
  const cells = (name) => [...spriteOf(name).querySelectorAll('path')].map((p) => p.getAttribute('data-cells')).sort()
  assert.deepEqual(cells('coder-12'), ['o'])
  assert.ok(cells('coder-1').length > 3, cells('coder-1').join(','))
})

test('state poses: walking only while working, resting when the Member must act, still otherwise', () => {
  const byName = new Map(stateMembers.map((m) => [m.name, m]))
  const got = Object.fromEntries(Object.keys(POSES).map((name) => [name, antPose(byName.get(name), byName.get(name))]))
  assert.deepEqual(got, POSES)
})

test('marks follow the state, not the legacy status; the closed Lead keeps its grey ✓', () => {
  const byName = new Map(stateMembers.map((m) => [m.name, m]))
  const tone = (name, options) => antMarkTone(byName.get(name), byName.get(name), options)
  assert.deepEqual(
    ['coder-1', 'coder-2', 'coder-3', 'coder-6', 'reviewer-1', 'coder-7', 'coder-12', 'coder-13', 'coordinator'].map((n) => tone(n)),
    [null, 'question', 'pending', 'settled', 'settled', 'must_act', 'queued', null, null],
  )
  assert.equal(tone('coordinator', { swarmState: 'closed' }), 'closed')
})

// -- the Lead row's tally ---------------------------------------------------------------------------

const tallyRoster = [
  member('coordinator', { role: 'coordinator', state: 'lead' }),
  member('coder-1', { state: 'working' }),
  member('coder-2', { run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict', waiting_on: ['coordinator'] }),
  member('coder-3', { run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict', waiting_on: ['coordinator'] }),
  member('coder-4', { run_state: 'stopped', status: 'review', rule: 'checkpoint_awaiting_review', state: 'waiting', waiting_on: ['coordinator'] }),
  member('coder-5', { run_state: 'stopped', status: 'idle', rule: 'run_ended', state: 'must_act', state_reason: 'stopped_without_done' }),
  member('coder-6', { run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'accepted' }),
]
const tallyOf = (pane) => textOf(memberRow(pane, 'coordinator')?.querySelector('[data-lead-tally]'))

test('the Lead row tallies the waits in both languages', async () => {
  const en = await openMembers({ swarm: { members: tallyRoster } })
  assert.equal(tallyOf(en.pane), 'Waiting: 2 verdicts · 1 answer · 1 must act')
  await cleanup()
  const pt = await openMembers({ language: 'pt-BR', swarm: { members: tallyRoster } })
  assert.equal(tallyOf(pt.pane), 'Aguardando: 2 vereditos · 1 resposta · 1 precisa agir')
})

test('the tally drops zero parts and uses the plural forms', async () => {
  const roster = [
    ...tallyRoster.filter((m) => !['coder-2', 'coder-3', 'coder-4'].includes(m.name)),
    member('coder-7', { run_state: 'planned', status: 'needs_attention', rule: 'not_dispatched', state: 'must_act' }),
    member('coder-8', { run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict', waiting_on: ['coordinator'] }),
  ]
  const en = await openMembers({ swarm: { members: roster } })
  assert.equal(tallyOf(en.pane), 'Waiting: 1 verdict · 2 must act')
  await cleanup()
  const pt = await openMembers({ language: 'pt-BR', swarm: { members: roster } })
  assert.equal(tallyOf(pt.pane), 'Aguardando: 1 veredito · 2 precisam agir')
})

test('no tally when nothing waits, and none on a closed Swarm', async () => {
  const quiet = await openMembers({ swarm: { members: tallyRoster.filter((m) => ['coordinator', 'coder-1', 'coder-6'].includes(m.name)) } })
  assert.ok(absent(memberRow(quiet.pane, 'coordinator'), '[data-lead-tally]'))
  await cleanup()
  const closed = await openMembers({ swarm: { members: tallyRoster, state: 'closed' } })
  assert.ok(absent(memberRow(closed.pane, 'coordinator'), '[data-lead-tally]'))
})

// -- a payload without `state` ----------------------------------------------------------------------

const LEGACY = JSON.parse(readFileSync(path.join(here, 'member-state-484-legacy.json'), 'utf8'))
/** The recorded rows in the order of the tab, where who needs an action stands first. */
const LEGACY_ORDER = ['coordinator', 'coder-7', 'coder-2', 'coder-9', 'coder-11', 'coder-1', 'coder-5', 'reviewer-1', 'coder-8', 'coder-4', 'coder-3', 'coder-12']
const sha = (text) => createHash('sha256').update(text).digest('hex')

for (const language of ['en', 'pt-BR']) {
  test(`a payload without state renders every Members row byte-identical to before (${language})`, async () => {
    const { pane } = await openMembers({ language, swarm: { members: legacyMembers, runs: legacyRuns, posts: statePosts } })
    const rows = [...pane.querySelectorAll('[data-member-row]')].map((row) => ({
      name: row.getAttribute('data-member-row'),
      text: textOf(row),
      sha256: sha(row.outerHTML),
    }))
    assert.deepEqual(rows, LEGACY_ORDER.map((name) => LEGACY[language].find((row) => row.name === name)))
  })
}

test('a row with no state key at all takes the legacy path (pose, mark and words)', () => {
  const t = tOf('en')
  const legacy = { name: 'coder-1', role: 'worker', run_state: 'stopped', status: 'done', rule: 'latest_post_done' }
  const view = resolveMemberState(legacy, legacy, t)
  assert.deepEqual([view.text, view.pose, view.markTone], ['Done', 'still', 'done'])
  const parked = { name: 'coder-2', role: 'worker', run_state: 'stopped', status: 'idle', rule: 'run_ended' }
  assert.equal(resolveMemberState(parked, parked, t).text, 'Standing by after a Run')
})

// -- contrast of the new marks ----------------------------------------------------------------------

/** The colour a mark part paints, resolved from its inline style in the current theme. */
const paint = (el, prop) => resolveCssColor(el.style[prop] || el.getAttribute(prop) || '', el)
const flat = (colour, under) => (colour && colour[3] < 1 && under ? compositeOver(colour, under) : colour)

test('every new mark holds at least 3:1 against what touches it, light and dark, both shells', async () => {
  const { pane } = await statesTab()
  const low = []
  for (const [name, kind] of [['coder-2', 'question'], ['coder-3', 'pending'], ['coder-6', 'done'], ['coder-7', 'must_act']]) {
    const mark = memberRow(pane, name).querySelector(`svg[data-ant-mark="${kind}"]`)
    assert.ok(mark !== null, `${kind} mark on ${name}`)
    const halo = mark.querySelector('[data-mark-part="halo"]')
    const face = mark.querySelector('[data-mark-part="face"]')
    const glyphs = [...mark.querySelectorAll('[data-mark-part="glyph"]')]
    assert.ok(halo !== null && face !== null && glyphs.length > 0, `${kind}: halo, face and glyph`)
    for (const mode of DESKTOP_THEME_DATA.modes) {
      withDesktopTheme(mode, () => {
        const haloRgb = paint(halo, 'fill')
        const faceFill = flat(paint(face, 'fill'), haloRgb)
        const ring = face.style.stroke ? flat(paint(face, 'stroke'), haloRgb) : null
        const check = (what, a, b) => {
          const ratio = contrastRatio(a, b)
          if (!(ratio >= 3)) low.push(`${mode.id} ${kind} ${what}: ${ratio.toFixed(2)}`)
        }
        if (ring) check('ring on halo', ring, haloRgb)
        else check('disc on halo', faceFill, haloRgb)
        for (const glyph of glyphs) {
          const ink = flat(paint(glyph, glyph.style.stroke ? 'stroke' : 'fill'), faceFill)
          check('glyph on face', ink, faceFill)
        }
      })
    }
  }
  assert.deepEqual(low, [])
})
