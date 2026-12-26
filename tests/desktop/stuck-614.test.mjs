// A silent Run reads Stuck: one word and one mark on the Members row, the Team tile and the Colony ant.
// On the map a Member that must act comes before one that waits: the tint of its cell, its place in the
// cell and on the card. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, cleanup, click, member, memberRow, openMembers, run, textOf, type } from './harness.mjs'
import { antsIn, openGraph, req } from './colony-port.mjs'
import { DESKTOP_THEME_DATA, compositeOver, contrastRatio, resolveCssColor, withDesktopTheme } from './theme-contrast.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { antMarkTone, antPose, resolveMemberState, translate } = plugin

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const lead = () => member('coordinator', { role: 'coordinator', status: 'idle', state: 'lead' })
const coder = (name, at, row) => member(name, { option_hint: 'code', created_at: T + at, ...row })
const NO_REASON = { status: 'needs_attention', rule: 'run_unconfirmed', reason: 'run_unconfirmed', next_actor: 'coordinator', state: 'must_act' }
const SILENT = { ...NO_REASON, state_reason: 'silent_run' }
const WAITS = { run_state: 'stopped', status: 'needs_attention', rule: 'unanswered_question', state: 'waiting', waiting_on: ['coordinator'] }
const WORKS = { status: 'working', rule: 'run_active', state: 'working' }
const REJECTED = { run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'must_act', state_reason: 'rejected' }

const WORDS = {
  en: { stuck: 'Stuck', long: 'Stuck · no activity for 30 min', short: 'Stuck · no recent activity', old: 'Must act · no activity for 30 min', tile: 'Needs attention', mustAct: 'Must act' },
  'pt-BR': { stuck: 'Travado', long: 'Travado · sem atividade há 30 min', short: 'Travado · sem atividade recente', old: 'Precisa agir · sem atividade há 30 min', tile: 'Precisa de atenção', mustAct: 'Precisa agir' },
}
const markOf = (root) => [...root.querySelectorAll('[data-ant] svg[data-ant-mark]')].map((svg) => svg.getAttribute('data-ant-mark')).join(',')

/** What the three surfaces say of `name`: the words of its row and its ant, the word on its Team tile, the marks. */
async function surfaces(language, row) {
  const swarm = { members: [lead(), coder('coder-1', 1, row)], runs: [run('coder-1', { started_at: T - 7200 })] }
  const { env, pane } = await openMembers({ language, swarm })
  cleanups.push(() => env.unload())
  const memberEl = memberRow(pane, 'coder-1')
  const members = [textOf(req(memberEl, '[data-member-control="status"]')), markOf(memberEl)]
  await click(req(pane, '[data-tab="overview"]'))
  const tile = req(pane, '[data-team-tile="coder-1"]')
  const team = [textOf(req(tile, '[data-status]')).trim(), markOf(tile)]
  await click(req(pane, '[data-tab="graph"]'))
  const ant = req(pane, '[data-colony-ant="coder-1"]')
  const colony = [ant.getAttribute('title').split(' · ').slice(2).join(' · '), markOf(ant)]
  return { members, team, colony }
}

for (const [language, words] of Object.entries(WORDS)) {
  test(`Members, the Team strip and the Colony say the same word and draw the same mark (${language})`, async () => {
    assert.deepEqual(await surfaces(language, SILENT), {
      members: [words.long, 'stuck'],
      team: [words.stuck, 'stuck'],
      colony: [words.long, 'stuck'],
    })
  })

  for (const [what, row] of [['without the reason', NO_REASON], ['with a reason it does not know', { ...NO_REASON, state_reason: 'some_later_reason' }]]) {
    test(`a payload ${what} reads as before (${language})`, async () => {
      assert.deepEqual(await surfaces(language, row), {
        members: [words.old, 'must_act'],
        team: [words.tile, 'must_act'],
        colony: [words.old, 'must_act'],
      })
    })
  }

  test(`the minutes are those that the engine sends with the row (${language})`, async () => {
    for (const [seconds, minutes] of [[900, 15], [990, 16], [2700, 45]]) {
      const said = words.long.replace('30', minutes)
      assert.deepEqual(await surfaces(language, { ...SILENT, silent_after_seconds: seconds }), {
        members: [said, 'stuck'],
        team: [words.stuck, 'stuck'],
        colony: [said, 'stuck'],
      })
      await cleanup()
    }
  })

  test(`without a Stall threshold Stuck names no minutes (${language})`, () => {
    const t = (key, vars) => translate(language, key, vars)
    assert.equal(resolveMemberState(SILENT, { ...SILENT, name: 'coder-1' }, t).text, words.short)
  })
}

test('Stuck keeps the pose of Must act, and never marks a retired Member or a Replay row', () => {
  const row = { name: 'coder-1', role: 'worker', run_state: 'running', ...SILENT }
  assert.deepEqual([antPose(row, row), antMarkTone(row, row)], ['resting', 'stuck'])
  const killed = { ...row, run_state: 'killed', killed_at: T }
  assert.deepEqual([antPose(killed, killed), antMarkTone(killed, killed)], ['retired', null])
  assert.equal(antMarkTone(row, { ...row, replay_state: 'working' }), null)
})

