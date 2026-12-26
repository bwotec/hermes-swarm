// The Colony groups Members by job around the Lead's hub, in the job vocabulary's order, and puts
// the newest ant of each cell first. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, button, cleanup, click, member, textOf } from './harness.mjs'
import { antsIn, openGraph, overflowOf, req, translateXY } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const lead = () => member('coordinator', { role: 'coordinator', status: 'idle' })
const onRoute = (name, route, at, overrides = {}) => member(name, { option_hint: route, created_at: at, ...overrides })
const killed = { run_state: 'killed', status: 'done', killed_at: 1_800_000_900 }

const cellButtons = (pane) => [...pane.querySelectorAll('[data-colony-cell-btn]')].map((el) => el.getAttribute('data-colony-cell-btn'))
const cellTitle = (pane, id) => [...req(pane, `[data-colony-label="${id}"]`).querySelectorAll('[data-colony-title]')].map(textOf).join(' ')
const cellCount = (pane, id) => textOf(req(req(pane, `[data-colony-label="${id}"]`), '[data-colony-count]'))

// Roster order is deliberately not the vocabulary order.
const threeJobs = () => ({
  members: [lead(), onRoute('qa-1', 'qa', 1_800_000_030), onRoute('coder-1', 'code', 1_800_000_010), onRoute('rev-1', 'review', 1_800_000_020)],
  plan: {
    goal: 'Ship it',
    threads: [{ title: 'Ticket 460', tasks: [{ title: 'Build', owner: 'coder-1' }, { title: 'Review', owner: 'rev-1' }, { title: 'Test', owner: 'qa-1' }] }],
  },
})

for (const language of ['en', 'pt-BR']) {
  test(`Members on code, review and qa routes get Coder, Reviewer and QA cells in vocabulary order (${language})`, async () => {
    const { pane } = await openGraph(threeJobs(), cleanups, { language, width: 876 })
    assert.deepEqual(cellButtons(pane), ['hub', 'job:Coder', 'job:Reviewer', 'job:QA'])
    assert.deepEqual(['job:Coder', 'job:Reviewer', 'job:QA'].map((id) => cellTitle(pane, id)), ['Coder', 'Reviewer', 'QA'])
    assert.deepEqual(antsIn(pane, 'job:Coder'), ['coder-1'])
    assert.deepEqual(antsIn(pane, 'job:Reviewer'), ['rev-1'])
    assert.deepEqual(antsIn(pane, 'job:QA'), ['qa-1'])
  })
}

test('jobs outside the route table sit after the known jobs and before Worker, Verifier and Scout', async () => {
  const swarm = {
    members: [
      lead(),
      member('scout-1', { role: 'scout', created_at: 1 }),
      member('impl-1', { created_at: 2 }),
      onRoute('night-1', 'night-watch', 3),
      onRoute('design-1', 'design', 4),
      member('ver-1', { role: 'verifier', created_at: 5 }),
      onRoute('infra-1', 'infra', 6),
      onRoute('night-2', 'night-watch', 7),
    ],
  }
  const { pane } = await openGraph(swarm, cleanups, { width: 876 })
  // Jobs outside the table keep the order they first reached the roster (night-watch before infra, so not by name).
  assert.deepEqual(cellButtons(pane), ['hub', 'job:Designer', 'job:night-watch', 'job:infra', 'job:Worker', 'job:Verifier', 'job:Scout'])
})

const coders = (n, extra = []) => [
  lead(),
  // Roster order scrambled so only `created_at` can explain the slots.
  ...Array.from({ length: n }, (_, i) => onRoute(`coder-${i}`, 'code', 1_800_000_100 + i * 10, i % 2 ? killed : {})).reverse(),
  ...extra,
]

