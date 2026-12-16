// Plan thread preview label reads "Last update" ("Última atualização" in pt-BR)
// when a done thread has no working owner or a moving thread's newest preview belongs to a
// non-working owner, while keeping preview text, hover title, and #seq links unchanged.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  absent,
  button,
  cleanup,
  click,
  member,
  openPane,
  setup,
  textOf,
} from './harness.mjs'

const { MESSAGES } = await import(pathToFileURL(PLUGIN_PATH).href)

const activeEnvs = []

afterEach(async () => {
  await cleanup()
  for (const env of activeEnvs.splice(0)) env.unload()
})

async function openOverview(swarm = {}, options = {}) {
  const env = await setup({
    ...options,
    swarms: [{ id: 'sw1', title: 'Ship checkout', ...swarm }],
  })
  activeEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, /Ship checkout/))
  await env.tick()
  return { env, pane }
}

const section = (pane, name) => pane.querySelector(`[data-overview-section="${name}"]`)
const threadCard = (pane, id) => pane.querySelector(`[data-thread-card="${id}"]`)

/** The preview `span[title]` carrying the `<strong>` label inside a thread card, or null. */
function previewSpan(card) {
  return [...card.querySelectorAll('span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
}

/** Visible text of the preview label (`<strong>`) inside a thread card, or null. */
function previewLabel(card) {
  const span = previewSpan(card)
  return span ? textOf(span.querySelector('strong')) : null
}

// -- 1. Criterion 1: done thread with all owners stopped ---------------------------------------

test('done thread with all owners stopped shows Last update, keeps preview, hover title, and #seq Board jump', async () => {
  const alphaRaw = '@coordinator [done] Built parser fixtures'
  const betaRaw = '@coordinator [done] Shipped `src/checkout/pay.ts` with tests (#1)'

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Payments',
          goal: 'Finalize payment pipeline',
          tasks: [
            { title: 'Build fixtures', owner: 'alpha' },
            { title: 'Ship pay module', owner: 'beta' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('alpha', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 1, last_post_preview: alphaRaw }),
      member('beta', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 2, last_post_preview: betaRaw }),
    ],
    posts: [
      { author: 'alpha', text: alphaRaw },
      { author: 'beta', text: betaRaw },
    ],
  })

  const card = threadCard(pane, 'thread-0')
  assert.equal(card !== null, true, 'thread-0 card rendered')
  assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 state is done')

  const span = previewSpan(card)
  assert.equal(span !== null, true, 'thread-0 preview span rendered')
  assert.equal(previewLabel(card), 'Last update')
  assert.equal(textOf(span), 'Last update Shipped src/checkout/pay.ts with tests (#1)')
  assert.equal(span.getAttribute('title'), betaRaw)

  const seqLink = card.querySelector('[data-preview-seq="2"]')
  assert.equal(seqLink !== null, true, '#2 preview link exists')
  await click(seqLink)
  assert.equal(pane.querySelector('[data-tab="board"]')?.getAttribute('aria-selected'), 'true', '#2 opens Board')
  assert.equal(pane.querySelector('[data-seq="2"]')?.getAttribute('data-focused'), 'true', '#2 focuses post 2 on Board')
})

// -- 2. Criterion 2: done thread with an open-Run owner keeps Now ------------------------------

test('done thread with an open-Run owner (status done, run_state running) keeps Now', async () => {
  const alphaRaw = '@coordinator [done] Posted report while run stays open'

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Reporting',
          tasks: [{ title: 'Post final summary', owner: 'alpha' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('alpha', {
        status: 'done',
        run_state: 'running',
        rule: 'done_post_run_open',
        last_post_seq: 1,
        last_post_preview: alphaRaw,
      }),
    ],
    posts: [{ author: 'alpha', text: alphaRaw }],
  })

  const card = threadCard(pane, 'thread-0')
  assert.equal(card !== null, true, 'thread-0 card rendered')
  assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 state is done')

  const span = previewSpan(card)
  assert.equal(span !== null, true, 'thread-0 preview span rendered')
  assert.equal(previewLabel(card), 'Now')
  assert.equal(textOf(span), 'Now Posted report while run stays open')
  assert.equal(span.getAttribute('title'), alphaRaw)
  assert.equal(card.querySelector('[data-preview-seq="1"]') !== null, true, '#1 preview link exists')
})

test('done thread with an open-Run owner (older post) and a stopped done owner (newer post) still keeps Now', async () => {
  const alphaRaw = '@coordinator [done] Alpha finished early while run stayed open'
  const betaRaw = '@coordinator [done] Beta finalized release notes'

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Release notes',
          tasks: [
            { title: 'Collect highlights', owner: 'alpha' },
            { title: 'Publish notes', owner: 'beta' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('alpha', {
        status: 'done',
        run_state: 'running',
        rule: 'done_post_run_open',
        last_post_seq: 1,
        last_post_preview: alphaRaw,
      }),
      member('beta', {
        status: 'done',
        run_state: 'stopped',
        rule: 'done_post',
        last_post_seq: 2,
        last_post_preview: betaRaw,
      }),
    ],
    posts: [
      { author: 'alpha', text: alphaRaw },
      { author: 'beta', text: betaRaw },
    ],
  })

  const card = threadCard(pane, 'thread-0')
  assert.equal(card !== null, true, 'thread-0 card rendered')
  assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 state is done')

  const span = previewSpan(card)
  assert.equal(span !== null, true, 'thread-0 preview span rendered')
  assert.equal(previewLabel(card), 'Now')
  assert.equal(textOf(span), 'Now Beta finalized release notes')
  assert.equal(span.getAttribute('title'), betaRaw)
  assert.equal(card.querySelector('[data-preview-seq="2"]') !== null, true, '#2 preview link exists')
})

