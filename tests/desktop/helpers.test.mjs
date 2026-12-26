// The pane's DOM-free helpers, exported by name so later work can test Plan, layout and replay
// maths with plain data. Every comparison is on plain values: no DOM, no React.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const t = (key, vars) => plugin.translate('en', key, vars)

test('createStore merges patches, calls listeners, and stops after unsubscribe', () => {
  const store = plugin.createStore({ a: 1 })
  let calls = 0
  const off = store.subscribe(() => {
    calls += 1
  })
  store.set({ b: 2 })
  store.set((prev) => ({ a: prev.a + 1 }))
  off()
  store.set({ c: 3 })
  assert.deepEqual(store.get(), { a: 2, b: 2, c: 3 })
  assert.equal(calls, 2)
})

test('fullDetail and deltaDetail keep the newest sequence and append only fresh posts', () => {
  const full = plugin.fullDetail('sw1', { rev: 3, head_seq: 5, swarm: { title: 'Ship' }, messages: [{ seq: 4 }, { seq: 5 }], has_more: true })
  assert.deepEqual(full, {
    id: 'sw1',
    rev: 3,
    headSeq: 5,
    lastSeq: 5,
    swarm: { title: 'Ship' },
    plan: {},
    overview: undefined,
    stall: undefined,
    stallEpisode: null,
    leadEnded: null,
    leadActivity: null,
    liveActions: null,
    members: [],
    runs: [],
    messages: [{ seq: 4 }, { seq: 5 }],
    olderAvailable: true,
  })
  const next = plugin.deltaDetail(full, { rev: 4, head_seq: 7, swarm: { title: 'Ship' }, messages: [{ seq: 5 }, { seq: 6 }, { seq: 7 }] })
  assert.deepEqual(next.messages, [{ seq: 4 }, { seq: 5 }, { seq: 6 }, { seq: 7 }])
  assert.equal(next.lastSeq, 7)
  assert.equal(next.olderAvailable, true)
  assert.equal(plugin.deltaDetail(next, { rev: 5, head_seq: 7, messages: [] }).lastSeq, 7)
})

test('errorKey reads the backend code from a parsed body, a string body or the message', () => {
  assert.equal(plugin.errorKey({ body: { detail: { code: 'not_found' } } }), 'error.not_found')
  assert.equal(plugin.errorKey({ body: '{"detail":{"code":"bad_request"}}' }), 'error.bad_request')
  assert.equal(plugin.errorKey({ message: '503 {"code": "db_unavailable"}' }), 'error.db_unavailable')
  assert.equal(plugin.errorKey({ body: { detail: { code: 'teapot' } } }), 'error.generic')
  assert.equal(plugin.errorKey(null), 'error.generic')
})

test('the Plan readers turn free-form values into text', () => {
  assert.equal(plugin.planText('Ship it'), 'Ship it')
  assert.equal(plugin.planText({ id: 'x', label: 'Label wins over id' }), 'Label wins over id')
  assert.equal(plugin.planText([1, 2]), '[1,2]')
  assert.equal(plugin.planText(null), '')
  assert.deepEqual(plugin.planThreads({ threads: ['Form', { title: 'API' }, ''] }), ['Form', 'API'])
  assert.deepEqual(plugin.planThreads({ threads: { form: 'Checkout form' } }), ['form: Checkout form'])
  assert.deepEqual(plugin.planThreads({}), [])
  assert.equal(plugin.planTask({ tasks: { 'impl-1': { title: 'Rewrite' } } }, 'impl-1'), 'Rewrite')
  assert.equal(plugin.planTask({ tasks: ['Rewrite'] }, 'impl-1'), '')
})

test('byUrgency puts the Lead\'s next action first and keeps the API order among equals', () => {
  const rows = [
    { name: 'a', status: 'done' },
    { name: 'b', status: 'working' },
    { name: 'c', status: 'mystery' },
    { name: 'd', status: 'needs_attention' },
    { name: 'e', status: 'working' },
  ]
  assert.deepEqual(plugin.byUrgency(rows).map((row) => row.name), ['d', 'b', 'e', 'a', 'c'])
  assert.deepEqual(rows.map((row) => row.name), ['a', 'b', 'c', 'd', 'e'], 'a sorted copy')
})