test('enlisting a new Coder puts its ant first; the old first ant moves to slot two and the oldest go into +N', async () => {
  const before = await openGraph({ members: coders(6) }, cleanups, { width: 876 })
  // Odd Coders are retired: they take the free slots after the active ones.
  assert.deepEqual(antsIn(before.pane, 'job:Coder'), ['coder-4', 'coder-2', 'coder-0', 'coder-5', 'coder-3'])
  assert.equal(overflowOf(before.pane, 'job:Coder'), '+1')
  const slots = antsIn(before.pane, 'job:Coder').map((name) => translateXY(req(before.pane, `[data-colony-ant="${name}"]`)).join(','))
  await cleanup()

  const after = await openGraph({ members: coders(7) }, cleanups, { width: 876 })
  assert.deepEqual(antsIn(after.pane, 'job:Coder'), ['coder-6', 'coder-4', 'coder-2', 'coder-0', 'coder-5'])
  assert.equal(overflowOf(after.pane, 'job:Coder'), '+2')
  const pos = (name) => translateXY(req(after.pane, `[data-colony-ant="${name}"]`)).join(',')
  assert.equal(pos('coder-6'), slots[0], 'the new Coder takes the first slot')
  assert.equal(pos('coder-4'), slots[1], 'the previous first ant moves to the second slot')
  assert.equal(absent(after.pane, '[data-colony-ant="coder-3"]'), true, 'the oldest drawn retired ant moved into +N')
  // Retired ants keep their grey look wherever they land.
  for (const name of ['coder-5']) {
    assert.equal(req(after.pane, `[data-colony-ant="${name}"] [data-ant-pose]`).getAttribute('data-ant-pose'), 'retired', name)
  }
})

test('colonyRankMembers orders newest first by created_at, ties by name, rows without a time last, never mutating', () => {
  const rows = new Map([
    ['a', { created_at: 10 }],
    ['b', { created_at: 30 }],
    ['c', { created_at: 20 }],
    ['d', { created_at: 30 }],
    ['e', {}],
  ])
  const names = ['a', 'b', 'c', 'd', 'e', 'f']
  const frozen = [...names]
  assert.deepEqual(plugin.colonyRankMembers(names, rows), ['b', 'd', 'c', 'a', 'e', 'f'])
  assert.deepEqual(names, frozen, 'the input list is not mutated')
  assert.deepEqual(plugin.colonyRankMembers(['b', 'a'], { a: { created_at: 2 }, b: { created_at: 1 } }), ['a', 'b'], 'plain object rows')
  assert.deepEqual(plugin.colonyRankMembers(null, rows), [])
})

for (const [language, live, working] of [
  ['en', '1/2 live', 'Working'],
  ['pt-BR', '1/2 ativos', 'Trabalhando'],
]) {
  test(`a job cell counts its Members' tasks done/total, and live/total Members without tasks (${language})`, async () => {
    const swarm = {
      members: [
        lead(),
        // A task's state follows its owner: coder-1's two tasks are done, coder-2's one is running.
        onRoute('coder-1', 'code', 1, { status: 'done', run_state: 'stopped' }),
        onRoute('coder-2', 'code', 2),
        onRoute('qa-1', 'qa', 3),
        onRoute('qa-2', 'qa', 4, killed),
      ],
      plan: {
        goal: 'Ship it',
        threads: [
          { title: 'A', tasks: [{ title: 'One', owner: 'coder-1' }, { title: 'Two', owner: 'coder-1' }] },
          { title: 'B', tasks: [{ title: 'Three', owner: 'coder-2' }, { title: 'Nobody', owner: null }] },
        ],
      },
    }
    const { pane } = await openGraph(swarm, cleanups, { language, width: 876 })
    assert.equal(cellCount(pane, 'job:Coder'), '2/3')
    assert.equal(cellCount(pane, 'job:QA'), live)
    assert.equal(textOf(req(pane, '[data-colony-cell-btn="job:QA"]')), `QA (${live}) · ${working}`)
    assert.ok(req(pane, '[data-colony-cell="job:QA"] title').textContent.startsWith(`QA · ${live}`))
  })
}

test('no thread, Review or No thread cell remains; the Overview Plan threads keep their cards', async () => {
  const swarm = {
    members: [lead(), member('impl-1', { created_at: 1, last_post_seq: 1 }), member('rev-1', { role: 'verifier', created_at: 2 }), member('loose', { created_at: 3 })],
    plan: { goal: 'Ship it', threads: [{ title: 'Build', tasks: [{ title: 'Parser', owner: 'impl-1' }, { title: 'Spare' }] }] },
    posts: [{ author: 'impl-1', text: 'parser started' }],
  }
  const { pane } = await openGraph(swarm, cleanups, { width: 876 })
  const ids = cellButtons(pane)
  for (const gone of ['thread-0', 'review', 'other']) assert.equal(ids.includes(gone), false, `${gone} cell is gone`)
  assert.deepEqual(ids, ['hub', 'job:Worker', 'job:Verifier'])
  assert.deepEqual(antsIn(pane, 'job:Worker'), ['loose', 'impl-1'])
  await click(button(pane, 'Overview'))
  assert.equal(absent(pane, '[data-thread-card="thread-0"]'), false, 'the Overview still shows the Build thread card')
})