// -- 3. Criterion 3: moving (working newest), needs_attention, stopped, and queued keep Now ----

test('moving (working newest), needs_attention, stopped, and queued threads all keep Now including stopped-owner previews', async () => {
  const posts = [
    { author: 'done-move', text: '@coordinator [done] Older completed prep' },
    { author: 'live-move', text: 'Actively refactoring checkout totals' },
    { author: 'attn-only', text: 'Need decision on retry limit' },
    { author: 'attn-co', text: 'Waiting on lead confirmation' },
    { author: 'done-attn', text: '@coordinator [done] Finished sibling audit on attention thread' },
    { author: 'paused-only', text: 'Stopped mid-parser pass' },
    { author: 'paused-co', text: 'Stopped on body decoder' },
    { author: 'done-stop', text: '@coordinator [done] Finished sibling parser task' },
    { author: 'done-queue', text: '@coordinator [done] Prepared fixtures for queued task' },
    { author: 'waiter-stopped', text: 'Logged initial checklist before start' },
  ]

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Moving live',
          tasks: [
            { title: 'Prep', owner: 'done-move' },
            { title: 'Refactor totals', owner: 'live-move' },
          ],
        },
        {
          title: 'Attention solo',
          tasks: [{ title: 'Resolve retry limit', owner: 'attn-only' }],
        },
        {
          title: 'Attention with done preview',
          tasks: [
            { title: 'Unblock lead', owner: 'attn-co' },
            { title: 'Audit logs', owner: 'done-attn' },
          ],
        },
        {
          title: 'Stopped solo',
          tasks: [{ title: 'Resume parser', owner: 'paused-only' }],
        },
        {
          title: 'Stopped with done preview',
          tasks: [
            { title: 'Resume decoder', owner: 'paused-co' },
            { title: 'Ship headers', owner: 'done-stop' },
          ],
        },
        {
          title: 'Queued with done preview',
          tasks: [
            { title: 'Prepare fixtures', owner: 'done-queue' },
            { title: 'Run smoke pass', owner: 'waiter-planned' },
          ],
        },
        {
          title: 'Queued with stopped-owner preview',
          tasks: [{ title: 'Start checklist', owner: 'waiter-stopped' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('done-move', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 1, last_post_preview: posts[0].text }),
      member('live-move', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: posts[1].text }),
      member('attn-only', { status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread', last_post_seq: 3, last_post_preview: posts[2].text }),
      member('attn-co', { status: 'needs_attention', run_state: 'stopped', rule: 'stopped_with_handoff', last_post_seq: 4, last_post_preview: posts[3].text }),
      member('done-attn', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 5, last_post_preview: posts[4].text }),
      member('paused-only', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 6, last_post_preview: posts[5].text }),
      member('paused-co', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 7, last_post_preview: posts[6].text }),
      member('done-stop', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 8, last_post_preview: posts[7].text }),
      member('done-queue', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 9, last_post_preview: posts[8].text }),
      member('waiter-planned', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
      member('waiter-stopped', { status: 'queued', run_state: 'stopped', rule: 'awaiting_start', last_post_seq: 10, last_post_preview: posts[9].text }),
    ],
    posts,
  })

  const cases = [
    ['thread-0', 'moving', 'Actively refactoring checkout totals', posts[1].text, '2'],
    ['thread-1', 'needs_attention', 'Need decision on retry limit', posts[2].text, '3'],
    ['thread-2', 'needs_attention', 'Finished sibling audit on attention thread', posts[4].text, '5'],
    ['thread-3', 'stopped', 'Stopped mid-parser pass', posts[5].text, '6'],
    ['thread-4', 'stopped', 'Finished sibling parser task', posts[7].text, '8'],
    ['thread-5', 'queued', 'Prepared fixtures for queued task', posts[8].text, '9'],
    ['thread-6', 'queued', 'Logged initial checklist before start', posts[9].text, '10'],
  ]

  for (const [id, stateKey, cleaned, raw, seq] of cases) {
    const card = threadCard(pane, id)
    assert.equal(card !== null, true, `${id} rendered`)
    assert.equal(card.querySelector(`[data-thread-state="${stateKey}"]`) !== null, true, `${id} state is ${stateKey}`)
    const span = previewSpan(card)
    assert.equal(span !== null, true, `${id} preview span rendered`)
    assert.equal(previewLabel(card), 'Now', `${id} (${stateKey}) keeps Now`)
    assert.equal(textOf(span), `Now ${cleaned}`, `${id} cleaned preview text`)
    assert.equal(span.getAttribute('title'), raw, `${id} raw hover title`)
    assert.equal(card.querySelector(`[data-preview-seq="${seq}"]`) !== null, true, `${id} #${seq} link exists`)
  }
})

