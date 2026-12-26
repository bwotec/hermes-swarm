// A Member with no Plan task shows the first line of its brief in the Overview, in Members and on the
// Colony card. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, act, button, cleanup, click, member, memberRow, openMembers, openPane, settle, setup, textOf } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const RAW = '@rev **Check** the `totals` <b>of the invoice</b>'
const TITLE = '**Check** the totals <b>of the invoice</b>'
const lead = () => member('coordinator', { role: 'coordinator', status: 'idle', brief_title: null })
const reviewer = (overrides = {}) =>
  member('rev', { role: 'verifier', option_hint: 'review', status: 'working', last_post_seq: 1, last_post_preview: 'Reading', brief_seq: 1, brief_title: RAW, ...overrides })
const spec = (members, plan = { goal: 'Ship' }) => ({ members: [lead(), ...members], plan, posts: [{ author: 'rev', text: 'Reading' }] })

async function openOverview(swarm, language = 'en') {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return pane
}
const overviewOf = (pane) => [...pane.querySelectorAll('[data-overview-section]')].map((el) => `${el.getAttribute('data-overview-section')}: ${textOf(el)}`)
const memberTask = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-task]'))
async function cardRow(swarm, name, language = 'en') {
  const { pane } = await openGraph(swarm, cleanups, { language, width: 876 })
  const cell = [...pane.querySelectorAll('[data-colony-cell-btn]')].find((el) => el.getAttribute('data-colony-cell-btn').startsWith('job:'))
  await click(cell)
  return req(pane, `[data-colony-card-row="${name}"]`)
}
/** The three places as text for one Swarm. */
async function places(swarm, name, language = 'en') {
  const overview = overviewOf(await openOverview(swarm, language))
  await cleanup()
  const { env, pane } = await openMembers({ language, swarm })
  cleanups.push(() => env.unload())
  const row = textOf(memberRow(pane, name))
  await cleanup()
  const card = textOf(await cardRow(swarm, name, language))
  await cleanup()
  return { overview, row, card }
}

for (const [language, word] of [
  ['en', 'Brief'],
  ['pt-BR', 'Briefing'],
]) {
  test(`${language}: the brief stands where the task would, cleaned like a preview and never as markup`, async () => {
    const text = `${word}: ${TITLE}`
    const overview = await openOverview(spec([reviewer()]), language)
    const title = [...overview.querySelectorAll('[data-running-row] span[title]')].find((el) => el.title.startsWith(word))
    assert.equal(textOf(title), text)
    assert.equal(title.title, text)
    assert.equal(absent(overview, 'b'), true)
    await cleanup()

    const { env, pane } = await openMembers({ language, swarm: spec([reviewer()]) })
    cleanups.push(() => env.unload())
    assert.equal(memberTask(pane, 'rev'), text)
    assert.equal(absent(memberRow(pane, 'rev'), 'b'), true)
    await cleanup()

    const row = await cardRow(spec([reviewer()]), 'rev', language)
    assert.equal(textOf(req(row, '[data-colony-card-handle]').nextElementSibling), text)
    assert.equal(absent(row, 'b'), true)
  })
}

test('a Member with a Plan task never shows its brief, also when the task is titled like its handle', async () => {
  for (const title of ['Real work', '@rev']) {
    for (const plan of [{ tasks: { rev: title } }, { threads: [{ title: 'T', tasks: [{ title, owner: 'rev' }] }] }]) {
      const withBrief = await places(spec([reviewer()], plan), 'rev')
      const without = await places(spec([reviewer({ brief_title: undefined })], plan), 'rev')
      assert.deepEqual(withBrief, without)
      assert.equal(withBrief.row.includes(title), true)
    }
  }
})

test('without a brief, or without the field, each place reads as before', async () => {
  const expected = {
    running: 'running: Running 1 @rev Reviewer @rev Reading · #1',
    row: 'Reviewer @rev WorkingVerifier · Planned route: default · 0 Runs · #1 Reading Transcript Posts',
    card: 'Reviewer @rev Verifier · Reading Working',
  }
  for (const brief_title of [undefined, null, '', '   ', 7]) {
    const shown = await places(spec([reviewer({ brief_title })]), 'rev')
    assert.deepEqual({ running: shown.overview.find((s) => s.startsWith('running')), row: shown.row, card: shown.card }, expected)
  }
})

