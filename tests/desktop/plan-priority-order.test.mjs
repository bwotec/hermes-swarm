// What needs the operator comes first in the Plan: threads and tasks that need attention (blocked or
// asking for help) render before the rest, everything else keeps plan order. Standby Members are
// ordered by their latest post, newest first, with Members that never posted last.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { click, cleanup, member, openMembers, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

async function openOverview(swarm) {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Release checklist', ...swarm }] })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, pane }
}

const threadOrder = (pane) =>
  [...pane.querySelectorAll('[data-thread-card]')].map((el) => el.getAttribute('data-thread-card'))
const threadCard = (pane, id) => pane.querySelector(`[data-thread-card="${id}"]`)
const meterOf = (card) => (textOf(card).match(/\b(\d+)\/(\d+)\b/) ?? [''])[0]

/** Task titles inside a thread card, in rendered order, restricted to the titles we expect. */
const taskOrder = (card, titles) =>
  [...(card?.querySelectorAll('span[title]') ?? [])]
    .map((el) => el.getAttribute('title'))
    .filter((title) => titles.includes(title))

const roster = [
  member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
  member('w-run', { run_state: 'running', status: 'working', subagent_id: 'sa-run', last_post_seq: 1 }),
  member('w-help', { run_state: 'stopped', status: 'needs_attention', rule: 'unanswered_question', waiting_on: ['coordinator'], subagent_id: 'sa-help', last_post_seq: 2 }),
  member('w-next', { run_state: 'planned', status: 'queued' }),
  member('w-block', { run_state: 'stopped', status: 'needs_attention', rule: 'stopped_with_unread_mentions', subagent_id: 'sa-block', last_post_seq: 3 }),
  member('w-done', { run_state: 'stopped', status: 'done', rule: 'latest_post_done', subagent_id: 'sa-done', last_post_seq: 4 }),
]
const posts = [
  { author: 'w-run', text: 'started' },
  { author: 'w-help', text: '@coordinator which schema?' },
  { author: 'w-block', text: 'blocked on review' },
  { author: 'w-done', text: '[done] shipped' },
]

test('Plan threads that need attention render first; the rest and the attention ones each keep plan order', async () => {
  const plan = {
    threads: [
      { title: 'Running thread', tasks: [{ owner: 'w-run', title: 'Run task' }] },
      { title: 'Help thread', tasks: [{ owner: 'w-help', title: 'Help task' }] },
      { title: 'Queued thread', tasks: [{ owner: 'w-next', title: 'Next task' }] },
      { title: 'Blocked thread', tasks: [{ owner: 'w-block', title: 'Blocked task' }] },
      { title: 'Done thread', tasks: [{ owner: 'w-done', title: 'Done task' }] },
    ],
  }
  const { pane } = await openOverview({ members: roster, plan, posts })

  assert.deepEqual(threadOrder(pane), ['thread-1', 'thread-3', 'thread-0', 'thread-2', 'thread-4'])
  assert.equal(threadCard(pane, 'thread-1').querySelector('[data-thread-state="needs_attention"]') !== null, true)
  assert.equal(threadCard(pane, 'thread-3').querySelector('[data-thread-state="needs_attention"]') !== null, true)
})

test('Plan threads with equal priority keep plan order', async () => {
  const plan = {
    threads: [
      { title: 'First', tasks: [{ owner: 'w-next', title: 'A' }] },
      { title: 'Second', tasks: [{ owner: 'w-run', title: 'B' }] },
      { title: 'Third', tasks: [{ owner: 'w-done', title: 'C' }] },
    ],
  }
  const { pane } = await openOverview({ members: roster, plan, posts })
  assert.deepEqual(threadOrder(pane), ['thread-0', 'thread-1', 'thread-2'])
})