// -- 4. Comment criterion: moving thread preview owner working vs stopped/done vs review -------

test('moving thread labels a stopped done or idle owner newest preview Last update while another owner is working', async () => {
  const posts = [
    { author: 'collector-b', text: 'Collector B scanning older shard' },
    { author: 'collector-a', text: '@coordinator [done] Collector A finished batch' },
    { author: 'collector-live', text: 'Collector live indexing shard 3' },
    { author: 'collector-idle', text: 'Collector idle paused after shard 4' },
  ]

  const { pane } = await openOverview({
    plan: {
      goal: 'Collect telemetry',
      threads: [
        {
          title: 'Done collector newest',
          tasks: [
            { title: 'Collect shard A', owner: 'collector-a' },
            { title: 'Collect shard B', owner: 'collector-b' },
          ],
        },
        {
          title: 'Idle collector newest',
          tasks: [
            { title: 'Collect shard 3', owner: 'collector-live' },
            { title: 'Collect shard 4', owner: 'collector-idle' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('collector-b', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: posts[0].text }),
      member('collector-a', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 2, last_post_preview: posts[1].text }),
      member('collector-live', { status: 'working', run_state: 'running', last_post_seq: 3, last_post_preview: posts[2].text }),
      member('collector-idle', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 4, last_post_preview: posts[3].text }),
    ],
    posts,
  })

  const card0 = threadCard(pane, 'thread-0')
  assert.equal(card0 !== null, true, 'thread-0 rendered')
  assert.equal(card0.querySelector('[data-thread-state="moving"]') !== null, true, 'thread-0 state is moving')
  const span0 = previewSpan(card0)
  assert.equal(span0 !== null, true, 'thread-0 preview span rendered')
  assert.equal(previewLabel(card0), 'Last update')
  assert.equal(textOf(span0), 'Last update Collector A finished batch')
  assert.equal(span0.getAttribute('title'), posts[1].text)
  assert.equal(card0.querySelector('[data-preview-seq="2"]') !== null, true, 'thread-0 #2 link exists')

  const card1 = threadCard(pane, 'thread-1')
  assert.equal(card1 !== null, true, 'thread-1 rendered')
  assert.equal(card1.querySelector('[data-thread-state="moving"]') !== null, true, 'thread-1 state is moving')
  const span1 = previewSpan(card1)
  assert.equal(span1 !== null, true, 'thread-1 preview span rendered')
  assert.equal(previewLabel(card1), 'Last update')
  assert.equal(textOf(span1), 'Last update Collector idle paused after shard 4')
  assert.equal(span1.getAttribute('title'), posts[3].text)
  assert.equal(card1.querySelector('[data-preview-seq="4"]') !== null, true, 'thread-1 #4 link exists')
})

test('moving thread keeps Now when the newest preview belongs to a working, review, or open-Run owner', async () => {
  const posts = [
    { author: 'collector-a', text: '@coordinator [done] Collector A finished earlier' },
    { author: 'collector-b', text: 'Collector B running live pass' },
    { author: 'impl', text: '@coordinator [done] Impl finished parser patch' },
    { author: 'verifier', text: 'Ready for review on parser edge cases' },
    { author: 'runner-a', text: 'Runner A processing stream' },
    { author: 'done-open', text: '@coordinator [done] Closing metrics stream' },
  ]

  const { pane } = await openOverview({
    plan: {
      goal: 'Collect telemetry',
      threads: [
        {
          title: 'Working newest',
          tasks: [
            { title: 'Collect A', owner: 'collector-a' },
            { title: 'Collect B', owner: 'collector-b' },
          ],
        },
        {
          title: 'Review newest',
          tasks: [
            { title: 'Patch parser', owner: 'impl' },
            { title: 'Verify parser', owner: 'verifier' },
          ],
        },
        {
          title: 'Open-Run done newest',
          tasks: [
            { title: 'Process stream', owner: 'runner-a' },
            { title: 'Close metrics', owner: 'done-open' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('collector-a', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 1, last_post_preview: posts[0].text }),
      member('collector-b', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: posts[1].text }),
      member('impl', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 3, last_post_preview: posts[2].text }),
      member('verifier', {
        role: 'verifier',
        status: 'review',
        run_state: 'stopped',
        rule: 'ready_for_review',
        last_post_seq: 4,
        last_post_preview: posts[3].text,
      }),
      member('runner-a', { status: 'working', run_state: 'running', last_post_seq: 5, last_post_preview: posts[4].text }),
      member('done-open', {
        status: 'done',
        run_state: 'running',
        rule: 'done_post_run_open',
        last_post_seq: 6,
        last_post_preview: posts[5].text,
      }),
    ],
    posts,
  })

  for (const [id, cleaned, raw, seq] of [
    ['thread-0', 'Collector B running live pass', posts[1].text, '2'],
    ['thread-1', 'Ready for review on parser edge cases', posts[3].text, '4'],
    ['thread-2', 'Closing metrics stream', posts[5].text, '6'],
  ]) {
    const card = threadCard(pane, id)
    assert.equal(card !== null, true, `${id} rendered`)
    assert.equal(card.querySelector('[data-thread-state="moving"]') !== null, true, `${id} state is moving`)
    const span = previewSpan(card)
    assert.equal(span !== null, true, `${id} preview span rendered`)
    assert.equal(previewLabel(card), 'Now', `${id} keeps Now`)
    assert.equal(textOf(span), `Now ${cleaned}`, `${id} cleaned preview`)
    assert.equal(span.getAttribute('title'), raw, `${id} raw title`)
    assert.equal(card.querySelector(`[data-preview-seq="${seq}"]`) !== null, true, `${id} #${seq} link exists`)
  }
})

// -- 5. Criterion 4: worker filter changes the label by filter alone ---------------------------

test('filtering a done thread to its stopped owner switches Now to Last update and All restores Now', async () => {
  const ownerARaw = '@coordinator [done] Owner A wrapping up open run'
  const ownerBRaw = '@coordinator [done] Owner B shipped final artifact'

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Rollout',
          tasks: [
            { title: 'Verify logs', owner: 'owner-a' },
            { title: 'Publish artifact', owner: 'owner-b' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('owner-a', {
        status: 'done',
        run_state: 'running',
        rule: 'done_post_run_open',
        last_post_seq: 1,
        last_post_preview: ownerARaw,
      }),
      member('owner-b', {
        status: 'done',
        run_state: 'stopped',
        rule: 'done_post',
        last_post_seq: 2,
        last_post_preview: ownerBRaw,
      }),
    ],
    posts: [
      { author: 'owner-a', text: ownerARaw },
      { author: 'owner-b', text: ownerBRaw },
    ],
  })

  // Under All: thread is done, owner-a is still working -> Now with owner-b's newer post.
  let card = threadCard(pane, 'thread-0')
  assert.equal(card !== null, true, 'thread-0 under All')
  assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 done under All')
  assert.equal(previewLabel(card), 'Now', 'All keeps Now because owner-a has open Run')
  assert.equal(textOf(previewSpan(card)), 'Now Owner B shipped final artifact')

  // Filter to owner-b alone: only owner-b (done, stopped) remains -> Last update with owner-b's post.
  const tileB = pane.querySelector('[data-team-tile="owner-b"]')
  assert.equal(tileB !== null, true, 'owner-b tile exists')
  await click(tileB)
  assert.equal(tileB.getAttribute('aria-pressed'), 'true', 'owner-b tile pressed')

  card = threadCard(pane, 'thread-0')
  assert.equal(card !== null, true, 'thread-0 under owner-b filter')
  assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 done under owner-b')
  assert.equal(previewLabel(card), 'Last update', 'filtering to stopped owner-b switches label to Last update')
  assert.equal(textOf(previewSpan(card)), 'Last update Owner B shipped final artifact')
  assert.equal(previewSpan(card).getAttribute('title'), ownerBRaw)
  assert.equal(card.querySelector('[data-preview-seq="2"]') !== null, true, '#2 link preserved under filter')

  // Click All: restores Now with owner-b's newer post.
  const tileAll = pane.querySelector('[data-team-tile="all"]')
  assert.equal(tileAll !== null, true, 'All tile exists')
  await click(tileAll)
  assert.equal(tileAll.getAttribute('aria-pressed'), 'true', 'All tile pressed')

  card = threadCard(pane, 'thread-0')
  assert.equal(previewLabel(card), 'Now', 'All restores Now')
  assert.equal(textOf(previewSpan(card)), 'Now Owner B shipped final artifact')

  // Filter to owner-a alone: owner-a has open Run -> stays Now with owner-a's post.
  const tileA = pane.querySelector('[data-team-tile="owner-a"]')
  assert.equal(tileA !== null, true, 'owner-a tile exists')
  await click(tileA)

  card = threadCard(pane, 'thread-0')
  assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 done under owner-a')
  assert.equal(previewLabel(card), 'Now', 'filtering to open-Run owner-a keeps Now')
  assert.equal(textOf(previewSpan(card)), 'Now Owner A wrapping up open run')
  assert.equal(card.querySelector('[data-preview-seq="1"]') !== null, true, '#1 link shown for owner-a')
})

test('filtering a moving thread to its done stopped owner switches state to done and label to Last update', async () => {
  const doneRaw = '@coordinator [done] Wrote schema migration'
  const liveRaw = 'Running integration suite now'

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Storage',
          tasks: [
            { title: 'Write migration', owner: 'worker-done' },
            { title: 'Run suite', owner: 'worker-live' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-done', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 1, last_post_preview: doneRaw }),
      member('worker-live', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: liveRaw }),
    ],
    posts: [
      { author: 'worker-done', text: doneRaw },
      { author: 'worker-live', text: liveRaw },
    ],
  })

  // Under All: moving thread with working owner newest -> Now.
  let card = threadCard(pane, 'thread-0')
  assert.equal(card.querySelector('[data-thread-state="moving"]') !== null, true, 'moving under All')
  assert.equal(previewLabel(card), 'Now', 'moving thread shows Now under All')
  assert.equal(textOf(previewSpan(card)), 'Now Running integration suite now')

  // Filter to worker-done: filtered thread becomes done with stopped owner -> Last update.
  const tileDone = pane.querySelector('[data-team-tile="worker-done"]')
  assert.equal(tileDone !== null, true, 'worker-done tile exists')
  await click(tileDone)

  card = threadCard(pane, 'thread-0')
  assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'filtered state is done')
  assert.equal(previewLabel(card), 'Last update', 'filtered done stopped worker switches to Last update')
  assert.equal(textOf(previewSpan(card)), 'Last update Wrote schema migration')
  assert.equal(previewSpan(card).getAttribute('title'), doneRaw)
  assert.equal(card.querySelector('[data-preview-seq="1"]') !== null, true, '#1 link shown for worker-done')

  // Click All: restores moving + Now.
  await click(pane.querySelector('[data-team-tile="all"]'))
  card = threadCard(pane, 'thread-0')
  assert.equal(card.querySelector('[data-thread-state="moving"]') !== null, true, 'All restores moving')
  assert.equal(previewLabel(card), 'Now', 'All restores Now')
})

