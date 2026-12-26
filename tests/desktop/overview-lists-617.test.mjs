// The long lists of the Overview: the first rows and a counted button, what never folds, the order of
// the finished tasks, the group of tasks outside every thread, the short state bar and the two-line cut.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const COPY = {
  en: { overview: 'Overview', more: (n) => `Show ${n} more`, fewer: 'Show fewer', upNext: 'Up next', noOwner: 'No owner', noThread: 'No thread', threads: (n) => (n === 1 ? 'Show 1 more thread' : `Show ${n} more threads`), running: 'Running', done: 'Done' },
  'pt-BR': { overview: 'Visão geral', more: (n) => `Mostrar mais ${n}`, fewer: 'Mostrar menos', upNext: 'Próximas', noOwner: 'Sem dono', noThread: 'Sem frente', threads: (n) => (n === 1 ? 'Mostrar mais 1 frente' : `Mostrar mais ${n} frentes`), running: 'Em execução', done: 'Concluído' },
}

const STATE = {
  working: { status: 'working', state: 'working', run_state: 'running', rule: 'run_active' },
  review: { status: 'review', state: 'waiting', run_state: 'stopped', rule: 'checkpoint_awaiting_review', waiting_on: ['coordinator'] },
  done: { status: 'done', state: 'accepted', run_state: 'stopped', rule: 'latest_post_done' },
  rejected: { status: 'done', state: 'must_act', state_reason: 'rejected', run_state: 'stopped', rule: 'latest_post_done' },
  queued: { status: 'queued', state: 'queued', run_state: 'planned', rule: 'awaiting_start' },
  stopped: { status: 'idle', state: 'must_act', state_reason: 'stopped_without_done', run_state: 'stopped', rule: 'run_ended' },
  asks: { status: 'needs_attention', state: 'waiting', run_state: 'stopped', rule: 'unanswered_question', reason: 'unanswered_question', waiting_on: ['coordinator'], next_actor: 'coordinator' },
  silent: { status: 'needs_attention', state: 'must_act', run_state: 'running', rule: 'run_unconfirmed', reason: 'run_unconfirmed', next_actor: 'coordinator' },
}

const lead = () => member('coordinator', { role: 'coordinator', state: 'lead' })
const worker = (name, kind, extra = {}) => member(name, { ...STATE[kind], ...extra })
/** `n` workers `<prefix>-1..n` of one kind, each with a post of its own. */
const crew = (prefix, n, kind, seqOf = (i) => i) => Array.from({ length: n }, (_, i) => worker(`${prefix}-${i + 1}`, kind, { last_post_seq: seqOf(i + 1), last_post_preview: `note of ${prefix}-${i + 1}` }))
const tasksOf = (members) => members.map((m) => ({ title: `Task ${m.name}`, owner: m.name }))

async function openOverview(spec, options = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Long plan', ...spec, members: [lead(), ...spec.members] }] })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, pane }
}
/** A Plan of one thread that holds one task for each Member. */
const oneThread = (members) => ({ members, plan: { threads: [{ title: 'Work', tasks: tasksOf(members) }] } })

const section = (pane, name) => pane.querySelector(`[data-overview-section="${name}"]`)
const openProgress = async (pane) => click(section(pane, 'progress').querySelector('button[aria-expanded]'))
const more = (pane, list) => pane.querySelector(`[data-list-more="${list}"]`)
/** The task titles of `root` in document order, with each list button as `[list]`. */
const outline = (root) =>
  [...root.querySelectorAll('span[title^="Task "], [data-list-more]')].map((el) => (el.hasAttribute('data-list-more') ? `[${el.getAttribute('data-list-more')}]` : el.getAttribute('title').slice(5)))
