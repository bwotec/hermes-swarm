// The Colony tells the Plan model's stand-in task from a real task titled like its owner's handle,
// and its tally counts every job on the roster. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, memberRow, openMembers, openPane, setup, textOf } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const lead = () => member('coordinator', { role: 'coordinator', status: 'idle' })
const onRoute = (name, route, at, overrides = {}) => member(name, { option_hint: route, created_at: at, ...overrides })

const cellTitle = (pane, id) => [...req(pane, `[data-colony-label="${id}"]`).querySelectorAll('[data-colony-title]')].map(textOf).join(' ')
const cellCount = (pane, id) => textOf(req(req(pane, `[data-colony-label="${id}"]`), '[data-colony-count]'))
/** The task a card row names after the Member's handle ('' when it names none). */
const cardTask = (pane, cell, name) => {
  const handle = req(req(req(pane, `[data-colony-card="${cell}"]`), `[data-colony-card-row="${name}"]`), '[data-colony-card-handle]')
  return textOf(handle.nextElementSibling)
}

// Coder `a` (done) owns the task titled `@a`; Coder `b` and Reviewer `r` own nothing.
const roster = () => [
  lead(),
  onRoute('a', 'code', 1_800_000_010, { status: 'done', run_state: 'stopped', last_post_seq: 1 }),
  onRoute('b', 'code', 1_800_000_020, { status: 'working' }),
  onRoute('r', 'review', 1_800_000_030, { status: 'working' }),
]
const posts = () => [{ author: 'a', text: 'Shipped the task' }]
const topLevel = () => ({ members: roster(), posts: posts(), plan: { goal: 'Ship', tasks: { a: '@a' } } })
const threaded = () => ({
  members: roster(),
  posts: posts(),
  plan: { goal: 'Ship', threads: [{ title: 'T', tasks: [{ title: '@a', owner: 'a' }] }] },
})
const shapes = [['top-level', topLevel], ['threaded', threaded]]

for (const [shape, swarm] of shapes) {
  test(`a real task titled like its owner's handle counts in its job cell (${shape} Plan)`, async () => {
    const { pane } = await openGraph(swarm(), cleanups, { width: 876 })
    assert.equal(cellCount(pane, 'job:Coder'), '1/1')
    await click(req(pane, '[data-colony-cell-btn="job:Coder"]'))
    assert.equal(cardTask(pane, 'job:Coder', 'a'), '@a', 'the card names the real task of a')
    assert.equal(cardTask(pane, 'job:Coder', 'b'), '', 'the stand-in of b is not named as a task')
  })

  test(`a cell whose Members own no real task still counts live Members (${shape} Plan)`, async () => {
    const { pane } = await openGraph(swarm(), cleanups, { width: 876 })
    assert.equal(cellCount(pane, 'job:Reviewer'), '1/1 live')
    await click(req(pane, '[data-colony-cell-btn="job:Reviewer"]'))
    assert.equal(cardTask(pane, 'job:Reviewer', 'r'), '')
  })
}

// Read on the base commit for both Plan shapes: the stand-in mark changes neither tab. Since then the
// assignment of a parked Member moved beside its handle.
const OVERVIEW_HEAD = [
  ['goal', 'GoalShipCopy to composer'],
  ['running', 'Running 2 @b Coder 2 @b @r Reviewer @r'],
  ['progress', '1 of 3 tasks done'],
]
const OVERVIEW_TEAM = ['team', 'TeamCoordinatorAllCoder 2ReviewerCoder 1']
const PINNED_OVERVIEW = {
  'top-level': [...OVERVIEW_HEAD, OVERVIEW_TEAM],
  threaded: [...OVERVIEW_HEAD, ['threads', 'Plan threadsT Done 1/1 Last update Shipped the task · #1'], OVERVIEW_TEAM],
}
const PINNED_MEMBERS = [
  'Coder 1 @a @a DonePlanned route: default · 0 Runs · #1 Shipped the task Transcript Posts',
  'Coder 2 @b WorkingPlanned route: default · 0 Runs Run started · no post yet Transcript Posts',
  'Reviewer @r WorkingPlanned route: default · 0 Runs Run started · no post yet Transcript Posts',
]

for (const [shape, swarm] of shapes) {
  test(`the Overview and the Members tab are unchanged (${shape} Plan)`, async () => {
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', ...swarm() }] })
    cleanups.push(() => env.unload())
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    const overview = [...pane.querySelectorAll('[data-overview-section]')].map((el) => [el.getAttribute('data-overview-section'), textOf(el)])
    assert.deepEqual(overview, PINNED_OVERVIEW[shape])
    await cleanup()

    const members = await openMembers({ swarm: swarm() })
    cleanups.push(() => members.env.unload())
    const rows = ['a', 'b', 'r'].map((name) => textOf(memberRow(members.pane, name)))
    assert.deepEqual(rows, PINNED_MEMBERS)
  })
}

// n Members on n distinct routes; past 18 jobs the rest share one cell.
const manyJobs = (n) => ({
  members: [lead(), ...Array.from({ length: n }, (_, i) => onRoute(`m-${i}`, `route-${String(i).padStart(2, '0')}`, 1_800_000_000 + i))],
})

for (const [language, tally, more] of [
  ['en', /(^|\D)21 jobs/, '3 more jobs'],
  ['pt-BR', /(^|\D)21 funções/, 'mais 3 funções'],
]) {
  test(`21 distinct jobs give a tally of 21 jobs and a shared cell for 3 more (${language})`, async () => {
    const { pane } = await openGraph(manyJobs(21), cleanups, { language, width: 876 })
    assert.match(textOf(req(pane, '[data-colony-tally]')), tally)
    assert.equal(cellTitle(pane, 'other'), more)
  })
}

test('19 distinct jobs keep a tally of 19 jobs', async () => {
  const { pane } = await openGraph(manyJobs(19), cleanups, { width: 876 })
  assert.match(textOf(req(pane, '[data-colony-tally]')), /(^|\D)19 jobs/)
  assert.equal(cellTitle(pane, 'other'), '1 more job')
})