// -- 6. Criterion 5: pt-BR rendering and message catalogs --------------------------------------

test('en and pt-BR message catalogs define overview.lastUpdate with exact copy', () => {
  assert.equal(MESSAGES.en['overview.lastUpdate'], 'Last update')
  assert.equal(MESSAGES['pt-BR']['overview.lastUpdate'], 'Última atualização')
  assert.equal(MESSAGES.en['overview.now'], 'Now')
  assert.equal(MESSAGES['pt-BR']['overview.now'], 'Agora')
})

test('pt-BR renders Última atualização and Agora in matching cases without raw English Last update', async () => {
  const posts = [
    { author: 'alpha', text: '@coordinator [done] Migração aplicada com sucesso' },
    { author: 'collector-b', text: 'Coletor B processando lote antigo' },
    { author: 'collector-a', text: '@coordinator [done] Coleta A concluída' },
    { author: 'runner-done', text: '@coordinator [done] Fechando logs finais' },
    { author: 'helper-done', text: '@coordinator [done] Preparação encerrada' },
    { author: 'worker-live', text: 'Rodando suite principal' },
  ]

  const { pane } = await openOverview(
    {
      plan: {
        goal: 'Entregar checkout',
        threads: [
          {
            title: 'Migração',
            tasks: [{ title: 'Aplicar DDL', owner: 'alpha' }],
          },
          {
            title: 'Coleta mista',
            tasks: [
              { title: 'Lote A', owner: 'collector-a' },
              { title: 'Lote B', owner: 'collector-b' },
            ],
          },
          {
            title: 'Encerramento aberto',
            tasks: [{ title: 'Publicar relatório', owner: 'runner-done' }],
          },
          {
            title: 'Testes em andamento',
            tasks: [
              { title: 'Preparar base', owner: 'helper-done' },
              { title: 'Executar suite', owner: 'worker-live' },
            ],
          },
        ],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('alpha', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 1, last_post_preview: posts[0].text }),
        member('collector-b', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: posts[1].text }),
        member('collector-a', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 3, last_post_preview: posts[2].text }),
        member('runner-done', {
          status: 'done',
          run_state: 'running',
          rule: 'done_post_run_open',
          last_post_seq: 4,
          last_post_preview: posts[3].text,
        }),
        member('helper-done', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: 5, last_post_preview: posts[4].text }),
        member('worker-live', { status: 'working', run_state: 'running', last_post_seq: 6, last_post_preview: posts[5].text }),
      ],
      posts,
    },
    { language: 'pt-BR' },
  )

  const threadsSec = section(pane, 'threads')
  assert.equal(threadsSec !== null, true, 'threads section rendered')

  const cases = [
    ['thread-0', 'done', 'Última atualização', 'Migração aplicada com sucesso', posts[0].text, '1'],
    ['thread-1', 'moving', 'Última atualização', 'Coleta A concluída', posts[2].text, '3'],
    ['thread-2', 'done', 'Agora', 'Fechando logs finais', posts[3].text, '4'],
    ['thread-3', 'moving', 'Agora', 'Rodando suite principal', posts[5].text, '6'],
  ]

  for (const [id, stateKey, label, cleaned, raw, seq] of cases) {
    const card = threadCard(pane, id)
    assert.equal(card !== null, true, `${id} rendered`)
    assert.equal(card.querySelector(`[data-thread-state="${stateKey}"]`) !== null, true, `${id} state is ${stateKey}`)
    const span = previewSpan(card)
    assert.equal(span !== null, true, `${id} preview span rendered`)
    assert.equal(previewLabel(card), label, `${id} pt-BR label`)
    assert.equal(textOf(span), `${label} ${cleaned}`, `${id} pt-BR preview text`)
    assert.equal(span.getAttribute('title'), raw, `${id} raw title`)
    assert.equal(card.querySelector(`[data-preview-seq="${seq}"]`) !== null, true, `${id} #${seq} link exists`)
  }

  const allThreadsText = textOf(threadsSec)
  assert.equal(allThreadsText.includes('Last update'), false, 'pt-BR must never render English "Last update"')
  assert.equal(allThreadsText.includes('Now '), false, 'pt-BR must never render English "Now"')
})

