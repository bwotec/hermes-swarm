// Pure-data tests for the Plan model (desktop/plugin.js `planModel`): threads, tasks, owners,
// derived task/thread states, old-shape compatibility, unmentioned workers, Member threads, and
// malformed inputs. No DOM, no React.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH } from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)

const member = (name, role = 'worker') => ({ name, role })
const overview = (name, status, role = 'worker') => ({ name, status, role })

test('planModel is exported by name as a pure function that never mutates inputs', () => {
  assert.equal(typeof plugin.planModel, 'function')
  const task = Object.freeze({ title: 'Rewrite checkout form', owner: 'impl-1' })
  const thread = Object.freeze({ title: 'Checkout form', goal: 'Keep input predictable', tasks: Object.freeze([task]) })
  const plan = Object.freeze({
    goal: Object.freeze({ title: 'Make checkout reliable', summary: 'One muted line.' }),
    threads: Object.freeze([thread]),
  })
  const rows = Object.freeze([Object.freeze(overview('impl-1', 'working'))])
  const roster = Object.freeze([Object.freeze(member('coordinator', 'coordinator')), Object.freeze(member('impl-1'))])

  const model = plugin.planModel(plan, rows, roster)
  assert.equal(model.goal.title, 'Make checkout reliable')
  assert.equal(model.threads.length, 1)
  assert.equal(model.tasks.length, 1)
})

test('old-shape Plans match planText/planThreads/planTask today with label-only threads and unthreaded tasks', () => {
  const plan = {
    goal: 'Ship checkout cleanly',
    threads: ['Checkout form', { title: 'API' }, ''],
    tasks: {
      'impl-1': 'Rewrite checkout form',
      'impl-2': { title: 'Add API checks' },
    },
  }
  const roster = [member('coordinator', 'coordinator'), member('impl-1'), member('impl-2')]
  const rows = [overview('impl-1', 'working'), overview('impl-2', 'done')]

  const model = plugin.planModel(plan, rows, roster)

  assert.equal(model.goal.title, plugin.planText(plan.goal))
  assert.equal(model.goal.summary, '')
  assert.equal(
    JSON.stringify(model.threads.map((th) => th.title)),
    JSON.stringify(plugin.planThreads(plan)),
  )
  assert.equal(
    JSON.stringify(model.threads),
    JSON.stringify([
      {
        id: 'thread-0',
        index: 0,
        title: 'Checkout form',
        goal: '',
        tasks: [],
        state: 'Not started',
        stateKey: 'queued',
        done: 0,
        total: 0,
        structured: false,
      },
      {
        id: 'thread-1',
        index: 1,
        title: 'API',
        goal: '',
        tasks: [],
        state: 'Not started',
        stateKey: 'queued',
        done: 0,
        total: 0,
        structured: false,
      },
    ]),
  )
  assert.equal(
    JSON.stringify(model.tasks),
    JSON.stringify([
      {
        title: 'Rewrite checkout form',
        owner: 'impl-1',
        owners: ['impl-1'],
        missing: [],
        threadIndex: null,
        threadId: null,
        status: 'working',
        state: 'Running',
      },
      {
        title: 'Add API checks',
        owner: 'impl-2',
        owners: ['impl-2'],
        missing: [],
        threadIndex: null,
        threadId: null,
        status: 'done',
        state: 'Done',
      },
    ]),
  )
  assert.equal(
    JSON.stringify(model.totals),
    JSON.stringify({ done: 1, review: 0, working: 1, needs_attention: 0, idle: 0, queued: 0, total: 2 }),
  )
})