test('a brief changes no count, no thread and no list', async () => {
  const plan = { goal: 'Ship', threads: [{ title: 'T', tasks: [{ title: 'Real', owner: 'a' }] }], tasks: ['Stray'] }
  const facts = async (brief_title) => {
    const members = [member('a', { status: 'done', run_state: 'stopped' }), ...Array.from({ length: 9 }, (_, i) => reviewer({ name: `r-${i}`, brief_title }))]
    const pane = await openOverview(spec(members, plan))
    const out = {
      progress: textOf(req(pane, '[data-overview-section="progress"] button')),
      threads: [...pane.querySelectorAll('[data-thread-card]')].map((el) => textOf(el)),
      running: pane.querySelectorAll('[data-running-row]').length,
      more: textOf(pane.querySelector('[data-list-more="running"]')),
    }
    await cleanup()
    const { pane: graph } = await openGraph(spec(members, plan), cleanups, { width: 876 })
    out.count = textOf(req(req(graph, '[data-colony-label="job:Reviewer"]'), '[data-colony-count]'))
    await cleanup()
    return out
  }
  const withBrief = await facts(RAW)
  assert.deepEqual(withBrief, await facts(undefined))
  assert.equal(withBrief.threads.length, 2)
  assert.equal(withBrief.running, 8)
  assert.equal(withBrief.count, '9/9 live')
})

test('a title as long as the answer allows ends in an ellipsis', async () => {
  const { planModel } = await import(pathToFileURL(PLUGIN_PATH).href)
  const briefOf = (brief_title) => planModel({}, [], [{ name: 'rev', role: 'verifier', brief_title }]).tasks[0].brief
  assert.equal(briefOf('🐜'.repeat(199)), '🐜'.repeat(199))
  assert.equal(briefOf('🐜'.repeat(200)), `${'🐜'.repeat(200)}…`)
})

test('a retired Member shows its brief too, and the Lead never does', async () => {
  const gone = reviewer({ name: 'gone', run_state: 'killed', killed_at: 1_800_000_100, status: 'done', rule: 'member_killed', brief_title: 'Old brief' })
  const swarm = { ...spec([gone]), members: [{ ...lead(), brief_title: 'Not for the Lead' }, gone] }
  const overview = await openOverview(swarm)
  await click(req(overview, '[data-overview-section="progress"] button'))
  assert.match(textOf(req(overview, '[data-overview-section="progress"]')), /Brief: Old brief/)
  assert.equal(textOf(overview).includes('Not for the Lead'), false)
  await cleanup()

  const { env, pane } = await openMembers({ swarm })
  cleanups.push(() => env.unload())
  await click(req(pane, '[data-member-group="retired"] button[aria-expanded]'))
  assert.equal(memberTask(pane, 'gone'), 'Brief: Old brief')
  assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-task]'), true)
  await cleanup()

  assert.match(textOf(await cardRow(swarm, 'gone')), /Brief: Old brief/)
})

test('a Replay frame shows no brief, and the live card shows it again', async () => {
  const { pane } = await openGraph(spec([reviewer({ created_at: 1_800_000_000 })]), cleanups, { width: 876 })
  await click(req(pane, '[data-colony-cell-btn="job:Reviewer"]'))
  const card = () => textOf(req(pane, '[data-colony-card="job:Reviewer"]'))
  assert.equal(card().includes('Brief: '), true)
  const slider = req(pane, '[data-replay-slider]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(slider, '0')
    slider.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
  if (absent(pane, '[data-colony-card="job:Reviewer"]')) await click(req(pane, '[data-colony-cell-btn="job:Reviewer"]'))
  assert.equal(card().includes('Brief: '), false)
  await click(req(pane, '[data-replay-control="live"]'))
  if (absent(pane, '[data-colony-card="job:Reviewer"]')) await click(req(pane, '[data-colony-cell-btn="job:Reviewer"]'))
  assert.equal(card().includes('Brief: '), true)
})

test('the Members search finds a brief', async () => {
  const { env, pane } = await openMembers({ swarm: spec([reviewer(), member('a')]) })
  cleanups.push(() => env.unload())
  const input = req(pane, '[data-members-search] input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'of the invoice')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
  assert.deepEqual([...pane.querySelectorAll('[data-member-row]')].map((el) => el.getAttribute('data-member-row')), ['rev'])
})