// -- 7. Controls: label-only, no-preview threads, and retired owners ---------------------------

test('label-only threads and structured threads with no preview render no preview line or label', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        'Legacy label-only thread',
        {
          title: 'Silent done',
          tasks: [{ title: 'Complete step', owner: 'silent-done' }],
        },
        {
          title: 'Silent moving',
          tasks: [{ title: 'Active step', owner: 'silent-live' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('silent-done', { status: 'done', run_state: 'stopped', rule: 'done_post', last_post_seq: null, last_post_preview: null }),
      member('silent-live', { status: 'working', run_state: 'running', last_post_seq: null, last_post_preview: null }),
      member('poster', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1, last_post_preview: 'Side note' }),
    ],
    posts: [{ author: 'poster', text: 'Side note' }],
  })

  const card0 = threadCard(pane, 'thread-0')
  assert.equal(card0 !== null, true, 'label-only thread rendered')
  assert.equal(textOf(card0).includes('Legacy label-only thread'), true, 'label-only title shown')
  assert.equal(previewSpan(card0) === null, true, 'label-only thread renders no preview span')
  assert.equal(absent(card0, '[data-preview-seq]'), true, 'label-only thread renders no #seq link')
  assert.equal(absent(card0, 'strong'), true, 'label-only thread renders no label')

  for (const [id, stateKey] of [
    ['thread-1', 'done'],
    ['thread-2', 'moving'],
  ]) {
    const card = threadCard(pane, id)
    assert.equal(card !== null, true, `${id} rendered`)
    assert.equal(card.querySelector(`[data-thread-state="${stateKey}"]`) !== null, true, `${id} state is ${stateKey}`)
    assert.equal(previewSpan(card) === null, true, `${id} renders no preview span`)
    assert.equal(absent(card, '[data-preview-seq]'), true, `${id} renders no #seq link`)
    assert.equal(absent(card, 'strong'), true, `${id} renders no preview label`)
    assert.equal(textOf(card).includes('Now'), false, `${id} omits Now`)
    assert.equal(textOf(card).includes('Last update'), false, `${id} omits Last update`)
  }
})