test('old-shape object goal, object threads, array goal and fallbackGoal match existing Plan readers', () => {
  const objectPlan = {
    goal: { id: 'g1', label: 'Label wins over id' },
    threads: { form: 'Checkout form', api: { title: 'API' } },
    tasks: { 'impl-1': { label: 'Do form' } },
  }
  const roster = [member('impl-1')]
  const model = plugin.planModel(objectPlan, [overview('impl-1', 'review')], roster)

  assert.equal(model.goal.title, plugin.planText(objectPlan.goal))
  assert.equal(model.goal.summary, '')
  assert.equal(
    JSON.stringify(model.threads.map((th) => th.title)),
    JSON.stringify(plugin.planThreads(objectPlan)),
  )
  assert.equal(model.tasks[0].title, plugin.planTask(objectPlan, 'impl-1'))
  assert.equal(model.tasks[0].state, 'In review')

  const arrayGoalPlan = { goal: [1, 2] }
  assert.equal(plugin.planModel(arrayGoalPlan, [], []).goal.title, plugin.planText(arrayGoalPlan.goal))

  const fallback = plugin.planModel({}, [], [], 'Swarm fallback goal')
  assert.equal(JSON.stringify(fallback.goal), JSON.stringify({ title: 'Swarm fallback goal', summary: '' }))
})

test('new-shape Plans derive every Overview status including idle, shared owner states, and every thread-state branch', () => {
  const roster = [
    member('coordinator', 'coordinator'),
    member('m-done'),
    member('m-done-2'),
    member('m-review', 'verifier'),
    member('m-working'),
    member('m-attn'),
    member('m-idle'),
    member('m-queued'),
    member('m-unknown'),
    member('m-missing'),
  ]
  const rows = [
    overview('m-done', 'done'),
    overview('m-done-2', 'done'),
    overview('m-review', 'review', 'verifier'),
    overview('m-working', 'working'),
    overview('m-attn', 'needs_attention'),
    overview('m-idle', 'idle'),
    overview('m-queued', 'queued'),
    overview('m-unknown', 'brand_new_status'),
  ]
  const plan = {
    goal: { title: 'Make checkout reliable', summary: 'One muted line under the title.' },
    threads: [
      {
        title: 'Needs attention beats all',
        goal: 'Unblock immediately',
        tasks: [
          { title: 'Blocked task', owner: 'm-attn' },
          { title: 'Running sibling', owner: 'm-working' },
          { title: 'Finished sibling', owner: 'm-done' },
        ],
      },
      {
        title: 'Moving via working',
        goal: 'Keep shipping',
        tasks: [
          { title: '[done] Looks done in title only', owner: 'm-working' },
          { title: 'Stopped sibling', owner: 'm-idle' },
          { title: 'Done sibling', owner: 'm-done' },
        ],
      },
      {
        title: 'Moving via review',
        tasks: [
          { title: 'Awaiting review', owner: 'm-review' },
          { title: 'Queued sibling', owner: 'm-queued' },
        ],
      },
      {
        title: 'All done',
        goal: 'Completed thread',
        tasks: [
          { title: 'First finished', owner: 'm-done' },
          { title: 'Second finished', owner: 'm-done-2' },
        ],
      },
      {
        title: 'Stopped beats queued and partial done',
        tasks: [
          { title: 'Already done', owner: 'm-done' },
          { title: 'Paused worker', owner: 'm-idle' },
          { title: 'Still queued', owner: 'm-queued' },
        ],
      },
      {
        title: 'Queued with partial done',
        tasks: [
          { title: 'One finished', owner: 'm-done' },
          { title: 'Unknown status', owner: 'm-unknown' },
          { title: 'No overview row', owner: 'm-missing' },
          { title: 'Unowned task' },
        ],
      },
      {
        title: 'Empty thread is Queued not Done',
        tasks: [],
      },
    ],
  }

  const model = plugin.planModel(plan, rows, roster)

  assert.equal(
    JSON.stringify(model.goal),
    JSON.stringify({ title: 'Make checkout reliable', summary: 'One muted line under the title.' }),
  )

  assert.equal(
    JSON.stringify(
      model.threads.map((th) => ({
        title: th.title,
        goal: th.goal,
        state: th.state,
        stateKey: th.stateKey,
        done: th.done,
        total: th.total,
      })),
    ),
    JSON.stringify([
      { title: 'Needs attention beats all', goal: 'Unblock immediately', state: 'Needs attention', stateKey: 'needs_attention', done: 1, total: 3 },
      { title: 'Moving via working', goal: 'Keep shipping', state: 'Moving', stateKey: 'moving', done: 1, total: 3 },
      { title: 'Moving via review', goal: '', state: 'Moving', stateKey: 'moving', done: 0, total: 2 },
      { title: 'All done', goal: 'Completed thread', state: 'Done', stateKey: 'done', done: 2, total: 2 },
      { title: 'Stopped beats queued and partial done', goal: '', state: 'Stopped', stateKey: 'stopped', done: 1, total: 3 },
      { title: 'Queued with partial done', goal: '', state: 'Queued', stateKey: 'queued', done: 1, total: 4 },
      { title: 'Empty thread is Queued not Done', goal: '', state: 'Not started', stateKey: 'queued', done: 0, total: 0 },
    ]),
  )

  // Every Overview status maps to the exact task state word, including idle -> Stopped.
  const stateByTitle = new Map(model.tasks.map((task) => [task.title, { status: task.status, state: task.state }]))
  assert.deepEqual(stateByTitle.get('Blocked task'), { status: 'needs_attention', state: 'Needs attention' })
  assert.deepEqual(stateByTitle.get('Running sibling'), { status: 'working', state: 'Running' })
  assert.deepEqual(stateByTitle.get('[done] Looks done in title only'), { status: 'working', state: 'Running' })
  assert.deepEqual(stateByTitle.get('Awaiting review'), { status: 'review', state: 'In review' })
  assert.deepEqual(stateByTitle.get('First finished'), { status: 'done', state: 'Done' })
  assert.deepEqual(stateByTitle.get('Paused worker'), { status: 'idle', state: 'Stopped' })
  assert.deepEqual(stateByTitle.get('Still queued'), { status: 'queued', state: 'Up next' })
  assert.deepEqual(stateByTitle.get('Unknown status'), { status: 'queued', state: 'Up next' })
  assert.deepEqual(stateByTitle.get('No overview row'), { status: 'queued', state: 'Up next' })
  assert.deepEqual(stateByTitle.get('Unowned task'), { status: 'unassigned', state: 'No owner' })

  // One owner holding several tasks shows that owner's status on every task.
  const workingTasks = model.tasks.filter((task) => task.owner === 'm-working')
  assert.equal(workingTasks.length, 2)
  assert.deepEqual(
    workingTasks.map((task) => task.state),
    ['Running', 'Running'],
  )

  assert.equal(
    JSON.stringify(model.totals),
    JSON.stringify({ done: 6, review: 1, working: 2, needs_attention: 1, idle: 2, queued: 5, total: 17 }),
  )
})