// -- the map ---------------------------------------------------------------------------------------

/** Coders in one cell, the newest first by enlist time, and as many other jobs as asked for. */
const crew = (coders, jobs = 0) => ({
  members: [
    lead(),
    ...coders.map(([name, row], i) => coder(name, 100 - i, row)),
    ...Array.from({ length: jobs }, (_, i) => member(`more-${i}`, { option_hint: `route-${i}`, created_at: T, ...WORKS })),
  ],
})
const cellOf = (pane, id = 'job:Coder') => req(pane, `[data-colony-cell="${id}"]`)
const tintOf = (pane, id) => cellOf(pane, id).getAttribute('data-colony-tint')
const swatches = (pane) => [...pane.querySelectorAll('[data-colony-legend-swatch]')].map((el) => [el.getAttribute('data-colony-legend-swatch'), textOf(el).trim()])
const cardNames = async (pane, id = 'job:Coder') => {
  await click(req(pane, `[data-colony-cell-btn="${id}"]`))
  return [...pane.querySelectorAll('[data-colony-card-row]')].map((el) => el.getAttribute('data-colony-card-row'))
}
const MIXED = [['works', WORKS], ['waits', WAITS], ['silent', SILENT]]

for (const [language, words] of Object.entries(WORDS)) {
  test(`a cell with a Stuck and a waiting Member takes the Must act tint and lists the Stuck one first (${language})`, async () => {
    for (const [width, jobs, bare] of [[876, 0, false], [690, 0, false], [350, 0, false], [230, 16, true]]) {
      const { pane } = await openGraph(crew(MIXED, jobs), cleanups, { language, width })
      const at = `${width} px, ${jobs} more jobs`
      assert.equal(req(pane, '[data-colony-map]').hasAttribute('data-colony-bare'), bare, at)
      assert.equal(tintOf(pane), 'must_act', at)
      assert.deepEqual(antsIn(pane, 'job:Coder'), bare ? ['silent'] : ['silent', 'works', 'waits'], at)
      assert.equal(textOf(req(pane, '[data-colony-cell-btn="job:Coder"]')).endsWith(` · ${words.mustAct}`), true, at)
      assert.deepEqual(swatches(pane).find(([kind]) => kind === 'must_act'), ['must_act', words.mustAct], at)
      assert.deepEqual(await cardNames(pane), ['silent', 'works', 'waits'], at)
      await cleanup()
    }
  })
}

test('a Member with a REJECT comes first too, newest first among those that must act', async () => {
  const { pane } = await openGraph(crew([['waits', WAITS], ['silent', SILENT], ['works', WORKS], ['rejected', REJECTED]]), cleanups, { width: 876 })
  assert.deepEqual(antsIn(pane, 'job:Coder'), ['silent', 'rejected', 'waits', 'works'])
})

test('a Stuck Member never folds into +N behind newer ones', async () => {
  const busy = Array.from({ length: 7 }, (_, i) => [`works-${i}`, WORKS])
  const { pane } = await openGraph(crew([...busy, ['silent', SILENT]]), cleanups, { width: 876 })
  assert.equal(antsIn(pane, 'job:Coder')[0], 'silent')
})

test('a cell where nobody must act keeps its tint, its order and its word', async () => {
  const calm = [['works', WORKS], ['waits', WAITS]]
  const wide = await openGraph(crew(calm), cleanups, { width: 876 })
  assert.deepEqual([tintOf(wide.pane), antsIn(wide.pane, 'job:Coder')], [null, ['works', 'waits']])
  await cleanup()
  const { pane } = await openGraph(crew(calm, 16), cleanups, { width: 230 })
  assert.deepEqual([tintOf(pane), tintOf(pane, 'job:route-1')], ['waiting', 'working'])
  assert.match(textOf(req(pane, '[data-colony-cell-btn="job:Coder"]')), / · Waiting$/)
})

test('the Must act tint is stronger than the Waiting one, in the cell and in the legend', async () => {
  const { pane } = await openGraph(crew(MIXED, 16), cleanups, { width: 230 })
  const strength = (root, selector) => Number(req(root, selector).getAttribute('fill-opacity'))
  const mustAct = strength(cellOf(pane), 'polygon[pointer-events="none"]')
  const legend = (kind) => strength(pane, `[data-colony-legend-swatch="${kind}"] rect`)
  assert.ok(mustAct >= 0.34 * 1.5, `cell: ${mustAct}`)
  assert.ok(legend('must_act') >= legend('waiting') * 1.5, `legend: ${legend('must_act')} against ${legend('waiting')}`)
})