test('retired owners (run_state killed) never count as working on done or moving threads', async () => {
  const posts = [
    { author: 'retired-done', text: '@coordinator [done] Retired after handoff' },
    { author: 'retired-working', text: 'Final working post before retirement' },
    { author: 'retired-review', text: 'Final review note before retirement' },
  ]

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Done retired',
          tasks: [{ title: 'Ship slice', owner: 'retired-done' }],
        },
        {
          title: 'Moving retired working',
          tasks: [{ title: 'Run slice', owner: 'retired-working' }],
        },
        {
          title: 'Moving retired review',
          tasks: [{ title: 'Review slice', owner: 'retired-review' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('retired-done', {
        status: 'done',
        run_state: 'killed',
        killed_at: 1_800_000_200,
        rule: 'member_killed',
        last_post_seq: 1,
        last_post_preview: posts[0].text,
      }),
      member('retired-working', {
        status: 'working',
        run_state: 'killed',
        killed_at: 1_800_000_200,
        rule: 'member_killed',
        last_post_seq: 2,
        last_post_preview: posts[1].text,
      }),
      member('retired-review', {
        status: 'review',
        run_state: 'killed',
        killed_at: 1_800_000_200,
        rule: 'member_killed',
        last_post_seq: 3,
        last_post_preview: posts[2].text,
      }),
    ],
    posts,
  })

  for (const [id, stateKey, cleaned, raw, seq] of [
    ['thread-0', 'done', 'Retired after handoff', posts[0].text, '1'],
    ['thread-1', 'moving', 'Final working post before retirement', posts[1].text, '2'],
    ['thread-2', 'moving', 'Final review note before retirement', posts[2].text, '3'],
  ]) {
    const card = threadCard(pane, id)
    assert.equal(card !== null, true, `${id} rendered`)
    assert.equal(card.querySelector(`[data-thread-state="${stateKey}"]`) !== null, true, `${id} state is ${stateKey}`)
    const span = previewSpan(card)
    assert.equal(span !== null, true, `${id} preview span rendered`)
    assert.equal(previewLabel(card), 'Last update', `${id} retired owner never counts as working`)
    assert.equal(textOf(span), `Last update ${cleaned}`, `${id} cleaned preview`)
    assert.equal(span.getAttribute('title'), raw, `${id} raw title`)
    assert.equal(card.querySelector(`[data-preview-seq="${seq}"]`) !== null, true, `${id} #${seq} link exists`)
  }
})

// -- 8. Lead permanent running Run never counts as an open worker Run --------------------------

