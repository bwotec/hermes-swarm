// Ownerless Plan tasks read No owner (never Up next), thread progress counts them, and the Colony cell
// for Members in no thread reads No thread.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'
import { antsIn, openGraph, req } from './colony-port.mjs'

const { planModel } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const MEMBERS = [
  member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
  member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
  member('w-run', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 1 }),
]

// One thread of three tasks: one owned, two ownerless (one names nobody, one names a non-Member).
// A second thread whose tasks all have owners.
const PLAN = {
  goal: 'Ship it',
  threads: [
    {
      title: 'Needs you',
      tasks: [
        { title: 'Owned task', owner: 'w-plan' },
        { title: 'Design pass' },
        { title: 'Ticket 152', owner: 'someone-gone' },
      ],
    },
    { title: 'Build', tasks: [{ title: 'Parser', owner: 'w-run' }] },
  ],
}

async function overview(language) {
  // One post moves the Overview past its first-run start screen.
  const posts = [{ author: 'w-run', text: '[checkpoint] parser half done' }]
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: MEMBERS, plan: PLAN, posts }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return pane
}

test('planModel derives unassigned (No owner) for ownerless tasks and keeps owned task states', () => {
  const model = planModel(PLAN, MEMBERS, MEMBERS)
  const byTitle = new Map(model.tasks.map((task) => [task.title, { status: task.status, state: task.state }]))
  assert.deepEqual(byTitle.get('Owned task'), { status: 'queued', state: 'Up next' })
  assert.deepEqual(byTitle.get('Design pass'), { status: 'unassigned', state: 'No owner' })
  assert.deepEqual(byTitle.get('Ticket 152'), { status: 'unassigned', state: 'No owner' })
  assert.deepEqual(byTitle.get('Parser'), { status: 'working', state: 'Running' })
  // Decision: an ownerless task counts like a queued one in the totals and the thread state.
  assert.deepEqual(model.totals, { done: 0, review: 0, working: 1, needs_attention: 0, idle: 0, queued: 3, total: 4 })
  assert.equal(model.threads[0].stateKey, 'queued')
})

for (const [language, words] of [
  ['en', { progress: '0/3 · 2 without owner', noOwner: 'No owner', upNext: 'Up next · 1', noOwnerHead: 'No owner · 2' }],
  ['pt-BR', { progress: '0/3 · 2 sem dono', noOwner: 'Sem dono', upNext: 'Próximas · 1', noOwnerHead: 'Sem dono · 2' }],
]) {
  test(`${language}: the thread row counts ownerless tasks and each one reads ${words.noOwner}`, async () => {
    const pane = await overview(language)
    const card = req(pane, '[data-thread-card="thread-0"]')
    assert.equal(textOf(card).includes(words.progress), true, textOf(card))
    const fullyOwned = req(pane, '[data-thread-card="thread-1"]')
    assert.equal(textOf(fullyOwned).includes('0/1'), true)
    assert.equal(textOf(fullyOwned).includes(language === 'en' ? 'without owner' : 'sem dono'), false)

    await click(card.querySelector('button[aria-expanded]'))
    const pills = [...card.querySelectorAll('[data-status="unassigned"]')].map(textOf)
    assert.deepEqual(pills, [words.noOwner, words.noOwner])
    assert.equal(card.querySelectorAll('[data-owner-chip="w-plan"]').length, 1, 'the owned task keeps its owner')
  })

  test(`${language}: the Progress card lists ownerless tasks under ${words.noOwnerHead}, never under Up next`, async () => {
    const pane = await overview(language)
    const progress = req(pane, '[data-overview-section="progress"]')
    await click(progress.querySelector('button[aria-expanded]'))
    const text = textOf(progress)
    const upNextAt = text.indexOf(words.upNext)
    const noOwnerAt = text.indexOf(words.noOwnerHead)
    assert.equal(upNextAt >= 0, true, text)
    assert.equal(noOwnerAt > upNextAt, true, text)
    const upNextPart = text.slice(upNextAt, noOwnerAt)
    assert.equal(upNextPart.includes('Owned task'), true, upNextPart)
    assert.equal(upNextPart.includes('Design pass'), false, upNextPart)
    assert.equal(upNextPart.includes('Ticket 152'), false, upNextPart)
    const noOwnerPart = text.slice(noOwnerAt)
    assert.equal(noOwnerPart.includes('Design pass') && noOwnerPart.includes('Ticket 152'), true, noOwnerPart)
  })
}

const colonySwarm = () => ({
  members: [
    member('coordinator', { role: 'coordinator', status: 'idle' }),
    member('impl-1'),
    member('scout'),
  ],
  plan: { goal: 'Ship it', threads: [{ title: 'Build', tasks: [{ title: 'Write parser', owner: 'impl-1' }] }] },
})
const cellButtons = (pane) => [...pane.querySelectorAll('[data-colony-cell-btn]')].map((el) => el.getAttribute('data-colony-cell-btn'))

// The Colony groups by job: a Member in no thread sits in its job cell (Worker) next to impl-1, and the
// Worker cell counts its Members' Plan tasks only. Job words stay English in pt-BR.
for (const language of ['en', 'pt-BR']) {
  test(`${language}: a Member in no thread sits in its job cell, which reads Worker (0/1)`, async () => {
    const { pane } = await openGraph(colonySwarm(), cleanups, { language, width: 590 })
    assert.deepEqual(cellButtons(pane), ['hub', 'job:Worker'])
    assert.equal(textOf(req(pane, '[data-colony-cell-btn="job:Worker"]')), `Worker (0/1) · ${language === 'en' ? 'Working' : 'Trabalhando'}`)
    assert.deepEqual(antsIn(pane, 'job:Worker'), ['impl-1', 'scout'])
  })
}