test('rows without a projected state keep the tint and the order of before', async () => {
  const legacy = (row) => { const { state, state_reason, ...rest } = row; return rest }
  const { pane } = await openGraph(crew(MIXED.map(([name, row]) => [name, legacy(row)]), 16), cleanups, { width: 230 })
  assert.equal(tintOf(pane), 'waiting')
  assert.deepEqual(await cardNames(pane), ['works', 'waits', 'silent'])
})

test('with more than 18 jobs the count line tells the cells that must act from those that wait', async () => {
  for (const [language, line] of [['en', /1 must act.*18 working|18 working.*1 must act/], ['pt-BR', /1 precisa agir/]]) {
    const { pane } = await openGraph(crew(MIXED, 19), cleanups, { language, width: 876 })
    const text = textOf(req(pane, '[data-colony-tally]'))
    assert.match(text, line)
    assert.doesNotMatch(text, /waiting|aguardando/)
    await cleanup()
  }
})

test('the count line has its own row under what the Lead waits for, so four counts never run into it', async () => {
  const both = await openGraph(crew(MIXED, 19), cleanups, { width: 230 })
  const hubLine = req(both.pane, '[data-colony-hub-line]')
  assert.equal(absent(hubLine.parentElement, '[data-colony-tally]'), true, 'beside the hub line')
  assert.equal(absent(hubLine.parentElement, '[data-colony-zoom]'), false, 'the zoom buttons stay beside it')
  assert.equal(req(both.pane, '[data-colony-stage]').querySelectorAll('[data-colony-tally]').length, 1)
  await cleanup()
  const alone = await openGraph(crew([['works', WORKS]], 19), cleanups, { width: 230 })
  assert.equal(absent(alone.pane, '[data-colony-hub-line]'), true)
  assert.equal(absent(req(alone.pane, '[data-colony-tally]').parentElement, '[data-colony-zoom]'), false, 'alone it stays beside the zoom buttons')
})

test('the Must act swatch is lighter where the cells have titles, like their tint', async () => {
  const swatch = (pane) => Number(req(pane, '[data-colony-legend-swatch="must_act"] rect').getAttribute('fill-opacity'))
  const bare = swatch((await openGraph(crew(MIXED, 16), cleanups, { width: 230 })).pane)
  await cleanup()
  const titled = swatch((await openGraph(crew(MIXED), cleanups, { width: 876 })).pane)
  assert.ok(titled <= bare / 1.5, `${titled} against ${bare}`)
})

test('the legend draws the Stuck mark live and leaves it out of Replay, which knows no silence', async () => {
  const swarm = {
    members: [lead(), coder('coder-1', 1, { ...REJECTED, verdict: { kind: 'rejected', seq: 3, by: ['coordinator'], pending: [] } })],
    posts: [{ author: 'coordinator', text: 'Start.' }, { author: 'coder-1', text: '[done] built' }, { author: 'coordinator', text: 'REJECT @coder-1 tests' }],
    verdicts: [{ seq: 3, by: 'coordinator', producer: 'coder-1', kind: 'rejected' }],
  }
  const { pane } = await openGraph(swarm, cleanups, { width: 876 })
  assert.equal(markOf(pane).split(',').includes('must_act'), true)
  assert.equal(req(pane, '[data-colony-legend-item="markStuck"]').querySelectorAll('svg[data-ant-mark="stuck"]').length, 1)
  await click(req(pane, '[data-replay-control="start"]'))
  await type(req(pane, '[data-replay-slider]'), '3')
  assert.equal(absent(pane, '[data-colony-legend-item="markStuck"]'), true)
  assert.equal(tintOf(pane), 'must_act', 'Replay folds the REJECT, so its cell must act there')
  assert.deepEqual(swatches(pane), [['must_act', 'Must act']])
})

test('the Stuck mark holds 3:1 against what touches it, light and dark, both shells', async () => {
  const { env, pane } = await openMembers({ swarm: { members: [lead(), coder('coder-1', 1, SILENT)] } })
  cleanups.push(() => env.unload())
  const mark = req(memberRow(pane, 'coder-1'), 'svg[data-ant-mark="stuck"]')
  const part = (name) => req(mark, `[data-mark-part="${name}"]`)
  const paint = (el, prop) => resolveCssColor(el.style[prop] || el.getAttribute(prop) || '', el)
  const flat = (colour, under) => (colour[3] < 1 ? compositeOver(colour, under) : colour)
  const low = []
  for (const mode of DESKTOP_THEME_DATA.modes) {
    withDesktopTheme(mode, () => {
      const halo = paint(part('halo'), 'fill')
      const face = flat(paint(part('face'), 'fill'), halo)
      const glyph = flat(paint(part('glyph'), 'stroke'), face)
      for (const [what, ratio] of [['disc', contrastRatio(face, halo)], ['glyph', contrastRatio(glyph, face)]]) {
        if (!(ratio >= 3)) low.push(`${mode.id} ${what} ${ratio.toFixed(2)}`)
      }
    })
  }
  assert.deepEqual(low, [])
})