test('labelOf translates a known value and passes an unknown one through', () => {
  assert.equal(plugin.labelOf(t, 'status', 'needs_attention'), 'Needs attention')
  assert.equal(plugin.labelOf(t, 'status', 'brand_new'), 'brand_new')
  assert.equal(plugin.labelOf(t, 'status', undefined), '')
})

test('postSegments splits Mentions and #seq references out of the text', () => {
  assert.deepEqual(plugin.postSegments('hi @Impl-1 see #12. mail a@b.io'), [
    { text: 'hi ' },
    { text: '@Impl-1', mention: 'impl-1' },
    { text: ' see ' },
    { text: '#12', seq: 12 },
    { text: '. mail a@b.io' },
  ])
  assert.deepEqual(plugin.postSegments(null), [])
})

test('preview cuts a long post with an ellipsis and leaves a short one alone', () => {
  assert.equal(plugin.preview('short'), 'short')
  const cut = plugin.preview(`${'x'.repeat(119)} ${'y'.repeat(20)}`)
  assert.equal(cut, `${'x'.repeat(119)}…`)
})

test('formatTime is empty without a number', () => {
  assert.equal(plugin.formatTime(undefined, 'en'), '')
  assert.equal(typeof plugin.formatTime(1_800_000_000, 'en'), 'string')
})

test('statusSummary writes the counts, the Stall and who needs a decision', () => {
  const detail = {
    id: 'sw1',
    swarm: { title: 'Ship' },
    stall: { stalled: true, reason: 'idle_unfinished_work' },
    overview: {
      counts: { working: 1, needs_attention: 1, idle: 1 },
      members: [
        { name: 'impl-1', status: 'working', rule: 'r1' },
        { name: 'verifier', status: 'needs_attention', rule: 'r2' },
        { name: 'impl-2', status: 'idle', rule: 'run_ended' },
      ],
    },
  }
  assert.equal(
    plugin.statusSummary(detail, t),
    [
      'Swarm Board status for "Ship" (sw1): 1 working, 0 in review, 1 needs attention, 0 done, 1 stopped, 0 queued.',
      'Stalled: idle_unfinished_work.',
      '@verifier: Needs attention (rule: r2)',
      '@impl-2: Stopped (rule: run_ended)',
      'Please read the Board and decide the next step.',
    ].join('\n'),
  )
})

test('isActive and paneOnScreen read plain state', () => {
  assert.equal(plugin.isActive({ state: 'active' }), true)
  assert.equal(plugin.isActive({ state: 'closed' }), false)
  assert.equal(plugin.paneOnScreen({ paneOpen: true, paneShown: true, docHidden: false }), true)
  assert.equal(plugin.paneOnScreen({ paneOpen: true, paneShown: true, docHidden: true }), false)
})

const tOf = (language) => (key, vars) => plugin.translate(language, key, vars)

for (const [language, expected] of [
  [
    'en',
    [
      'Swarm Board status for "Release checklist" (sw-closed): 0 working, 0 in review, 0 need attention, 2 done, 0 stopped, 0 queued.',
      'Please read the Board and decide the next step.',
    ].join('\n'),
  ],
  [
    'pt-BR',
    [
      'Status do Swarm Board para "Release checklist" (sw-closed): 0 trabalhando, 0 em revisão, 0 precisam de atenção, 2 concluídos, 0 parados, 0 na fila.',
      'Leia o Board e decida o próximo passo.',
    ].join('\n'),
  ],
]) {
  test(`statusSummary (${language}): omits the Lead on a closed Swarm when all workers are done`, () => {
    const detail = {
      id: 'sw-closed',
      swarm: { title: 'Release checklist', state: 'closed' },
      stall: { stalled: false, reason: null },
      overview: {
        counts: { working: 0, review: 0, needs_attention: 0, done: 2, idle: 0, queued: 0 },
        members: [
          { name: 'coordinator', status: 'idle', rule: 'swarm_closed' },
          { name: 'impl-1', status: 'done', rule: 'latest_post_done' },
          { name: 'verifier', status: 'done', rule: 'latest_post_done' },
        ],
      },
    }
    assert.equal(plugin.statusSummary(detail, tOf(language)), expected)
  })
}