const names = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}-${from + i}`)
const threadIds = (pane) => [...section(pane, 'threads').querySelectorAll('[data-thread-card], [data-list-more]')].map((el) => el.getAttribute('data-thread-card') ?? '[threads]')

for (const [language, c] of Object.entries(COPY)) {
  test(`${language}: Running shows 8 of 12 rows; the rest opens under the button and stays after a poll and a tab round trip`, async () => {
    const { env, pane } = await openOverview(oneThread(crew('r', 12, 'working')), { language })
    const running = () => outline(section(pane, 'running'))
    assert.deepEqual(running(), [...names('r', 1, 8), '[running]'])
    assert.equal(textOf(more(pane, 'running')), c.more(4))
    assert.equal(more(pane, 'running').getAttribute('aria-label'), `${c.more(4)} · ${c.running}`)
    assert.equal(more(pane, 'running').getAttribute('aria-expanded'), 'false')

    await click(more(pane, 'running'))
    const all = [...names('r', 1, 8), '[running]', ...names('r', 9, 12)]
    assert.deepEqual(running(), all, 'nothing above the button moves')
    assert.equal(textOf(more(pane, 'running')), c.fewer)
    assert.equal(more(pane, 'running').getAttribute('aria-expanded'), 'true')

    env.backend.addPost('sw1', { author: 'r-1', text: 'going on' })
    await env.tick()
    assert.deepEqual(running(), all, 'after a poll')
    await click(pane.querySelector('[data-tab="board"]'))
    await click(pane.querySelector('[data-tab="overview"]'))
    assert.deepEqual(running(), all, 'after a tab round trip')

    await click(more(pane, 'running'))
    assert.deepEqual(running(), [...names('r', 1, 8), '[running]'])
  })

  test(`${language}: Done, Up next and No owner fold on their own, and each heading keeps its total`, async () => {
    const done = crew('d', 14, 'done', (i) => 100 - i)
    const next = crew('q', 10, 'queued', () => null)
    const spec = oneThread([...done, ...next])
    spec.plan.threads[0].tasks.push(...names('x', 1, 9).map((name) => ({ title: `Task ${name}` })))
    const { env, pane } = await openOverview(spec, { language })
    await openProgress(pane)
    const closed = [...names('d', 1, 8), '[done]', ...names('q', 1, 6), '[queued]', ...names('x', 1, 6), '[unassigned]']
    assert.deepEqual(outline(section(pane, 'progress')), closed)
    assert.deepEqual(['done', 'queued', 'unassigned'].map((list) => textOf(more(pane, list))), [c.more(6), c.more(4), c.more(3)])
    assert.equal(more(pane, 'done').getAttribute('aria-label'), `${c.more(6)} · ${c.done}`)
    const text = textOf(section(pane, 'progress'))
    assert.deepEqual([text.includes(`${c.upNext} · 10`), text.includes(`${c.noOwner} · 9`)], [true, true])

    await click(more(pane, 'done'))
    await click(more(pane, 'queued'))
    const opened = [...names('d', 1, 8), '[done]', ...names('d', 9, 14), ...names('q', 1, 6), '[queued]', ...names('q', 7, 10), ...names('x', 1, 6), '[unassigned]']
    assert.deepEqual(outline(section(pane, 'progress')), opened, 'No owner keeps its own choice')
    await env.tick()
    await click(pane.querySelector('[data-tab="board"]'))
    await click(pane.querySelector('[data-tab="overview"]'))
    assert.deepEqual(outline(section(pane, 'progress')), opened)
  })

  test(`${language}: tasks outside every thread get one last group, which counts in no total`, async () => {
    const crewed = crew('a', 2, 'working')
    const strays = [worker('s-1', 'done', { last_post_seq: 7, last_post_preview: 'stray news' }), worker('s-2', 'working'), worker('s-3', 'queued')]
    const members = [...crewed, ...strays, worker('idle-hand', 'queued')]
    const plan = { threads: [{ title: 'Work', tasks: tasksOf(crewed) }], tasks: tasksOf(strays) }
    const { env, pane } = await openOverview({ members, plan }, { language })
    assert.deepEqual(threadIds(pane), ['thread-0', 'no-thread'])
    const card = pane.querySelector('[data-thread-card="no-thread"]')
    assert.equal(textOf(card).startsWith(c.noThread), true, textOf(card))
    assert.match(textOf(card), /\b1\/3\b/, 'the stand-in of a Member without a task stays out')
    assert.match(textOf(card), /stray news/)
    assert.equal(card.querySelector('[data-thread-state]').getAttribute('data-thread-state'), 'moving')
    assert.deepEqual([...card.querySelectorAll('[data-bar-segment]')].map((el) => el.getAttribute('data-bar-segment')), ['done', 'working', 'rest'])
    assert.equal(pane.querySelector('[data-progress-ring]').getAttribute('data-ring-total'), '6')
    await click(card.querySelector('button[aria-expanded]'))
    assert.deepEqual(outline(card), ['s-1', 's-2', 's-3'])

    await click(pane.querySelector('[data-team-tile="s-2"]'))
    assert.deepEqual(threadIds(pane), ['no-thread'], 'the Team filter reads the group like a thread')
    await click(pane.querySelector('[data-team-tile="all"]'))

    env.backend.setPlan('sw1', { threads: ['Work', 'More'], tasks: Object.fromEntries(members.map((m) => [m.name, `Task ${m.name}`])) })
    await env.tick()
    assert.equal(absent(pane, '[data-thread-card="no-thread"]'), true, 'threads that hold no task leave a flat Plan')
    env.backend.setPlan('sw1', { tasks: tasksOf(members) })
    await env.tick()
    assert.equal(absent(pane, '[data-overview-section="threads"]'), true, 'a Plan without threads stays flat')
  })

  test(`${language}: threads over the limit fold under one button, finished ones first, and the choice stays`, async () => {
    const members = [...crew('d', 3, 'done'), ...crew('q', 9, 'queued'), worker('stray', 'queued')]
    const plan = { threads: members.slice(0, 12).map((m) => ({ title: m.name, tasks: tasksOf([m]) })), tasks: tasksOf([members[12]]) }
    const { env, pane } = await openOverview({ members, plan }, { language })
    const first = [3, 4, 5, 6, 7, 8, 9, 10].map((i) => `thread-${i}`)
    assert.deepEqual(threadIds(pane), [...first, '[threads]', 'no-thread'])
    assert.equal(textOf(more(pane, 'threads')), c.threads(4))
    await click(more(pane, 'threads'))
    const all = [...first, '[threads]', 'thread-0', 'thread-1', 'thread-2', 'thread-11', 'no-thread']
    assert.deepEqual(threadIds(pane), all)
    assert.equal(textOf(more(pane, 'threads')), c.fewer)
    await env.tick()
    await click(pane.querySelector('[data-tab="board"]'))
    await click(pane.querySelector('[data-tab="overview"]'))
    assert.deepEqual(threadIds(pane), all)
    env.backend.setPlan('sw1', { ...plan, threads: plan.threads.slice(0, 9) })
    await env.tick()
    await click(more(pane, 'threads'))
    assert.equal(textOf(more(pane, 'threads')), c.threads(1))
  })
}

test('a thread the reader opened stays in view when another one takes its place', async () => {
  const members = crew('q', 10, 'queued')
  const plan = { threads: members.map((m) => ({ title: m.name, tasks: tasksOf([m]) })) }
  const { env, pane } = await openOverview({ members, plan })
  await click(pane.querySelector('[data-thread-card="thread-7"] button[aria-expanded]'))
  env.backend.setMembers('sw1', [lead(), ...members.slice(0, 9), worker('q-10', 'silent')])
  await env.tick()
  const first = [9, 0, 1, 2, 3, 4, 5, 6].map((i) => `thread-${i}`)
  assert.deepEqual(threadIds(pane), [...first, '[threads]', 'thread-7'])
  assert.equal(textOf(more(pane, 'threads')), COPY.en.threads(1))
  assert.deepEqual(outline(pane.querySelector('[data-thread-card="thread-7"]')), ['q-8'])
  await click(more(pane, 'threads'))
  assert.deepEqual(threadIds(pane), [...first, '[threads]', 'thread-7', 'thread-8'])
})

test('a thread the reader opened stays open and in view when it finishes', async () => {
  const members = crew('w', 10, 'working')
  const plan = { threads: members.map((m) => ({ title: m.name, tasks: tasksOf([m]) })) }
  const { env, pane } = await openOverview({ members, plan })
  await click(pane.querySelector('[data-thread-card="thread-0"] button[aria-expanded]'))
  env.backend.setMembers('sw1', [lead(), worker('w-1', 'done'), ...members.slice(1)])
  await env.tick()
  assert.deepEqual(threadIds(pane), [...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `thread-${i}`), '[threads]', 'thread-0'])
  assert.deepEqual(outline(pane.querySelector('[data-thread-card="thread-0"]')), ['w-1'])
})

test('lists within their limit have no button and keep the order of the Plan', async () => {
  const members = [...crew('r', 7, 'working'), worker('r-8', 'review'), ...crew('q', 6, 'queued')]
  const plan = { threads: Array.from({ length: 8 }, (_, i) => ({ title: `T${i}`, tasks: tasksOf(members.filter((_, k) => k % 8 === i)) })) }
  const { pane } = await openOverview({ members, plan })
  await openProgress(pane)
  assert.equal(absent(pane, '[data-list-more]'), true)
  assert.deepEqual(threadIds(pane), Array.from({ length: 8 }, (_, i) => `thread-${i}`))
})

test('what needs someone never folds, even in the last place of the longest list', async () => {
  const running = [...crew('r', 40, 'working'), worker('waits', 'review', { last_post_seq: 90 })]
  const done = [...crew('d', 30, 'done', (i) => 100 - i), worker('rejected', 'rejected', { last_post_seq: 1 })]
  const loud = [worker('silent', 'silent'), worker('stopped', 'stopped'), ...crew('asks', 9, 'asks')]
  const members = [...running, ...done, ...loud]
  const plan = { threads: members.map((m) => ({ title: m.name, tasks: tasksOf([m]) })) }
  const { pane } = await openOverview({ members, plan })
  await openProgress(pane)
  const inRunning = outline(section(pane, 'running'))
  assert.deepEqual(inRunning, [...names('asks', 1, 9), ...names('r', 1, 7), 'waits', '[running]'], 'every question and the waiting checkpoint are in view')
  const inProgress = outline(section(pane, 'progress'))
  assert.deepEqual(inProgress, [...names('d', 1, 7), 'rejected', '[done]', 'silent', ...names('asks', 1, 9), 'stopped'])
  const shown = [...section(pane, 'threads').querySelectorAll('[data-thread-card]')].map((el) => textOf(el))
  assert.equal(shown.length, 13, 'the nine questions, the silent and the stopped one, the reject and the checkpoint')
  for (const name of ['waits', 'rejected', 'silent', 'stopped', ...names('asks', 1, 9)]) {
    assert.equal(shown.some((text) => text.includes(name)), true, name)
  }
})

test('finished tasks are ordered by the latest post of their owner; ties keep the order of the Plan', async () => {
  const members = [worker('old', 'done', { last_post_seq: 3 }), worker('mute', 'done'), worker('new', 'done', { last_post_seq: 9 }), worker('mid', 'done', { last_post_seq: 5 })]
  const plan = { threads: [{ title: 'Work', tasks: [...tasksOf(members), { title: 'Task new-second', owner: 'new' }] }] }
  const { pane } = await openOverview({ members, plan })
  await openProgress(pane)
  assert.deepEqual(outline(section(pane, 'progress')), ['new', 'new-second', 'mid', 'old', 'mute'])
})

test('a link that has the focus in Done keeps it when a newer finished task arrives above', async () => {
  const members = [worker('a', 'done', { last_post_seq: 1, last_post_preview: 'first' }), worker('b', 'working', { last_post_seq: 2, last_post_preview: 'second' })]
  const { env, pane } = await openOverview({ ...oneThread(members), posts: [{ author: 'a', text: 'first' }, { author: 'b', text: 'second' }] })
  await openProgress(pane)
  const link = section(pane, 'progress').querySelector('[data-preview-seq="1"]')
  await act(async () => link.focus())
  env.backend.setMembers('sw1', [lead(), members[0], worker('b', 'done', { last_post_seq: 2, last_post_preview: 'second' })])
  await env.tick()
  assert.deepEqual(outline(section(pane, 'progress')), ['b', 'a'])
  assert.equal(document.activeElement?.getAttribute('data-preview-seq'), '1')
})

test('a short bar groups its segments: done, working, attention, rest', async () => {
  const kinds = { five: ['done', 'working', 'done', 'queued', 'done'], six: ['stopped', 'review', 'asks', 'done', 'queued', 'working'] }
  const members = Object.entries(kinds).flatMap(([id, list]) => list.map((kind, i) => worker(`${id}-${i}`, kind)))
  const plan = { threads: Object.keys(kinds).map((id) => ({ title: id, tasks: tasksOf(members.filter((m) => m.name.startsWith(id))) })) }
  const { pane } = await openOverview({ members, plan })
  const bar = (id) => [...pane.querySelectorAll(`[data-thread-card="${id}"] [data-bar-segment]`)].map((el) => el.getAttribute('data-bar-segment'))
  assert.deepEqual(bar('thread-0'), ['done', 'done', 'done', 'working', 'rest'])
  assert.deepEqual(bar('thread-1'), ['done', 'working', 'attention', 'attention', 'rest', 'rest'])
})

test('a task title and a note are cut after two lines, and the hover holds the full text', async () => {
  const title = 'Task that moves every reader of the old framing to the new parser without losing one test of the suite'
  const note = `[checkpoint] ${'the reader moves on '.repeat(12)}`.trim()
  const members = [worker('w', 'working', { last_post_seq: 1, last_post_preview: note.slice(0, 120) })]
  const { pane } = await openOverview({ members, plan: { threads: [{ title: 'Work', tasks: [{ title, owner: 'w' }] }] }, posts: [{ author: 'w', text: note }] })
  const running = section(pane, 'running')
  const thread = pane.querySelector('[data-thread-card="thread-0"]')
  const cut = (el) => ({ lines: el.style.webkitLineClamp, display: el.style.display, overflow: el.style.overflow, oneLine: el.style.whiteSpace === 'nowrap' })
  const two = { lines: '2', display: '-webkit-box', overflow: 'hidden', oneLine: false }
  for (const root of [running, thread]) {
    const noteEl = [...root.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') === note)
    assert.equal(Boolean(noteEl), true, 'the hover holds the whole post')
    assert.deepEqual(cut(noteEl), two)
  }
  const titleEl = [...running.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') === title)
  assert.deepEqual(cut(titleEl), two)
})