const LEAD_LOCALES = [
  ['en', { lastUpdate: 'Last update', now: 'Now' }],
  ['pt-BR', { lastUpdate: 'Última atualização', now: 'Agora' }],
]

function assertNoEnglishLeakInPtBr(pane, language) {
  if (language !== 'pt-BR') return
  const threadsSec = section(pane, 'threads')
  assert.equal(threadsSec !== null, true, 'threads section rendered')
  const allThreadsText = textOf(threadsSec)
  assert.equal(allThreadsText.includes('Last update'), false, 'pt-BR must never render English "Last update"')
  assert.equal(allThreadsText.includes('Now '), false, 'pt-BR must never render English "Now"')
}

for (const [language, copy] of LEAD_LOCALES) {
  test(`${language}: solo Lead-owned done thread with permanent run_state running shows ${copy.lastUpdate}`, async () => {
    const leadRaw = '[done] Prepared release notes'

    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Ship checkout',
          threads: [
            {
              title: 'Release notes',
              tasks: [{ title: 'Prepare notes', owner: 'coordinator' }],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            status: 'done',
            run_state: 'running',
            rule: 'latest_post_done',
            last_post_seq: 1,
            last_post_preview: leadRaw,
          }),
          member('poster', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 2, last_post_preview: 'Worker note' }),
        ],
        posts: [{ author: 'coordinator', text: leadRaw }, { author: 'poster', text: 'Worker note' }],
      },
      { language },
    )

    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread-0 rendered')
    assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 state is done')

    const span = previewSpan(card)
    assert.equal(span !== null, true, 'thread-0 preview span rendered')
    assert.equal(previewLabel(card), copy.lastUpdate, 'done Lead with permanent running Run shows lastUpdate')
    assert.equal(textOf(span), `${copy.lastUpdate} Prepared release notes`)
    assert.equal(span.getAttribute('title'), leadRaw)
    assert.equal(card.querySelector('[data-preview-seq="1"]') !== null, true, '#1 preview link exists')
    assertNoEnglishLeakInPtBr(pane, language)
  })

  test(`${language}: co-owned done thread with done/running Lead and stopped worker shows ${copy.lastUpdate}`, async () => {
    const leadRaw = '[done] Prepared notes'
    const collectorRaw = '@coordinator [done] Collected telemetry'

    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Ship checkout',
          threads: [
            {
              title: 'Telemetry',
              tasks: [
                { title: 'Prepare notes', owner: 'coordinator' },
                { title: 'Collect telemetry', owner: 'collector' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            status: 'done',
            run_state: 'running',
            rule: 'latest_post_done',
            last_post_seq: 1,
            last_post_preview: leadRaw,
          }),
          member('collector', {
            status: 'done',
            run_state: 'stopped',
            rule: 'latest_post_done',
            last_post_seq: 2,
            last_post_preview: collectorRaw,
          }),
        ],
        posts: [
          { author: 'coordinator', text: leadRaw },
          { author: 'collector', text: collectorRaw },
        ],
      },
      { language },
    )

    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread-0 rendered')
    assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'thread-0 state is done')

    const span = previewSpan(card)
    assert.equal(span !== null, true, 'thread-0 preview span rendered')
    assert.equal(previewLabel(card), copy.lastUpdate, 'co-owned done Lead with permanent running Run shows lastUpdate')
    assert.equal(textOf(span), `${copy.lastUpdate} Collected telemetry`)
    assert.equal(span.getAttribute('title'), collectorRaw)
    assert.equal(card.querySelector('[data-preview-seq="2"]') !== null, true, '#2 preview link exists')
    assertNoEnglishLeakInPtBr(pane, language)
  })

  test(`${language}: closed Swarm moving thread with idle/running Lead newest post shows ${copy.lastUpdate}`, async () => {
    const collectorRaw = '@coordinator [checkpoint] Telemetry batch ready for review'
    const leadRaw = '[done] Prepared notes'

    const { pane } = await openOverview(
      {
        state: 'closed',
        plan: {
          goal: 'Ship checkout',
          threads: [
            {
              title: 'Closed review',
              tasks: [
                { title: 'Review telemetry', owner: 'collector' },
                { title: 'Prepare notes', owner: 'coordinator' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            status: 'idle',
            run_state: 'running',
            rule: 'swarm_closed',
            last_post_seq: 2,
            last_post_preview: leadRaw,
          }),
          member('collector', {
            status: 'review',
            run_state: 'stopped',
            rule: 'checkpoint_awaiting_review',
            last_post_seq: 1,
            last_post_preview: collectorRaw,
          }),
        ],
        posts: [
          { author: 'collector', text: collectorRaw },
          { author: 'coordinator', text: leadRaw },
        ],
      },
      { language },
    )

    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread-0 rendered')
    assert.equal(card.querySelector('[data-thread-state="moving"]') !== null, true, 'thread-0 state is moving')

    const span = previewSpan(card)
    assert.equal(span !== null, true, 'thread-0 preview span rendered')
    assert.equal(previewLabel(card), copy.lastUpdate, 'closed Swarm idle Lead newest post shows lastUpdate')
    assert.equal(textOf(span), `${copy.lastUpdate} Prepared notes`)
    assert.equal(span.getAttribute('title'), leadRaw)
    assert.equal(card.querySelector('[data-preview-seq="2"]') !== null, true, '#2 preview link exists')
    assertNoEnglishLeakInPtBr(pane, language)
  })

  test(`${language}: active Swarm moving thread with done/running Lead newest post shows ${copy.lastUpdate}`, async () => {
    const collectorRaw = 'Collecting telemetry shard'
    const leadRaw = '[done] Prepared notes'

    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Ship checkout',
          threads: [
            {
              title: 'Active telemetry',
              tasks: [
                { title: 'Collect telemetry', owner: 'collector' },
                { title: 'Prepare notes', owner: 'coordinator' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            status: 'done',
            run_state: 'running',
            rule: 'latest_post_done',
            last_post_seq: 2,
            last_post_preview: leadRaw,
          }),
          member('collector', {
            status: 'working',
            run_state: 'running',
            rule: 'run_active',
            last_post_seq: 1,
            last_post_preview: collectorRaw,
          }),
        ],
        posts: [
          { author: 'collector', text: collectorRaw },
          { author: 'coordinator', text: leadRaw },
        ],
      },
      { language },
    )

    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread-0 rendered')
    assert.equal(card.querySelector('[data-thread-state="moving"]') !== null, true, 'thread-0 state is moving')

    const span = previewSpan(card)
    assert.equal(span !== null, true, 'thread-0 preview span rendered')
    assert.equal(previewLabel(card), copy.lastUpdate, 'active Swarm done Lead newest post shows lastUpdate')
    assert.equal(textOf(span), `${copy.lastUpdate} Prepared notes`)
    assert.equal(span.getAttribute('title'), leadRaw)
    assert.equal(card.querySelector('[data-preview-seq="2"]') !== null, true, '#2 preview link exists')
    assertNoEnglishLeakInPtBr(pane, language)
  })

  test(`${language}: working Lead control keeps ${copy.now} on its thread while unowned done worker thread shows ${copy.lastUpdate}`, async () => {
    const collectorRaw = '@coordinator [done] Collected earlier shard'
    const leadRaw = 'Coordinating final release checklist'
    const archiverRaw = '@coordinator [done] Archived release artifacts'

    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Ship checkout',
          threads: [
            {
              title: 'Lead active release',
              tasks: [
                { title: 'Collect shard', owner: 'collector' },
                { title: 'Coordinate release', owner: 'coordinator' },
              ],
            },
            {
              title: 'Completed archive',
              tasks: [{ title: 'Archive artifacts', owner: 'archiver' }],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            status: 'working',
            run_state: 'running',
            rule: 'run_active',
            last_post_seq: 2,
            last_post_preview: leadRaw,
          }),
          member('collector', {
            status: 'done',
            run_state: 'stopped',
            rule: 'latest_post_done',
            last_post_seq: 1,
            last_post_preview: collectorRaw,
          }),
          member('archiver', {
            status: 'done',
            run_state: 'stopped',
            rule: 'latest_post_done',
            last_post_seq: 3,
            last_post_preview: archiverRaw,
          }),
        ],
        posts: [
          { author: 'collector', text: collectorRaw },
          { author: 'coordinator', text: leadRaw },
          { author: 'archiver', text: archiverRaw },
        ],
      },
      { language },
    )

    // In planModel, a task owned by a working Lead gets status='working', so its thread is moving.
    const card0 = threadCard(pane, 'thread-0')
    assert.equal(card0 !== null, true, 'thread-0 rendered')
    assert.equal(card0.querySelector('[data-thread-state="moving"]') !== null, true, 'thread-0 state is moving')
    const span0 = previewSpan(card0)
    assert.equal(span0 !== null, true, 'thread-0 preview span rendered')
    assert.equal(previewLabel(card0), copy.now, 'genuinely working Lead keeps now label')
    assert.equal(textOf(span0), `${copy.now} Coordinating final release checklist`)
    assert.equal(span0.getAttribute('title'), leadRaw)
    assert.equal(card0.querySelector('[data-preview-seq="2"]') !== null, true, 'thread-0 #2 preview link exists')

    // Done worker thread where the working Lead owns no task still shows lastUpdate.
    const card1 = threadCard(pane, 'thread-1')
    assert.equal(card1 !== null, true, 'thread-1 rendered')
    assert.equal(card1.querySelector('[data-thread-state="done"]') !== null, true, 'thread-1 state is done')
    const span1 = previewSpan(card1)
    assert.equal(span1 !== null, true, 'thread-1 preview span rendered')
    assert.equal(previewLabel(card1), copy.lastUpdate, 'done worker thread unowned by Lead shows lastUpdate')
    assert.equal(textOf(span1), `${copy.lastUpdate} Archived release artifacts`)
    assert.equal(span1.getAttribute('title'), archiverRaw)
    assert.equal(card1.querySelector('[data-preview-seq="3"]') !== null, true, 'thread-1 #3 preview link exists')

    assertNoEnglishLeakInPtBr(pane, language)
  })
}