for (const [language, expected] of [
  [
    'en',
    [
      'Swarm Board status for "Billing retries" (sw-abandoned): 0 working, 0 in review, 0 need attention, 2 done, 0 stopped, 0 queued.',
      'Please read the Board and decide the next step.',
    ].join('\n'),
  ],
  [
    'pt-BR',
    [
      'Status do Swarm Board para "Billing retries" (sw-abandoned): 0 trabalhando, 0 em revisão, 0 precisam de atenção, 2 concluídos, 0 parados, 0 na fila.',
      'Leia o Board e decida o próximo passo.',
    ].join('\n'),
  ],
]) {
  test(`statusSummary (${language}): omits the Lead on an abandoned Swarm`, () => {
    const detail = {
      id: 'sw-abandoned',
      swarm: { title: 'Billing retries', state: 'abandoned' },
      stall: { stalled: false, reason: null },
      overview: {
        counts: { working: 0, review: 0, needs_attention: 0, done: 2, idle: 0, queued: 0 },
        members: [
          { name: 'coordinator', status: 'idle', rule: 'swarm_closed' },
          { name: 'impl-1', status: 'done', rule: 'latest_post_done' },
          { name: 'verifier', status: 'done', rule: 'latest_post_done' },
        ],
      },
    }
    assert.equal(plugin.statusSummary(detail, tOf(language)), expected)
  })
}

for (const [language, expected] of [
  [
    'en',
    [
      'Swarm Board status for "Release checklist" (sw-closed-stopped): 0 working, 0 in review, 0 need attention, 1 done, 1 stopped, 0 queued.',
      '@impl-1: Stopped (rule: run_ended)',
      'Please read the Board and decide the next step.',
    ].join('\n'),
  ],
  [
    'pt-BR',
    [
      'Status do Swarm Board para "Release checklist" (sw-closed-stopped): 0 trabalhando, 0 em revisão, 0 precisam de atenção, 1 concluído, 1 parado, 0 na fila.',
      '@impl-1: Parado (regra: run_ended)',
      'Leia o Board e decida o próximo passo.',
    ].join('\n'),
  ],
]) {
  test(`statusSummary (${language}): lists a stopped worker on a closed Swarm without listing the Lead`, () => {
    const detail = {
      id: 'sw-closed-stopped',
      swarm: { title: 'Release checklist', state: 'closed' },
      stall: { stalled: false, reason: null },
      overview: {
        counts: { working: 0, review: 0, needs_attention: 0, done: 1, idle: 1, queued: 0 },
        members: [
          { name: 'coordinator', status: 'idle', rule: 'swarm_closed' },
          { name: 'impl-1', status: 'idle', rule: 'run_ended' },
          { name: 'verifier', status: 'done', rule: 'latest_post_done' },
        ],
      },
    }
    assert.equal(plugin.statusSummary(detail, tOf(language)), expected)
  })
}

