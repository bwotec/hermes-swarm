// The two lines of a task row on the Overview: the title alone, then time, state, owners and run timer. jsdom has no
// layout, so these tests read the structure and the styles that make the lines.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, openPane, run, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const NOW = 1_800_002_340 // 05:39:00 in the harness zone (UTC-3)
const LONG = 'Resize the photos of the whole catalogue, also those of the old shop, and check each one on a phone and on a wide screen'
const works = { status: 'working', rule: 'run_active', state: 'working', run_state: 'running' }
const delivered = { status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict', verdict: { kind: 'none', seq: null, by: [], pending: [] }, run_state: 'stopped' }
const retired = { status: 'done', rule: 'member_killed', state: 'retired', run_state: 'killed', killed_at: NOW - 5 }
const queued = { status: 'queued', rule: 'awaiting_start', state: 'queued', run_state: 'planned' }
const time = (start, end = null, reopened = false) => ({ start: NOW - start, end: end === null ? null : NOW - end, reopened })

const TASKS = [
  { title: 'Count the screens', owner: 'coder-1' },
  { title: LONG, owner: ['writer-1', 'coder-2'] },
  { title: 'Pay by card', owner: 'coder-3' },
  { title: 'Read the texts', owner: 'writer-2' },
  { title: 'Write the receipts', owner: ['writer-1', 'coder-4'] },
  { title: 'Send the notice', owner: 'reviewer-1' },
  { title: 'Print the menus', owner: ['designer-1', 'designer-2'] },
  { title: 'Choose the cover' },
]
const TIMES = {
  'Count the screens': time(3000, 600, true),
  [LONG]: time(3000),
  'Pay by card': time(3000),
  'Read the texts': time(3000, 600),
}

async function openRows({ language = 'en', tasks = TIMES } = {}) {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('coder-1', { ...works, last_post_seq: 1, last_post_preview: 'Going on.', last_action: { at: NOW - 60, kind: 'run' } }),
    member('coder-2', works),
    member('writer-1', delivered),
    member('coder-3', { status: 'needs_attention', run_state: 'stopped', rule: 'unanswered_question', reason: 'unanswered_question', waiting_on: ['coder-1'], next_actor: 'coder-1' }),
    member('writer-2', delivered),
    member('coder-4', retired),
    member('reviewer-1', queued),
  ]
  const env = await setup({
    language,
    now: NOW,
    swarms: [
      {
        id: 'sw1',
        title: 'Cakes',
        plan: { goal: 'Cakes on the web', threads: [{ id: 'shop', title: 'Shop', tasks: TASKS }] },
        members,
        runs: [run('coder-1', { started_at: NOW - 120, ended_at: null }), run('coder-2', { started_at: NOW - 60, ended_at: null })],
        posts: [{ author: 'coder-1', text: 'Going on.' }],
        thread_times: { shop: { ...time(3000), tasks } },
        task_counts: { shop: { 'Count the screens': { done: 78, total: 80, unit: 'screens', at: NOW } } },
      },
    ],
  })
  const { backend } = env
  const { overview } = backend
  const actionOf = new Map(members.map((m) => [m.name, m.last_action]))
  backend.overview = (record) => {
    const sent = overview(record)
    return { ...sent, actions: true, members: sent.members.map((row) => (actionOf.get(row.name) ? { ...row, last_action: actionOf.get(row.name) } : row)) }
  }
  const pane = await openPane(env)
  await click(button(pane, /Cakes/))
  await env.tick()
  for (const toggle of pane.querySelectorAll('[data-overview-section="progress"] button[aria-expanded="false"], [data-thread-card] button[aria-expanded="false"]')) await click(toggle)
  return { env, pane }
}

const PARTS = [
  ['time', '[data-task-times]'],
  ['state', '[data-status]'],
  ['missing', '[data-owners-missing]'],
  ['owners', '[data-owner-chip]'],
  ['timer', '[data-run-timer]'],
]
const partOf = (el) => PARTS.filter(([, selector]) => el.matches(selector) || el.querySelector(selector) !== null).map(([part]) => part).join('+')
const headsOf = (root, title) => [...root.querySelectorAll('span[title]')].filter((el) => el.getAttribute('title') === title).map((el) => el.parentElement)
/** The lines of a head: the text of the first, then the parts of each other child in their order. */
const linesOf = (head) => [textOf(head.firstElementChild), ...[...head.children].slice(1).map((line) => [...line.children].map(partOf))]
const placesOf = (pane) => ({
  running: pane.querySelector('[data-overview-section="running"]'),
  progress: pane.querySelector('[data-overview-section="progress"]'),
  thread: pane.querySelector('[data-thread-card="thread-0"]'),
})