test('tasks that need attention render first inside a thread; equal priority keeps plan order', async () => {
  const titles = ['Run task', 'Help task', 'Next task', 'Blocked task', 'Done task']
  const plan = {
    threads: [
      {
        title: 'Mixed thread',
        tasks: [
          { owner: 'w-run', title: 'Run task' },
          { owner: 'w-help', title: 'Help task' },
          { owner: 'w-next', title: 'Next task' },
          { owner: 'w-block', title: 'Blocked task' },
          { owner: 'w-done', title: 'Done task' },
        ],
      },
    ],
  }
  const { pane } = await openOverview({ members: roster, plan, posts })
  const card = threadCard(pane, 'thread-0')
  assert.equal(card?.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded'), 'true', 'attention thread opens')
  assert.deepEqual(taskOrder(card, titles), ['Help task', 'Blocked task', 'Run task', 'Next task', 'Done task'])
  assert.equal(meterOf(card), '1/5', 'the done/total meter is unchanged')
})

test('the Team filter and the counts are unchanged by the priority order', async () => {
  const titles = ['Run A', 'Help A', 'Run B', 'Help B']
  const plan = {
    threads: [
      { title: 'Alpha', tasks: [{ owner: 'w-run', title: 'Run A' }, { owner: 'w-done', title: 'Done A' }] },
      { title: 'Beta', tasks: [{ owner: 'w-run', title: 'Run B' }, { owner: 'w-help', title: 'Help B' }] },
      { title: 'Gamma', tasks: [{ owner: 'w-next', title: 'Next C' }] },
    ],
  }
  const { pane } = await openOverview({ members: roster, plan, posts })
  assert.deepEqual(threadOrder(pane), ['thread-1', 'thread-0', 'thread-2'])
  assert.deepEqual(
    ['thread-0', 'thread-1', 'thread-2'].map((id) => meterOf(threadCard(pane, id))),
    ['1/2', '0/2', '0/1'],
    'each thread keeps its done/total count',
  )
  assert.deepEqual(taskOrder(threadCard(pane, 'thread-1'), titles), ['Help B', 'Run B'])

  await click(pane.querySelector('[data-team-tile="w-run"]'))
  assert.equal(pane.querySelector('[data-team-tile="w-run"]').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(threadOrder(pane), ['thread-0', 'thread-1'], 'filtered threads keep plan order at equal priority')
  assert.deepEqual(
    ['thread-0', 'thread-1'].map((id) => meterOf(threadCard(pane, id))),
    ['0/1', '0/1'],
    'filtered counts only count the filtered Member',
  )
})

test('standby Members are ordered by their latest post, newest first, and Members that never posted come last', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', last_post_seq: 9 }),
    member('a-run', { run_state: 'running', status: 'working', subagent_id: 'sa-a', last_post_seq: 1 }),
    member('b-never', { run_state: 'planned', status: 'queued' }),
    member('c-old', { run_state: 'stopped', status: 'idle', subagent_id: 'sa-c', last_post_seq: 2 }),
    member('d-run', { run_state: 'starting', status: 'working', subagent_id: 'sa-d', last_post_seq: 8 }),
    member('e-new', { run_state: 'stopped', status: 'needs_attention', subagent_id: 'sa-e', last_post_seq: 7 }),
    member('f-never', { run_state: 'unknown', status: 'idle', subagent_id: 'sa-f' }),
    member('g-mid', { run_state: 'stopped', status: 'review', subagent_id: 'sa-g', last_post_seq: 5 }),
  ]
  const { pane } = await openMembers({ swarm: { state: 'active', members } })
  const rowsIn = (key) =>
    [...(pane.querySelector(`[data-member-group="${key}"]`)?.querySelectorAll('[data-member-row]') ?? [])].map((el) =>
      el.getAttribute('data-member-row'),
    )
  assert.deepEqual(rowsIn('active'), ['a-run', 'd-run'], 'active Members keep their order')
  assert.deepEqual(rowsIn('blocked'), ['e-new'], 'who needs an action stands above them')
  assert.deepEqual(rowsIn('standingBy'), ['g-mid', 'c-old', 'b-never', 'f-never'])
  assert.equal(textOf(pane.querySelector('[data-member-group="standingBy"] [role="heading"]')), 'Standing by 4')
})