for (const [status, rule] of [
  ['needs_attention', 'stopped_with_unread_mentions'],
  ['review', 'checkpoint_awaiting_review'],
]) {
  for (const [language, expected] of [
    [
      'en',
      [
        `Swarm Board status for "Release checklist" (sw-lead-${status}): 1 working, 0 in review, 0 need attention, 0 done, 0 stopped, 0 queued.`,
        'Please read the Board and decide the next step.',
      ].join('\n'),
    ],
    [
      'pt-BR',
      [
        `Status do Swarm Board para "Release checklist" (sw-lead-${status}): 1 trabalhando, 0 em revisão, 0 precisam de atenção, 0 concluídos, 0 parados, 0 na fila.`,
        'Leia o Board e decida o próximo passo.',
      ].join('\n'),
    ],
  ]) {
    test(`statusSummary (${language}): omits the Lead in ${status} regardless of rule or status`, () => {
      const detail = {
        id: `sw-lead-${status}`,
        swarm: { title: 'Release checklist', state: 'active' },
        stall: { stalled: false, reason: null },
        overview: {
          counts: { working: 1, review: 0, needs_attention: 0, done: 0, idle: 0, queued: 0 },
          members: [
            { name: 'coordinator', status, rule },
            { name: 'impl-1', status: 'working', rule: 'run_active' },
          ],
        },
      }
      assert.equal(plugin.statusSummary(detail, tOf(language)), expected)
    })
  }
}

for (const [leadStatus, leadRule] of [
  ['working', 'run_active'],
  ['done', 'latest_post_done'],
]) {
  for (const [language, expected] of [
    [
      'en',
      [
        `Swarm Board status for "Release checklist" (sw-active-${leadStatus}): 1 working, 0 in review, 1 needs attention, 0 done, 0 stopped, 0 queued.`,
        '@verifier: Needs attention (rule: ended_with_unread)',
        'Please read the Board and decide the next step.',
      ].join('\n'),
    ],
    [
      'pt-BR',
      [
        `Status do Swarm Board para "Release checklist" (sw-active-${leadStatus}): 1 trabalhando, 0 em revisão, 1 precisa de atenção, 0 concluídos, 0 parados, 0 na fila.`,
        '@verifier: Precisa de atenção (regra: ended_with_unread)',
        'Leia o Board e decida o próximo passo.',
      ].join('\n'),
    ],
  ]) {
    test(`statusSummary (${language}): active Swarm with Lead ${leadStatus} keeps the same summary`, () => {
      const detail = {
        id: `sw-active-${leadStatus}`,
        swarm: { title: 'Release checklist', state: 'active' },
        stall: { stalled: false, reason: null },
        overview: {
          counts: { working: 1, review: 0, needs_attention: 1, done: 0, idle: 0, queued: 0 },
          members: [
            { name: 'coordinator', role: 'coordinator', status: leadStatus, rule: leadRule },
            { name: 'impl-1', role: 'worker', status: 'working', rule: 'run_active' },
            { name: 'verifier', role: 'verifier', status: 'needs_attention', rule: 'ended_with_unread' },
          ],
        },
      }
      assert.equal(plugin.statusSummary(detail, tOf(language)), expected)
    })
  }
}

for (const [language, expected] of [
  [
    'en',
    [
      'Swarm Board status for "Release checklist" (sw-role-coord): 0 working, 0 in review, 0 need attention, 1 done, 1 stopped, 0 queued.',
      '@helper: Stopped (rule: run_ended)',
      'Please read the Board and decide the next step.',
    ].join('\n'),
  ],
  [
    'pt-BR',
    [
      'Status do Swarm Board para "Release checklist" (sw-role-coord): 0 trabalhando, 0 em revisão, 0 precisam de atenção, 1 concluído, 1 parado, 0 na fila.',
      '@helper: Parado (regra: run_ended)',
      'Leia o Board e decida o próximo passo.',
    ].join('\n'),
  ],
]) {
  test(`statusSummary (${language}): still lists a non-Lead member whose role is coordinator`, () => {
    const detail = {
      id: 'sw-role-coord',
      swarm: { title: 'Release checklist', state: 'closed' },
      stall: { stalled: false, reason: null },
      overview: {
        counts: { working: 0, review: 0, needs_attention: 0, done: 1, idle: 1, queued: 0 },
        members: [
          { name: 'helper', role: 'coordinator', status: 'idle', rule: 'run_ended' },
          { name: 'impl-1', role: 'worker', status: 'done', rule: 'latest_post_done' },
        ],
      },
    }
    assert.equal(plugin.statusSummary(detail, tOf(language)), expected)
  })
}