test('owners match roster by exact Member name only: no prefix, case, @, fuzzy, overview-only, or prototype hits', () => {
  const roster = [member('impl-1'), member('impl-10')]
  const rows = [overview('impl-1', 'working'), overview('impl-10', 'done'), overview('ghost', 'working')]
  const plan = {
    threads: [
      {
        title: 'Ownership checks',
        tasks: [
          { title: 'Exact match', owner: 'impl-1' },
          { title: 'Prefix only', owner: 'impl' },
          { title: 'Case mismatch', owner: 'Impl-1' },
          { title: 'Handle with at-sign', owner: '@impl-1' },
          { title: 'Whitespace mismatch', owner: ' impl-1 ' },
          { title: 'Not in roster but in overview', owner: 'ghost' },
          { title: 'Prototype toString', owner: 'toString' },
          { title: 'Prototype constructor', owner: 'constructor' },
          { title: 'Prototype dunder proto', owner: '__proto__' },
        ],
      },
    ],
    tasks: {
      toString: 'Old-shape prototype key',
      'impl-10': 'Old-shape exact key',
    },
  }

  const model = plugin.planModel(plan, rows, roster)
  const byTitle = new Map(model.tasks.map((task) => [task.title, task]))

  assert.equal(byTitle.get('Exact match').owner, 'impl-1')
  assert.equal(byTitle.get('Exact match').state, 'Running')
  for (const title of [
    'Prefix only',
    'Case mismatch',
    'Handle with at-sign',
    'Whitespace mismatch',
    'Not in roster but in overview',
    'Prototype toString',
    'Prototype constructor',
    'Prototype dunder proto',
    'Old-shape prototype key',
  ]) {
    assert.equal(byTitle.get(title).owner, null, title)
    assert.equal(byTitle.get(title).status, 'unassigned', title)
    assert.equal(byTitle.get(title).state, 'No owner', title)
  }
  assert.equal(byTitle.get('Old-shape exact key').owner, 'impl-10')
  assert.equal(byTitle.get('Old-shape exact key').state, 'Done')

  // A real Member literally named `constructor` (valid under MEMBER_NAME_RE) still works safely.
  const ctorModel = plugin.planModel(
    { threads: [{ title: 'Core', tasks: [{ title: 'Build', owner: 'constructor' }] }] },
    [overview('constructor', 'working')],
    [member('constructor')],
  )
  assert.equal(ctorModel.tasks[0].owner, 'constructor')
  assert.equal(ctorModel.tasks[0].state, 'Running')
  assert.equal(ctorModel.threadOf('constructor')?.title, 'Core')
})