test('a Swarm with no Plan shows the same job cells instead of state cells', async () => {
  const { pane } = await openGraph({ members: [lead(), onRoute('coder-1', 'code', 1), onRoute('qa-1', 'qa', 2)] }, cleanups, { width: 876 })
  assert.deepEqual(cellButtons(pane), ['hub', 'job:Coder', 'job:QA'])
  for (const gone of ['working', 'waiting', 'resting', 'done']) assert.equal(absent(pane, `[data-colony-cell="${gone}"]`), true, gone)
})

test('cell order and places do not change when a Member is killed or enlisted in an existing job', async () => {
  const geometry = (pane) => cellButtons(pane).map((id) => `${id}@${req(pane, `[data-colony-label="${id}"]`).getAttribute('transform')}`)
  const first = await openGraph(threeJobs(), cleanups, { width: 876 })
  const before = geometry(first.pane)
  await cleanup()
  const changed = threeJobs()
  changed.members[2] = onRoute('coder-1', 'code', 1_800_000_010, killed)
  changed.members.push(onRoute('rev-2', 'review', 1_800_000_040), onRoute('coder-2', 'code', 1_800_000_050))
  const second = await openGraph(changed, cleanups, { width: 876 })
  assert.deepEqual(geometry(second.pane), before)
  assert.deepEqual(antsIn(second.pane, 'job:Reviewer'), ['rev-2', 'rev-1'])
})

test('a kill and a poll update the live count on the cell, its tooltip and its button on the same pane', async () => {
  // Seven done Workers with no Plan task; the oldest (w-0) sits in +N, so the drawn ants do not change.
  const workers = (killedName) =>
    Array.from({ length: 7 }, (_, i) =>
      member(`w-${i}`, {
        status: 'done',
        run_state: 'stopped',
        created_at: 1_800_000_001 + i,
        ...(`w-${i}` === killedName ? { run_state: 'killed', killed_at: 1_800_000_900 } : {}),
      }),
    )
  const { env, pane } = await openGraph({ members: [lead(), ...workers(null)] }, cleanups, { width: 876 })
  const surfaces = () => [
    cellCount(pane, 'job:Worker'),
    `${textOf(req(req(pane, '[data-colony-cell="job:Worker"]'), 'title')).match(/\d+\/\d+ live/)?.[0]} in tip`,
    textOf(req(pane, '[data-colony-cell-btn="job:Worker"]')),
  ]
  assert.deepEqual(surfaces(), ['7/7 live', '7/7 live in tip', 'Worker (7/7 live)'])
  assert.deepEqual(antsIn(pane, 'job:Worker'), ['w-6', 'w-5', 'w-4', 'w-3', 'w-2'])

  env.backend.setMembers('sw1', [lead(), ...workers('w-0')])
  await env.tick()

  assert.deepEqual(antsIn(pane, 'job:Worker'), ['w-6', 'w-5', 'w-4', 'w-3', 'w-2'], 'the drawn ants did not change')
  assert.deepEqual(surfaces(), ['6/7 live', '6/7 live in tip', 'Worker (6/7 live)'])
})

test('the smallest cell draws the first ant of the newest-first order, whatever its state', () => {
  const members = [
    { name: 'old', state: 'waiting', created_at: 100 },
    { name: 'new', state: 'working', created_at: 200 },
  ]
  const antsAt = (R, cell) => plugin.colonyCellBoxes(plugin.colonyFrame(R), { title: 'Coder', count: '0/0', members: cell }).ants.map((a) => a.name)
  assert.deepEqual(antsAt(30, members), ['new'])
  const resting = [
    { name: 'old', state: 'waiting', created_at: 100 },
    { name: 'newest', state: 'resting', created_at: 300 },
  ]
  assert.deepEqual(antsAt(30, resting), ['newest'])
  assert.deepEqual(antsAt(17, resting), [], 'no ant fits a cell of 17 px')
})