const ROWS = [
  ['Count the screens', ['running'], ['time', 'owners', 'timer']],
  [LONG, ['running'], ['time', 'missing', 'owners', 'timer']],
  ['Pay by card', ['running'], ['time', 'state', 'owners']],
  ['Read the texts', ['progress'], ['time', 'owners']],
  ['Write the receipts', ['progress'], ['state', 'missing', 'owners']],
  ['Send the notice', ['progress'], ['owners']],
  ['Print the menus', ['progress'], ['missing']],
  ['Choose the cover', ['progress'], ['state']],
]
for (const language of ['en', 'pt-BR']) {
  test(`${language}: in every list the title has the first line to itself, and one line after it has the rest in its order`, async () => {
    const { pane } = await openRows({ language })
    const places = placesOf(pane)
    for (const [title, lists, parts] of ROWS) {
      for (const list of lists) assert.deepEqual(headsOf(places[list], title).map(linesOf), [[title, parts]], `${list}: ${title}`)
      // The rows of an open thread have no run timer.
      const inThread = parts.filter((part) => part !== 'timer')
      assert.deepEqual(headsOf(places.thread, title).map(linesOf), [[title, inThread]], `thread: ${title}`)
    }
  })
}

test('each of the two lines takes the whole width, and what breaks in the second one ends at the right edge', async () => {
  const { pane } = await openRows()
  const [head] = headsOf(placesOf(pane).running, LONG)
  const [title, rest] = head.children
  assert.deepEqual([head.style.flexWrap, title.style.flexBasis, rest.style.flexBasis], ['wrap', '100%', '100%'])
  assert.equal(title.style.webkitLineClamp, '2')
  const names = rest.querySelector('[data-owner-chip="coder-2"]').parentElement
  assert.deepEqual([rest, names].map((el) => [el.style.flexWrap, el.style.justifyContent]), [['wrap', 'flex-end'], ['wrap', 'flex-end']])
  assert.equal(rest.style.textAlign, 'right', 'a time that breaks in itself')
})

test('a time breaks between its parts first, and inside a part only when that is wider than the row', async () => {
  const { pane } = await openRows()
  const rows = placesOf(pane).running
  const cases = [
    ['Count the screens', ['4:49 AM–5:29 AM · ', '40 min 00 s · ', 'reopened'], 'calc(100% - 0.45em)'],
    [LONG, ['start 4:49 AM · ', 'running 50:00'], '100%'],
  ]
  for (const [title, parts, room] of cases) {
    const [head] = headsOf(rows, title)
    const times = head.querySelector('[data-task-times]')
    // Between the parts: a `wbr` after each separator, and no other break where the text of the row does not wrap.
    const between = ['']
    for (const node of times.childNodes) node.nodeName === 'WBR' ? between.push('') : (between[between.length - 1] += node.textContent.replaceAll('\u202f', ' '))
    assert.deepEqual(between, parts)
    assert.equal(times.closest('[style*="nowrap"]') === times.parentElement, true)
    // Inside: both parts may wrap. The second is a box, so it goes to the next line whole first.
    const [start, length] = [...times.children].filter((el) => el.nodeName !== 'WBR')
    assert.deepEqual([start, length].map((el) => el.style.whiteSpace), ['normal', 'normal'])
    assert.deepEqual([start.style.display, length.style.display, length.style.maxWidth], ['', 'inline-block', room])
    // The separator of the first part does not leave the last word, so no line starts with it.
    assert.deepEqual([start.lastElementChild.textContent, start.lastElementChild.style.whiteSpace], [' · ', 'nowrap'])
    assert.equal(length.textContent.includes('·'), false)
  }
})

test('the count, the last action and the latest post stay below the two lines, in this order', async () => {
  const { pane } = await openRows()
  const [head] = headsOf(placesOf(pane).running, 'Count the screens')
  const below = [...head.parentElement.children].slice(2)
  assert.deepEqual(below.map((el) => el.style.gridColumn), ['2', '2', '2'])
  assert.deepEqual(
    below.map((el) => (el.hasAttribute('data-task-count') ? 'count' : el.hasAttribute('data-member-action') ? 'action' : textOf(el))),
    ['count', 'action', 'Going on. · #1'],
  )
})

test('a row that gets a time keeps its title where it was', async () => {
  const { env, pane } = await openRows({ tasks: {} })
  const lines = () => headsOf(placesOf(pane).running, 'Count the screens').map(linesOf)
  assert.deepEqual(lines(), [['Count the screens', ['owners', 'timer']]])
  env.backend.swarm('sw1').thread_times = { shop: { ...time(3000), tasks: TIMES } }
  env.backend.addPost('sw1', { author: 'coder-2', text: 'A new answer.' })
  await env.tick()
  assert.deepEqual(lines(), [['Count the screens', ['time', 'owners', 'timer']]])
})