test('unmentioned non-Lead workers yield one handle-titled task in no thread; the Lead never does', () => {
  const roster = [
    member('coordinator', 'coordinator'),
    { name: 'lead-alias', role: 'coordinator' },
    member('impl-1', 'worker'),
    member('verifier-1', 'verifier'),
    member('scout-1', 'scout'),
  ]
  const rows = [
    overview('coordinator', 'working', 'coordinator'),
    overview('impl-1', 'working', 'worker'),
    overview('verifier-1', 'review', 'verifier'),
    overview('scout-1', 'idle', 'scout'),
  ]

  // Empty Plan: every non-Lead Member gets one handle task; neither coordinator slot does.
  const empty = plugin.planModel({}, rows, roster)
  assert.equal(
    JSON.stringify(empty.tasks),
    JSON.stringify([
      { title: '@impl-1', owner: 'impl-1', owners: ['impl-1'], missing: [], threadIndex: null, threadId: null, status: 'working', state: 'Running' },
      { title: '@verifier-1', owner: 'verifier-1', owners: ['verifier-1'], missing: [], threadIndex: null, threadId: null, status: 'review', state: 'In review' },
      { title: '@scout-1', owner: 'scout-1', owners: ['scout-1'], missing: [], threadIndex: null, threadId: null, status: 'idle', state: 'Stopped' },
    ]),
  )
  assert.equal(
    JSON.stringify(empty.totals),
    JSON.stringify({ done: 0, review: 1, working: 1, needs_attention: 0, idle: 1, queued: 0, total: 3 }),
  )

  // Partial Plan: only unmentioned workers get a fallback task, after thread and old-shape tasks.
  const partial = plugin.planModel(
    {
      threads: [{ title: 'Form', tasks: [{ title: 'Rewrite form', owner: 'impl-1' }] }],
      tasks: { 'verifier-1': 'Check edge cases' },
    },
    rows,
    roster,
  )
  assert.deepEqual(
    partial.tasks.map((task) => [task.title, task.owner, task.threadIndex]),
    [
      ['Rewrite form', 'impl-1', 0],
      ['Check edge cases', 'verifier-1', null],
      ['@scout-1', 'scout-1', null],
    ],
  )

  // Coordinator-only roster (even with omitted role) yields zero tasks.
  const leadOnly = plugin.planModel({}, [overview('coordinator', 'working', 'coordinator')], [{ name: 'coordinator' }])
  assert.deepEqual(leadOnly.tasks, [])
  assert.equal(leadOnly.totals.total, 0)
})

test('a Member thread resolves open task in a later thread, only done tasks, and no thread task at all', () => {
  const roster = [
    member('coordinator', 'coordinator'),
    member('impl-first'),
    member('impl-later'),
    member('impl-done'),
    member('impl-unthreaded'),
    member('impl-unmentioned'),
  ]
  const rows = [
    overview('impl-first', 'done'),
    overview('impl-later', 'working'),
    overview('impl-done', 'done'),
    overview('impl-unthreaded', 'working'),
    overview('impl-unmentioned', 'queued'),
  ]
  const plan = {
    threads: [
      {
        title: 'First thread',
        tasks: [{ title: 'First task', owner: 'impl-first' }],
      },
      {
        title: 'Second thread',
        tasks: [
          { title: 'Open task in later thread', owner: 'impl-later' },
          { title: 'Done task one', owner: 'impl-done' },
        ],
      },
      {
        title: 'Third thread',
        tasks: [
          { title: 'Second open task', owner: 'impl-later' },
          { title: 'Done task two', owner: 'impl-done' },
        ],
      },
    ],
    tasks: {
      'impl-unthreaded': 'Loose task outside threads',
    },
  }

  const model = plugin.planModel(plan, rows, roster)

  // Open task in a later thread (not thread 0), picking the first such thread (thread 1, not thread 2).
  assert.equal(model.threadOf('impl-later')?.title, 'Second thread')
  assert.equal(model.threadOf('impl-later')?.index, 1)
  assert.equal(model.memberThreads.get('impl-later'), model.threads[1])

  // Only done tasks: falls back to the first thread where it owns any task (thread 1, not thread 2).
  assert.equal(model.threadOf('impl-done')?.title, 'Second thread')
  assert.equal(model.threadOf('impl-done')?.index, 1)
  assert.equal(model.memberThreads.get('impl-done'), model.threads[1])

  // No thread task at all: unthreaded top-level task, unmentioned worker, Lead, and unknown/prototype names -> null.
  assert.equal(model.threadOf('impl-unthreaded'), null)
  assert.equal(model.memberThreads.get('impl-unthreaded'), null)
  assert.equal(model.threadOf('impl-unmentioned'), null)
  assert.equal(model.threadOf('coordinator'), null)
  assert.equal(model.threadOf('ghost'), null)
  assert.equal(model.threadOf('toString'), null)
  assert.equal(model.threadOf('constructor'), null)
  assert.equal(model.threadOf('__proto__'), null)
  assert.equal(model.threadOf(null), null)
})

test('malformed Plan, Overview and roster values never throw and degrade cleanly to labels', () => {
  for (const badPlan of [{}, null, undefined, 'not-an-object', 42, true, ['x']]) {
    const empty = plugin.planModel(badPlan, null, undefined)
    assert.deepEqual(empty.goal, { title: '', summary: '' })
    assert.deepEqual(empty.threads, [])
    assert.deepEqual(empty.tasks, [])
    assert.equal(empty.totals.total, 0)
  }

  const roster = [null, undefined, 42, {}, { name: '' }, { name: 123 }, member('impl-1'), member('impl-2')]
  const rows = [null, undefined, 'bad', {}, { name: '' }, { name: 'impl-1', status: null }, overview('impl-2', 'working')]
  const plan = {
    goal: { title: 'Keep moving', summary: 99 },
    threads: [
      null,
      undefined,
      '',
      'Plain string inside new list',
      42,
      { title: 'Non-list string tasks', tasks: 'not a list' },
      { title: 'Non-list object tasks', tasks: { 'impl-1': 'oops' } },
      { title: 'Non-list number tasks', tasks: 7 },
      { title: 'Null tasks', tasks: null },
      {
        title: 'Mixed task entries',
        goal: null,
        tasks: [
          null,
          undefined,
          '',
          {},
          { title: null },
          'String task label',
          99,
          { title: null, owner: 'impl-2' },
          { title: 'Bad owner type', owner: 123 },
        ],
      },
      { title: null, tasks: [{ title: 'Task in untitled thread', owner: 'impl-2' }] },
    ],
    tasks: 'not a map or list',
  }

  const model = plugin.planModel(plan, rows, roster)

  assert.deepEqual(model.goal, { title: 'Keep moving', summary: '99' })
  assert.deepEqual(
    model.threads.map((th) => [th.title, th.total, th.state]),
    [
      ['Plain string inside new list', 0, 'Not started'],
      ['42', 0, 'Not started'],
      ['Non-list string tasks', 0, 'Not started'],
      ['Non-list object tasks', 0, 'Not started'],
      ['Non-list number tasks', 0, 'Not started'],
      ['Null tasks', 0, 'Not started'],
      ['Mixed task entries', 4, 'Moving'],
      ['', 1, 'Moving'],
    ],
  )
  assert.deepEqual(
    model.threads[6].tasks.map((task) => [task.title, task.owner, task.state]),
    [
      ['String task label', null, 'No owner'],
      ['99', null, 'No owner'],
      ['@impl-2', 'impl-2', 'Running'],
      ['Bad owner type', null, 'No owner'],
    ],
  )
  // impl-1 owned no valid task so it gets its unmentioned fallback task (null status -> Up next).
  const fallback = model.tasks.find((task) => task.owner === 'impl-1')
  assert.deepEqual(fallback, {
    title: '@impl-1',
    owner: 'impl-1',
    owners: ['impl-1'],
    missing: [],
    threadIndex: null,
    threadId: null,
    status: 'queued',
    state: 'Up next',
  })

  // Malformed top-level threads and array/null-entry top-level tasks never throw.
  const badThreads = plugin.planModel({ threads: 'not a list', tasks: ['Loose', { title: 'Owned', owner: 'impl-2' }, null] }, rows, roster)
  assert.deepEqual(badThreads.threads, [])
  assert.deepEqual(
    badThreads.tasks.map((task) => [task.title, task.owner]),
    [
      ['Loose', null],
      ['Owned', 'impl-2'],
      ['@impl-1', 'impl-1'],
    ],
  )

  const nullTaskEntry = plugin.planModel({ tasks: { 'impl-1': null, 'impl-2': 'Kept' } }, rows, roster)
  assert.deepEqual(
    nullTaskEntry.tasks.map((task) => [task.title, task.owner]),
    [
      ['Kept', 'impl-2'],
      ['@impl-1', 'impl-1'],
    ],
  )
})

test('thread.structured is an exact boolean classifying structured vs label-only threads across all Plan shapes', () => {
  const roster = [member('coordinator', 'coordinator'), member('impl-1')]
  const rows = [overview('impl-1', 'working')]

  const mixed = plugin.planModel(
    {
      threads: [
        { tasks: [] },
        'storage',
        { title: 'redaction' },
        { title: 'Empty structured', tasks: [] },
        { title: 'Goal only', goal: 'Soon' },
        { title: 'Active', tasks: [{ title: 'Work', owner: 'impl-1' }] },
        { title: 'Bad tasks', tasks: null },
      ],
    },
    rows,
    roster,
  )

  assert.deepEqual(
    mixed.threads.map((th) => [th.id, th.title, th.structured]),
    [
      ['thread-0', 'storage', false],
      ['thread-1', 'redaction', false],
      ['thread-2', 'Empty structured', true],
      ['thread-3', 'Goal only', true],
      ['thread-4', 'Active', true],
      ['thread-5', 'Bad tasks', false],
    ],
  )
  for (const th of mixed.threads) {
    assert.equal(typeof th.structured, 'boolean', th.title)
  }

  // Object-map label-only threads are always unstructured (`false`).
  const mapPlan = plugin.planModel({ threads: { api: 'API layer' } }, rows, roster)
  assert.deepEqual(
    mapPlan.threads.map((th) => [th.id, th.title, th.structured]),
    [['thread-0', 'api: API layer', false]],
  )
  assert.equal(mapPlan.threads[0].structured, false)

  // A dropped untitled empty thread ahead of a title-only thread and a structured empty thread
  // never shifts `structured` across thread objects.
  const droppedAhead = plugin.planModel(
    {
      threads: [
        { tasks: [] },
        { title: 'Label only' },
        { title: 'Structured empty', tasks: [] },
      ],
    },
    rows,
    roster,
  )
  assert.deepEqual(
    droppedAhead.threads.map((th) => [th.id, th.title, th.structured]),
    [
      ['thread-0', 'Label only', false],
      ['thread-1', 'Structured empty', true],
    ],
  )
})
