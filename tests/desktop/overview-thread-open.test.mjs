// Plan threads whose displayed state is `needs_attention` (with tasks) open by default;
// manual fold/unfold choices stick across polls (unset | open | closed per thread id).
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

async function openSwarms(swarms, options = {}, initialId = swarms[0].id) {
  const env = await setup({ ...options, swarms })
  const pane = await openPane(env)
  const row = pane.querySelector(`[data-swarm-row="${initialId}"]`)
  assert.equal(row !== null, true, `initial Swarm row ${initialId} present`)
  await click(row)
  await env.tick()
  return { env, pane }
}

async function openOverview(swarm, options = {}) {
  return openSwarms([{ id: 'sw1', title: 'Release checklist', ...swarm }], options, swarm.id ?? 'sw1')
}

async function switchSwarm(env, pane, swarmId) {
  await click(button(pane, 'Swarms'))
  await env.tick()
  const row = pane.querySelector(`[data-swarm-row="${swarmId}"]`)
  assert.equal(row !== null, true, `Swarm row ${swarmId} present`)
  await click(row)
  await env.tick()
}

const threadCard = (pane, threadId) => pane.querySelector(`[data-thread-card="${threadId}"]`)
const threadToggle = (pane, threadId) => threadCard(pane, threadId)?.querySelector('button[aria-expanded]') ?? null
const ownerChipsOf = (card) => [...card.querySelectorAll('[data-owner-chip]')].map((el) => el.getAttribute('data-owner-chip'))
const attentionMembersOf = (pane) =>
  [...pane.querySelectorAll('[data-attention-line]')].map((el) => el.getAttribute('data-member'))

/** Assert an expandable thread card's state key, disclosure flag, task rows (including done ticks), goal, and Now #seq. */
function assertThreadState(
  pane,
  threadId,
  { stateKey, open, taskTitles, excludedTitles = [], owners, goal, nowSeq, nowSnippet, label },
) {
  const tag = `${label} (${threadId})`
  const card = threadCard(pane, threadId)
  assert.equal(card !== null, true, `${tag}: card rendered`)

  const stateEl = card.querySelector(`[data-thread-state="${stateKey}"]`)
  assert.equal(stateEl !== null, true, `${tag}: expected [data-thread-state="${stateKey}"]`)

  const toggle = card.querySelector('button[aria-expanded]')
  assert.equal(toggle !== null, true, `${tag}: disclosure toggle present`)
  assert.equal(toggle.getAttribute('aria-expanded'), open ? 'true' : 'false', `${tag}: aria-expanded`)

  const presentTitles = taskTitles.filter((title) => card.querySelector(`span[title="${title}"]`) !== null)
  assert.equal(presentTitles.length, open ? taskTitles.length : 0, `${tag}: rendered task title count`)
  assert.deepEqual(presentTitles, open ? taskTitles : [], `${tag}: rendered task titles match open=${open}`)

  if (excludedTitles.length > 0) {
    const leakedTitles = excludedTitles.filter((title) => card.querySelector(`span[title="${title}"]`) !== null)
    assert.deepEqual(leakedTitles, [], `${tag}: excluded task titles absent`)
  }

  assert.deepEqual(ownerChipsOf(card), open ? owners : [], `${tag}: [data-owner-chip] handles match open=${open}`)

  if (goal !== undefined) {
    const goalEl = card.querySelector(`div[title="${goal}"]`)
    assert.equal(goalEl !== null, true, `${tag}: goal line present`)
    assert.equal(textOf(goalEl), goal, `${tag}: goal line text`)
  }

  if (nowSeq !== undefined) {
    const seqBtn = card.querySelector(`[data-preview-seq="${nowSeq}"]`)
    assert.equal(seqBtn !== null, true, `${tag}: Now [data-preview-seq="${nowSeq}"] present`)
    assert.equal(textOf(seqBtn), `#${nowSeq}`, `${tag}: Now seq button text`)
  }

  if (nowSnippet !== undefined) {
    const nowSpan = [...card.querySelectorAll('span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
    assert.equal(nowSpan !== null, true, `${tag}: Now preview span present`)
    assert.equal(textOf(nowSpan).includes(nowSnippet), true, `${tag}: Now line includes "${nowSnippet}"`)
  }
}

/** Assert a 0-task structured thread or label-only unstructured thread has no toggle, no chips, and no task titles. */
function assertNoToggleThread(pane, threadId, { structured, stateKey, goal, forbiddenTitles = [], label }) {
  const tag = `${label} (${threadId})`
  const card = threadCard(pane, threadId)
  assert.equal(card !== null, true, `${tag}: card rendered`)
  assert.equal(absent(card, 'button[aria-expanded]'), true, `${tag}: no disclosure toggle`)
  assert.deepEqual(ownerChipsOf(card), [], `${tag}: zero [data-owner-chip]`)
  const leakedTitles = forbiddenTitles.filter((title) => card.querySelector(`span[title="${title}"]`) !== null)
  assert.equal(leakedTitles.length, 0, `${tag}: zero task titles`)

  if (structured) {
    assert.equal(card.querySelector(`[data-thread-state="${stateKey}"]`) !== null, true, `${tag}: structured state key`)
  } else {
    assert.equal(absent(card, '[data-thread-state]'), true, `${tag}: unstructured has no state key`)
  }

  if (goal !== undefined) {
    const goalEl = card.querySelector(`div[title="${goal}"]`)
    assert.equal(goalEl !== null, true, `${tag}: goal line present`)
    assert.equal(textOf(goalEl), goal, `${tag}: goal line text`)
  }
}

// == A. Controls (existing behaviour preserved with default-open attention threads) ==============

for (const language of ['en', 'pt-BR']) {
  test(`${language} control: non-attention threads render folded; 0-task structured and label-only threads have no toggle`, async () => {
    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Release controls',
          threads: [
            { title: 'Streaming', goal: 'Keep pipeline moving', tasks: [{ title: 'Drain batch queue', owner: 'worker-m' }] },
            { title: 'Migrations', goal: 'Apply schema safely', tasks: [{ title: 'Backfill table', owner: 'worker-d' }] },
            { title: 'Parser', goal: 'Resume header scan', tasks: [{ title: 'Parse framing', owner: 'worker-s' }] },
            {
              title: 'Docs',
              goal: 'Prepare release notes',
              tasks: [{ title: 'Draft changelog', owner: 'worker-q' }, { title: 'Verify examples' }],
            },
            { title: 'Launch checks', goal: 'Run final checklist', tasks: [] },
            'Release checklist note',
            { title: 'Archive label' },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 3, last_post_preview: 'Draining queue' }),
          member('worker-d', { status: 'done', run_state: 'stopped', last_post_seq: 2, last_post_preview: 'Backfill finished' }),
          member('worker-s', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 1, last_post_preview: 'Paused scan' }),
          member('worker-q', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
        ],
        posts: [
          { author: 'worker-s', text: 'Paused scan' },
          { author: 'worker-d', text: 'Backfill finished' },
          { author: 'worker-m', text: 'Draining queue' },
        ],
      },
      { language },
    )

    assertThreadState(pane, 'thread-0', {
      stateKey: 'moving',
      open: false,
      taskTitles: ['Drain batch queue'],
      owners: ['worker-m'],
      goal: 'Keep pipeline moving',
      nowSeq: 3,
      nowSnippet: 'Draining queue',
      label: `${language} moving control`,
    })
    assertThreadState(pane, 'thread-1', {
      stateKey: 'done',
      open: false,
      taskTitles: ['Backfill table'],
      owners: ['worker-d'],
      goal: 'Apply schema safely',
      nowSeq: 2,
      nowSnippet: 'Backfill finished',
      label: `${language} done control`,
    })
    assertThreadState(pane, 'thread-2', {
      stateKey: 'stopped',
      open: false,
      taskTitles: ['Parse framing'],
      owners: ['worker-s'],
      goal: 'Resume header scan',
      nowSeq: 1,
      nowSnippet: 'Paused scan',
      label: `${language} stopped control`,
    })
    assertThreadState(pane, 'thread-3', {
      stateKey: 'queued',
      open: false,
      taskTitles: ['Draft changelog', 'Verify examples'],
      owners: ['worker-q'],
      goal: 'Prepare release notes',
      label: `${language} queued control`,
    })

    const allTaskTitles = ['Drain batch queue', 'Backfill table', 'Parse framing', 'Draft changelog', 'Verify examples']
    assertNoToggleThread(pane, 'thread-4', {
      structured: true,
      stateKey: 'queued',
      goal: 'Run final checklist',
      forbiddenTitles: allTaskTitles,
      label: `${language} 0-task structured`,
    })
    assertNoToggleThread(pane, 'thread-5', {
      structured: false,
      forbiddenTitles: allTaskTitles,
      label: `${language} label-only string`,
    })
    assertNoToggleThread(pane, 'thread-6', {
      structured: false,
      forbiddenTitles: allTaskTitles,
      label: `${language} label-only object`,
    })
  })
}

test('control: goal line, Now line with [data-preview-seq], and [data-attention-line] stay present both folded and open', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Keep visibility intact',
      threads: [
        {
          title: 'Billing retries',
          goal: 'Bound retry backoff',
          tasks: [{ title: 'Implement jitter', owner: 'worker-m' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'Jitter wired' }),
      member('worker-a', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        reason: 'ended_with_unread',
        evidence_seq: 1,
        last_post_seq: 1,
        last_post_preview: 'Unread handoff waiting',
      }),
    ],
    posts: [
      { author: 'worker-a', text: 'Unread handoff waiting' },
      { author: 'worker-m', text: 'Jitter wired' },
    ],
  })

  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Implement jitter'],
    owners: ['worker-m'],
    goal: 'Bound retry backoff',
    nowSeq: 2,
    nowSnippet: 'Jitter wired',
    label: 'initial folded',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'], 'attention line present while thread folded')

  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Implement jitter'],
    owners: ['worker-m'],
    goal: 'Bound retry backoff',
    nowSeq: 2,
    nowSnippet: 'Jitter wired',
    label: 'after manual open',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'], 'attention line present while thread open')

  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Implement jitter'],
    owners: ['worker-m'],
    goal: 'Bound retry backoff',
    nowSeq: 2,
    nowSnippet: 'Jitter wired',
    label: 'after manual fold',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'], 'attention line present after folding back')
})

test('control: manually opened moving threads stay open across moving -> done and moving -> needs_attention -> done polls', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Manual open stickiness',
      threads: [
        {
          title: 'Direct resolve',
          goal: 'Finish batch export',
          tasks: [{ title: 'Export ledger rows', owner: 'worker-m1' }],
        },
        {
          title: 'Detour through attention',
          goal: 'Verify signing keys',
          tasks: [{ title: 'Rotate signing key', owner: 'worker-m2' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-m1', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Export running' }),
      member('worker-m2', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'Checking keys' }),
    ],
    posts: [
      { author: 'worker-m1', text: 'Export running' },
      { author: 'worker-m2', text: 'Checking keys' },
    ],
  })

  // Open both moving threads manually.
  await click(threadToggle(pane, 'thread-0'))
  await click(threadToggle(pane, 'thread-1'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Export ledger rows'],
    owners: ['worker-m1'],
    goal: 'Finish batch export',
    nowSeq: 1,
    nowSnippet: 'Export running',
    label: 'manual open direct',
  })
  assertThreadState(pane, 'thread-1', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Rotate signing key'],
    owners: ['worker-m2'],
    goal: 'Verify signing keys',
    nowSeq: 2,
    nowSnippet: 'Checking keys',
    label: 'manual open detour',
  })

  // Poll 1: thread-0 resolves to done; thread-1 transitions to needs_attention.
  env.backend.addPost('sw1', { author: 'worker-m1', text: 'Export completed' })
  env.backend.addPost('sw1', { author: 'worker-m2', text: 'Need key confirmation' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-m1', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'Export completed' }),
    member('worker-m2', {
      status: 'needs_attention',
      run_state: 'stopped',
      rule: 'ended_with_unread',
      reason: 'ended_with_unread',
      evidence_seq: 4,
      last_post_seq: 4,
      last_post_preview: 'Need key confirmation',
    }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'done',
    open: true,
    taskTitles: ['Export ledger rows'],
    owners: ['worker-m1'],
    goal: 'Finish batch export',
    nowSeq: 3,
    nowSnippet: 'Export completed',
    label: 'direct stays open after done',
  })
  assertThreadState(pane, 'thread-1', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Rotate signing key'],
    owners: ['worker-m2'],
    goal: 'Verify signing keys',
    nowSeq: 4,
    nowSnippet: 'Need key confirmation',
    label: 'detour stays open on needs_attention',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-m2'], 'attention line present on poll 1')

  // Poll 2: thread-1 resolves from needs_attention to done; explicit open must still stick.
  env.backend.addPost('sw1', { author: 'worker-m2', text: 'Key rotation done' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-m1', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'Export completed' }),
    member('worker-m2', { status: 'done', run_state: 'stopped', last_post_seq: 5, last_post_preview: 'Key rotation done' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-1', {
    stateKey: 'done',
    open: true,
    taskTitles: ['Rotate signing key'],
    owners: ['worker-m2'],
    goal: 'Verify signing keys',
    nowSeq: 5,
    nowSnippet: 'Key rotation done',
    label: 'detour stays open after needs_attention -> done',
  })
})

test('control: opening an overall-moving thread while filtered on worker-b sticks after All and after resolving to done', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Filter open stickiness on overall-moving thread',
      threads: [
        {
          title: 'Sync jobs',
          goal: 'Drain scheduled jobs',
          tasks: [
            { title: 'Process worker-b queue', owner: 'worker-b' },
            { title: 'Archive worker-c output', owner: 'worker-c' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-b', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'Running batch' }),
      member('worker-c', { status: 'done', run_state: 'stopped', last_post_seq: 1, last_post_preview: 'Archive finished' }),
    ],
    posts: [
      { author: 'worker-c', text: 'Archive finished' },
      { author: 'worker-b', text: 'Running batch' },
    ],
  })

  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Process worker-b queue', 'Archive worker-c output'],
    owners: ['worker-b', 'worker-c'],
    goal: 'Drain scheduled jobs',
    nowSeq: 2,
    nowSnippet: 'Running batch',
    label: 'All initial moving',
  })

  await click(pane.querySelector('[data-team-tile="worker-b"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Process worker-b queue'],
    excludedTitles: ['Archive worker-c output'],
    owners: ['worker-b'],
    goal: 'Drain scheduled jobs',
    nowSeq: 2,
    nowSnippet: 'Running batch',
    label: 'filtered worker-b folded',
  })

  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Process worker-b queue'],
    excludedTitles: ['Archive worker-c output'],
    owners: ['worker-b'],
    goal: 'Drain scheduled jobs',
    nowSeq: 2,
    nowSnippet: 'Running batch',
    label: 'filtered worker-b opened',
  })

  await click(pane.querySelector('[data-team-tile="all"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Process worker-b queue', 'Archive worker-c output'],
    owners: ['worker-b', 'worker-c'],
    goal: 'Drain scheduled jobs',
    nowSeq: 2,
    nowSnippet: 'Running batch',
    label: 'All retains manual open',
  })

  env.backend.addPost('sw1', { author: 'worker-b', text: 'Batch completed' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-b', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'Batch completed' }),
    member('worker-c', { status: 'done', run_state: 'stopped', last_post_seq: 1, last_post_preview: 'Archive finished' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'done',
    open: true,
    taskTitles: ['Process worker-b queue', 'Archive worker-c output'],
    owners: ['worker-b', 'worker-c'],
    goal: 'Drain scheduled jobs',
    nowSeq: 3,
    nowSnippet: 'Batch completed',
    label: 'All stays open after resolving to done',
  })
})

test('control: switching Swarms resets a manually opened moving thread sharing thread-0', async () => {
  const { env, pane } = await openSwarms([
    {
      id: 'swA',
      title: 'Swarm Alpha',
      plan: {
        goal: 'Alpha goal',
        threads: [{ title: 'Alpha stream', goal: 'Stream alpha events', tasks: [{ title: 'Process alpha', owner: 'worker-m' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Alpha moving' }),
      ],
      posts: [{ author: 'worker-m', text: 'Alpha moving' }],
    },
    {
      id: 'swB',
      title: 'Swarm Beta',
      plan: {
        goal: 'Beta goal',
        threads: [{ title: 'Beta stream', goal: 'Stream beta events', tasks: [{ title: 'Process beta', owner: 'worker-m' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Beta moving' }),
      ],
      posts: [{ author: 'worker-m', text: 'Beta moving' }],
    },
  ])

  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Process alpha'],
    owners: ['worker-m'],
    goal: 'Stream alpha events',
    nowSeq: 1,
    nowSnippet: 'Alpha moving',
    label: 'swA opened',
  })

  await switchSwarm(env, pane, 'swB')
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Process beta'],
    owners: ['worker-m'],
    goal: 'Stream beta events',
    nowSeq: 1,
    nowSnippet: 'Beta moving',
    label: 'swB folded with no leak',
  })

  await switchSwarm(env, pane, 'swA')
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Process alpha'],
    owners: ['worker-m'],
    goal: 'Stream alpha events',
    nowSeq: 1,
    nowSnippet: 'Alpha moving',
    label: 'swA reset on return',
  })
})

test('control: clicking thread toggles after the fake SDK settles adds zero REST or gateway requests', async (t) => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Zero network traffic on toggle',
      threads: [
        {
          title: 'Attention thread',
          goal: 'Resolve handoff',
          tasks: [{ title: 'Answer handoff question', owner: 'worker-a' }],
        },
        {
          title: 'Moving thread',
          goal: 'Run validation',
          tasks: [{ title: 'Run schema checks', owner: 'worker-m' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-a', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        reason: 'ended_with_unread',
        evidence_seq: 1,
        last_post_seq: 1,
        last_post_preview: 'Waiting for answer',
      }),
      member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'Running checks' }),
    ],
    posts: [
      { author: 'worker-a', text: 'Waiting for answer' },
      { author: 'worker-m', text: 'Running checks' },
    ],
  })

  // Measure without resetting env.calls or env.fake.requests mid-check.
  const restBefore = env.calls.length
  const gatewayBefore = env.fake.requests.length
  assert.equal(restBefore > 0, true, 'settled Overview recorded initial REST calls')
  assert.equal(gatewayBefore, 0, 'settled Overview made zero gateway calls')

  const initial0 = threadToggle(pane, 'thread-0').getAttribute('aria-expanded') === 'true'
  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: !initial0,
    taskTitles: ['Answer handoff question'],
    owners: ['worker-a'],
    goal: 'Resolve handoff',
    nowSeq: 1,
    nowSnippet: 'Waiting for answer',
    label: 'toggle0 click 1',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: initial0,
    taskTitles: ['Answer handoff question'],
    owners: ['worker-a'],
    goal: 'Resolve handoff',
    nowSeq: 1,
    nowSnippet: 'Waiting for answer',
    label: 'toggle0 click 2',
  })

  await click(threadToggle(pane, 'thread-1'))
  assertThreadState(pane, 'thread-1', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Run schema checks'],
    owners: ['worker-m'],
    goal: 'Run validation',
    nowSeq: 2,
    nowSnippet: 'Running checks',
    label: 'toggle1 click 1',
  })

  await click(threadToggle(pane, 'thread-1'))
  assertThreadState(pane, 'thread-1', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Run schema checks'],
    owners: ['worker-m'],
    goal: 'Run validation',
    nowSeq: 2,
    nowSnippet: 'Running checks',
    label: 'toggle1 click 2',
  })

  const restAfter = env.calls.length
  const gatewayAfter = env.fake.requests.length
  t.diagnostic(`SDK request counts around 4 toggle clicks: rest ${restBefore} -> ${restAfter}, gateway ${gatewayBefore} -> ${gatewayAfter}`)
  assert.equal(restAfter, restBefore, 'clicking toggles adds zero REST requests')
  assert.equal(gatewayAfter, gatewayBefore, 'clicking toggles adds zero gateway requests')
})

// == B. Default-open `needs_attention` threads & sticky three-way fold choices ===================

for (const language of ['en', 'pt-BR']) {
  test(`${language}: no click opens needs_attention thread while moving/done/stopped/queued stay folded and 0-task/label-only have no toggle`, async () => {
    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Ship release safely',
          threads: [
            {
              title: 'Auth',
              goal: 'Unblock token lock',
              tasks: [
                { title: 'Resolve token contention', owner: 'worker-a' },
                { title: 'Refresh session cookie', owner: 'worker-m' },
              ],
            },
            { title: 'Checkout', goal: 'Keep payment moving', tasks: [{ title: 'Validate payment form', owner: 'worker-m' }] },
            { title: 'Migrations', goal: 'Complete DDL rollout', tasks: [{ title: 'Backfill ledger index', owner: 'worker-d' }] },
            { title: 'Parser', goal: 'Resume body scan', tasks: [{ title: 'Parse chunk trailer', owner: 'worker-s' }] },
            {
              title: 'Polish',
              goal: 'Update release docs',
              tasks: [{ title: 'Update upgrade guide', owner: 'worker-q' }, { title: 'Tag release note' }],
            },
            { title: 'Launch checks', goal: 'Run post-deploy check', tasks: [] },
            'Plain string thread',
            { title: 'Plain object thread' },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('worker-a', {
            status: 'needs_attention',
            run_state: 'stopped',
            rule: 'ended_with_unread',
            reason: 'ended_with_unread',
            evidence_seq: 4,
            last_post_seq: 4,
            last_post_preview: 'Token lock needs review',
          }),
          member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 3, last_post_preview: 'Payment checks running' }),
          member('worker-d', { status: 'done', run_state: 'stopped', last_post_seq: 2, last_post_preview: 'Index backfill complete' }),
          member('worker-s', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 1, last_post_preview: 'Paused chunk scan' }),
          member('worker-q', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
        ],
        posts: [
          { author: 'worker-s', text: 'Paused chunk scan' },
          { author: 'worker-d', text: 'Index backfill complete' },
          { author: 'worker-m', text: 'Payment checks running' },
          { author: 'worker-a', text: 'Token lock needs review' },
        ],
      },
      { language },
    )

    assertThreadState(pane, 'thread-0', {
      stateKey: 'needs_attention',
      open: true,
      taskTitles: ['Resolve token contention', 'Refresh session cookie'],
      owners: ['worker-a', 'worker-m'],
      goal: 'Unblock token lock',
      nowSeq: 4,
      nowSnippet: 'Token lock needs review',
      label: `${language} needs_attention default-open`,
    })
    assert.deepEqual(attentionMembersOf(pane), ['worker-a'], `${language}: attention line present`)

    assertThreadState(pane, 'thread-1', {
      stateKey: 'moving',
      open: false,
      taskTitles: ['Validate payment form'],
      owners: ['worker-m'],
      goal: 'Keep payment moving',
      nowSeq: 3,
      nowSnippet: 'Payment checks running',
      label: `${language} moving folded`,
    })
    assertThreadState(pane, 'thread-2', {
      stateKey: 'done',
      open: false,
      taskTitles: ['Backfill ledger index'],
      owners: ['worker-d'],
      goal: 'Complete DDL rollout',
      nowSeq: 2,
      nowSnippet: 'Index backfill complete',
      label: `${language} done folded`,
    })
    assertThreadState(pane, 'thread-3', {
      stateKey: 'stopped',
      open: false,
      taskTitles: ['Parse chunk trailer'],
      owners: ['worker-s'],
      goal: 'Resume body scan',
      nowSeq: 1,
      nowSnippet: 'Paused chunk scan',
      label: `${language} stopped folded`,
    })
    assertThreadState(pane, 'thread-4', {
      stateKey: 'queued',
      open: false,
      taskTitles: ['Update upgrade guide', 'Tag release note'],
      owners: ['worker-q'],
      goal: 'Update release docs',
      label: `${language} queued folded`,
    })

    const allTitles = [
      'Resolve token contention',
      'Refresh session cookie',
      'Validate payment form',
      'Backfill ledger index',
      'Parse chunk trailer',
      'Update upgrade guide',
      'Tag release note',
    ]
    assertNoToggleThread(pane, 'thread-5', {
      structured: true,
      stateKey: 'queued',
      goal: 'Run post-deploy check',
      forbiddenTitles: allTitles,
      label: `${language} 0-task structured`,
    })
    assertNoToggleThread(pane, 'thread-6', {
      structured: false,
      forbiddenTitles: allTitles,
      label: `${language} label-only string`,
    })
    assertNoToggleThread(pane, 'thread-7', {
      structured: false,
      forbiddenTitles: allTitles,
      label: `${language} label-only object`,
    })
  })
}

for (const language of ['en', 'pt-BR']) {
  test(`${language}: closed Swarm still opens a needs_attention thread by default while moving stays folded`, async () => {
    const { pane } = await openOverview(
      {
        state: 'closed',
        plan: {
          goal: 'Closed Swarm review',
          threads: [
            {
              title: 'Unresolved auth',
              goal: 'Check last failure',
              tasks: [{ title: 'Inspect auth handoff', owner: 'worker-a' }],
            },
            {
              title: 'Background sync',
              goal: 'Compare final offset',
              tasks: [{ title: 'Check final offset', owner: 'worker-m' }],
            },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'stopped' }),
          member('worker-a', {
            status: 'needs_attention',
            run_state: 'stopped',
            rule: 'ended_with_unread',
            reason: 'ended_with_unread',
            last_post_seq: 2,
            last_post_preview: 'Ended with unread handoff',
          }),
          member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Offset synced' }),
        ],
        posts: [
          { author: 'worker-m', text: 'Offset synced' },
          { author: 'worker-a', text: 'Ended with unread handoff' },
        ],
      },
      { language },
    )

    assertThreadState(pane, 'thread-0', {
      stateKey: 'needs_attention',
      open: true,
      taskTitles: ['Inspect auth handoff'],
      owners: ['worker-a'],
      goal: 'Check last failure',
      nowSeq: 2,
      nowSnippet: 'Ended with unread handoff',
      label: `${language} closed Swarm needs_attention`,
    })
    assertThreadState(pane, 'thread-1', {
      stateKey: 'moving',
      open: false,
      taskTitles: ['Check final offset'],
      owners: ['worker-m'],
      goal: 'Compare final offset',
      nowSeq: 1,
      nowSnippet: 'Offset synced',
      label: `${language} closed Swarm moving`,
    })
  })
}

test('first click on default-open needs_attention thread folds it and sticks closed across polls; second click re-opens and sticks after done', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Manual fold and re-open stickiness',
      threads: [
        {
          title: 'Payment lock',
          goal: 'Unblock settlement worker',
          tasks: [{ title: 'Release stuck settlement', owner: 'worker-a' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-a', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        reason: 'ended_with_unread',
        evidence_seq: 1,
        last_post_seq: 1,
        last_post_preview: 'Settlement blocked on lock',
      }),
      member('worker-b', { status: 'working', run_state: 'running' }),
    ],
    posts: [{ author: 'worker-a', text: 'Settlement blocked on lock' }],
  })

  // Default open without clicking.
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Release stuck settlement'],
    owners: ['worker-a'],
    goal: 'Unblock settlement worker',
    nowSeq: 1,
    nowSnippet: 'Settlement blocked on lock',
    label: 'default open',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'], 'attention line present initially')

  // First click folds immediately.
  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: false,
    taskTitles: ['Release stuck settlement'],
    owners: ['worker-a'],
    goal: 'Unblock settlement worker',
    nowSeq: 1,
    nowSnippet: 'Settlement blocked on lock',
    label: 'first click folds',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'], 'attention line stays present when folded')

  // Poll 1: worker-a posts an update while remaining needs_attention -> stays closed.
  env.backend.addPost('sw1', { author: 'worker-a', text: 'Still waiting on settlement lock' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-a', {
      status: 'needs_attention',
      run_state: 'stopped',
      rule: 'ended_with_unread',
      reason: 'ended_with_unread',
      evidence_seq: 2,
      last_post_seq: 2,
      last_post_preview: 'Still waiting on settlement lock',
    }),
    member('worker-b', { status: 'working', run_state: 'running' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: false,
    taskTitles: ['Release stuck settlement'],
    owners: ['worker-a'],
    goal: 'Unblock settlement worker',
    nowSeq: 2,
    nowSnippet: 'Still waiting on settlement lock',
    label: 'stays closed after poll 1',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'], 'attention line present after poll 1')

  // Poll 2: unrelated worker changes while worker-a stays needs_attention -> still closed.
  env.backend.addPost('sw1', { author: 'worker-b', text: 'Sibling check passed' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-a', {
      status: 'needs_attention',
      run_state: 'stopped',
      rule: 'ended_with_unread',
      reason: 'ended_with_unread',
      evidence_seq: 2,
      last_post_seq: 2,
      last_post_preview: 'Still waiting on settlement lock',
    }),
    member('worker-b', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'Sibling check passed' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: false,
    taskTitles: ['Release stuck settlement'],
    owners: ['worker-a'],
    goal: 'Unblock settlement worker',
    nowSeq: 2,
    nowSnippet: 'Still waiting on settlement lock',
    label: 'stays closed after poll 2',
  })

  // Second click re-opens and records explicit open.
  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Release stuck settlement'],
    owners: ['worker-a'],
    goal: 'Unblock settlement worker',
    nowSeq: 2,
    nowSnippet: 'Still waiting on settlement lock',
    label: 'second click re-opens',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'], 'attention line present after second click')

  // Poll 3: resolves to done -> explicit open sticks.
  env.backend.addPost('sw1', { author: 'worker-a', text: 'Settlement unblocked and done' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-a', { status: 'done', run_state: 'stopped', last_post_seq: 4, last_post_preview: 'Settlement unblocked and done' }),
    member('worker-b', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'Sibling check passed' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'done',
    open: true,
    taskTitles: ['Release stuck settlement'],
    owners: ['worker-a'],
    goal: 'Unblock settlement worker',
    nowSeq: 4,
    nowSnippet: 'Settlement unblocked and done',
    label: 're-opened thread sticks open after done',
  })
})

test('unset thread (no click) follows polls across moving -> needs_attention -> done', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Auto-follow state transitions',
      threads: [
        {
          title: 'Ledger sync',
          goal: 'Keep ledger reconciled',
          tasks: [{ title: 'Reconcile daily entries', owner: 'worker-x' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-x', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Reconciling batch 1' }),
    ],
    posts: [{ author: 'worker-x', text: 'Reconciling batch 1' }],
  })

  // Initial moving: folded.
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Reconcile daily entries'],
    owners: ['worker-x'],
    goal: 'Keep ledger reconciled',
    nowSeq: 1,
    nowSnippet: 'Reconciling batch 1',
    label: 'initial moving',
  })

  // Poll 1: moving -> needs_attention opens automatically.
  env.backend.addPost('sw1', { author: 'worker-x', text: 'Need decision on mismatch' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-x', {
      status: 'needs_attention',
      run_state: 'stopped',
      rule: 'ended_with_unread',
      reason: 'ended_with_unread',
      evidence_seq: 2,
      last_post_seq: 2,
      last_post_preview: 'Need decision on mismatch',
    }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Reconcile daily entries'],
    owners: ['worker-x'],
    goal: 'Keep ledger reconciled',
    nowSeq: 2,
    nowSnippet: 'Need decision on mismatch',
    label: 'poll moving -> needs_attention opens',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-x'], 'attention line appears with needs_attention')

  // Poll 2: needs_attention -> done folds automatically.
  env.backend.addPost('sw1', { author: 'worker-x', text: 'All entries reconciled' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-x', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'All entries reconciled' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'done',
    open: false,
    taskTitles: ['Reconcile daily entries'],
    owners: ['worker-x'],
    goal: 'Keep ledger reconciled',
    nowSeq: 3,
    nowSnippet: 'All entries reconciled',
    label: 'poll needs_attention -> done folds',
  })
})

test('unset thread starting in needs_attention (no click) folds automatically when resolved to done', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Initial attention resolves cleanly',
      threads: [
        {
          title: 'Handoff check',
          goal: 'Complete handoff steps',
          tasks: [{ title: 'Confirm release tag', owner: 'worker-a' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-a', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'stopped_with_handoff',
        reason: 'stopped_with_handoff',
        evidence_seq: 1,
        last_post_seq: 1,
        last_post_preview: 'Handoff waiting on tag',
      }),
    ],
    posts: [{ author: 'worker-a', text: 'Handoff waiting on tag' }],
  })

  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Confirm release tag'],
    owners: ['worker-a'],
    goal: 'Complete handoff steps',
    nowSeq: 1,
    nowSnippet: 'Handoff waiting on tag',
    label: 'initial needs_attention open',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  env.backend.addPost('sw1', { author: 'worker-a', text: 'Release tag confirmed' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-a', { status: 'done', run_state: 'stopped', last_post_seq: 2, last_post_preview: 'Release tag confirmed' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'done',
    open: false,
    taskTitles: ['Confirm release tag'],
    owners: ['worker-a'],
    goal: 'Complete handoff steps',
    nowSeq: 2,
    nowSnippet: 'Release tag confirmed',
    label: 'resolved to done folds',
  })
})

test('worker filter on unset mixed thread follows displayed state (All open -> worker-b folded -> worker-a open -> All open)', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Mixed thread filter tracking',
      threads: [
        {
          title: 'Auth pipeline',
          goal: 'Stabilize auth pipeline',
          tasks: [
            { title: 'Fix auth lock', owner: 'worker-a' },
            { title: 'Stream auth logs', owner: 'worker-b' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-a', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        reason: 'ended_with_unread',
        evidence_seq: 2,
        last_post_seq: 2,
        last_post_preview: 'Auth lock blocked',
      }),
      member('worker-b', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Streaming auth logs' }),
    ],
    posts: [
      { author: 'worker-b', text: 'Streaming auth logs' },
      { author: 'worker-a', text: 'Auth lock blocked' },
    ],
  })

  // Under All: needs_attention -> open, both tasks rendered.
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Fix auth lock', 'Stream auth logs'],
    owners: ['worker-a', 'worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'All initial',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Filter worker-b: displayed state is moving -> folds.
  await click(pane.querySelector('[data-team-tile="worker-b"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Stream auth logs'],
    excludedTitles: ['Fix auth lock'],
    owners: ['worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 1,
    nowSnippet: 'Streaming auth logs',
    label: 'filter worker-b folds',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Filter worker-a: displayed state is needs_attention -> opens with worker-a's task only.
  await click(pane.querySelector('[data-team-tile="worker-a"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Fix auth lock'],
    excludedTitles: ['Stream auth logs'],
    owners: ['worker-a'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'filter worker-a opens',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Back to All: needs_attention -> opens again with both tasks.
  await click(pane.querySelector('[data-team-tile="all"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Fix auth lock', 'Stream auth logs'],
    owners: ['worker-a', 'worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'All restored open',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])
})

test('closing a mixed thread while filtered on worker-a stays closed after All and across a poll', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Filter close keyed by thread id',
      threads: [
        {
          title: 'Auth pipeline',
          goal: 'Stabilize auth pipeline',
          tasks: [
            { title: 'Fix auth lock', owner: 'worker-a' },
            { title: 'Stream auth logs', owner: 'worker-b' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-a', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        reason: 'ended_with_unread',
        evidence_seq: 2,
        last_post_seq: 2,
        last_post_preview: 'Auth lock blocked',
      }),
      member('worker-b', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Streaming auth logs' }),
    ],
    posts: [
      { author: 'worker-b', text: 'Streaming auth logs' },
      { author: 'worker-a', text: 'Auth lock blocked' },
    ],
  })

  await click(pane.querySelector('[data-team-tile="worker-a"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Fix auth lock'],
    excludedTitles: ['Stream auth logs'],
    owners: ['worker-a'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'filtered worker-a open',
  })

  // Fold while filtered on worker-a.
  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: false,
    taskTitles: ['Fix auth lock'],
    excludedTitles: ['Stream auth logs'],
    owners: ['worker-a'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'filtered worker-a folded',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Clear filter to All -> choice is keyed by thread id, so thread-0 stays closed.
  await click(pane.querySelector('[data-team-tile="all"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: false,
    taskTitles: ['Fix auth lock', 'Stream auth logs'],
    owners: ['worker-a', 'worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'All retains closed choice',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Next poll keeps worker-a needs_attention -> thread-0 stays closed.
  env.backend.addPost('sw1', { author: 'worker-a', text: 'Still blocked on auth lock' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-a', {
      status: 'needs_attention',
      run_state: 'stopped',
      rule: 'ended_with_unread',
      reason: 'ended_with_unread',
      evidence_seq: 3,
      last_post_seq: 3,
      last_post_preview: 'Still blocked on auth lock',
    }),
    member('worker-b', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Streaming auth logs' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: false,
    taskTitles: ['Fix auth lock', 'Stream auth logs'],
    owners: ['worker-a', 'worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 3,
    nowSnippet: 'Still blocked on auth lock',
    label: 'All stays closed across poll',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])
})

test('opening an overall-needs_attention mixed thread while filtered on worker-b sticks after All and after resolving to done', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: 'Filter open keyed by thread id on overall-needs_attention thread',
      threads: [
        {
          title: 'Auth pipeline',
          goal: 'Stabilize auth pipeline',
          tasks: [
            { title: 'Fix auth lock', owner: 'worker-a' },
            { title: 'Stream auth logs', owner: 'worker-b' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('worker-a', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        reason: 'ended_with_unread',
        evidence_seq: 2,
        last_post_seq: 2,
        last_post_preview: 'Auth lock blocked',
      }),
      member('worker-b', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Streaming auth logs' }),
    ],
    posts: [
      { author: 'worker-b', text: 'Streaming auth logs' },
      { author: 'worker-a', text: 'Auth lock blocked' },
    ],
  })

  // Unset under All -> open by default.
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Fix auth lock', 'Stream auth logs'],
    owners: ['worker-a', 'worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'All default-open',
  })

  // Filter worker-b -> moving, so unset folds.
  await click(pane.querySelector('[data-team-tile="worker-b"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Stream auth logs'],
    excludedTitles: ['Fix auth lock'],
    owners: ['worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 1,
    nowSnippet: 'Streaming auth logs',
    label: 'filtered worker-b folded',
  })

  // Click toggle while filtered on worker-b -> records explicit open for thread-0.
  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Stream auth logs'],
    excludedTitles: ['Fix auth lock'],
    owners: ['worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 1,
    nowSnippet: 'Streaming auth logs',
    label: 'filtered worker-b manually opened',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Clear filter to All -> open.
  await click(pane.querySelector('[data-team-tile="all"]'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Fix auth lock', 'Stream auth logs'],
    owners: ['worker-a', 'worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 2,
    nowSnippet: 'Auth lock blocked',
    label: 'All stays open',
  })

  // Resolve both workers to done -> explicit open recorded under worker-b still sticks!
  env.backend.addPost('sw1', { author: 'worker-a', text: 'Auth lock fixed' })
  env.backend.addPost('sw1', { author: 'worker-b', text: 'Log stream complete' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('worker-a', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'Auth lock fixed' }),
    member('worker-b', { status: 'done', run_state: 'stopped', last_post_seq: 4, last_post_preview: 'Log stream complete' }),
  ])
  await env.tick()

  assertThreadState(pane, 'thread-0', {
    stateKey: 'done',
    open: true,
    taskTitles: ['Fix auth lock', 'Stream auth logs'],
    owners: ['worker-a', 'worker-b'],
    goal: 'Stabilize auth pipeline',
    nowSeq: 4,
    nowSnippet: 'Log stream complete',
    label: 'All stays open after resolving to done',
  })
})

test('Swarm switch resets choices across Swarms sharing thread-0 and thread-1 and restores defaults on return', async () => {
  const { env, pane } = await openSwarms([
    {
      id: 'swA',
      title: 'Swarm Alpha',
      plan: {
        goal: 'Alpha release',
        threads: [
          { title: 'Alpha moving', goal: 'Drain alpha queue', tasks: [{ title: 'Process alpha batch', owner: 'worker-m' }] },
          { title: 'Alpha attention', goal: 'Unblock alpha lock', tasks: [{ title: 'Resolve alpha lock', owner: 'worker-a' }] },
        ],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Alpha batch moving' }),
        member('worker-a', {
          status: 'needs_attention',
          run_state: 'stopped',
          rule: 'ended_with_unread',
          reason: 'ended_with_unread',
          evidence_seq: 2,
          last_post_seq: 2,
          last_post_preview: 'Alpha lock blocked',
        }),
      ],
      posts: [
        { author: 'worker-m', text: 'Alpha batch moving' },
        { author: 'worker-a', text: 'Alpha lock blocked' },
      ],
    },
    {
      id: 'swB',
      title: 'Swarm Beta',
      plan: {
        goal: 'Beta release',
        threads: [
          { title: 'Beta moving', goal: 'Drain beta queue', tasks: [{ title: 'Process beta batch', owner: 'worker-m' }] },
          { title: 'Beta attention', goal: 'Unblock beta handoff', tasks: [{ title: 'Resolve beta handoff', owner: 'worker-b' }] },
        ],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('worker-m', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Beta batch moving' }),
        member('worker-b', {
          status: 'needs_attention',
          run_state: 'stopped',
          rule: 'stopped_with_handoff',
          reason: 'stopped_with_handoff',
          evidence_seq: 2,
          last_post_seq: 2,
          last_post_preview: 'Beta handoff waiting',
        }),
      ],
      posts: [
        { author: 'worker-m', text: 'Beta batch moving' },
        { author: 'worker-b', text: 'Beta handoff waiting' },
      ],
    },
  ])

  // Swarm A defaults: thread-0 folded, thread-1 open.
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Process alpha batch'],
    owners: ['worker-m'],
    goal: 'Drain alpha queue',
    nowSeq: 1,
    nowSnippet: 'Alpha batch moving',
    label: 'swA initial thread-0',
  })
  assertThreadState(pane, 'thread-1', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Resolve alpha lock'],
    owners: ['worker-a'],
    goal: 'Unblock alpha lock',
    nowSeq: 2,
    nowSnippet: 'Alpha lock blocked',
    label: 'swA initial thread-1',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Override both in Swarm A: close thread-1 (needs_attention) and open thread-0 (moving).
  await click(threadToggle(pane, 'thread-1'))
  await click(threadToggle(pane, 'thread-0'))
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: true,
    taskTitles: ['Process alpha batch'],
    owners: ['worker-m'],
    goal: 'Drain alpha queue',
    nowSeq: 1,
    nowSnippet: 'Alpha batch moving',
    label: 'swA manually opened thread-0',
  })
  assertThreadState(pane, 'thread-1', {
    stateKey: 'needs_attention',
    open: false,
    taskTitles: ['Resolve alpha lock'],
    owners: ['worker-a'],
    goal: 'Unblock alpha lock',
    nowSeq: 2,
    nowSnippet: 'Alpha lock blocked',
    label: 'swA manually closed thread-1',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])

  // Switch to Swarm B: thread-0 renders folded and thread-1 renders open (zero leak across Swarms).
  await switchSwarm(env, pane, 'swB')
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Process beta batch'],
    owners: ['worker-m'],
    goal: 'Drain beta queue',
    nowSeq: 1,
    nowSnippet: 'Beta batch moving',
    label: 'swB thread-0 folded',
  })
  assertThreadState(pane, 'thread-1', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Resolve beta handoff'],
    owners: ['worker-b'],
    goal: 'Unblock beta handoff',
    nowSeq: 2,
    nowSnippet: 'Beta handoff waiting',
    label: 'swB thread-1 open',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-b'])

  // Switch back to Swarm A: defaults apply again (thread-0 folded, thread-1 open).
  await switchSwarm(env, pane, 'swA')
  assertThreadState(pane, 'thread-0', {
    stateKey: 'moving',
    open: false,
    taskTitles: ['Process alpha batch'],
    owners: ['worker-m'],
    goal: 'Drain alpha queue',
    nowSeq: 1,
    nowSnippet: 'Alpha batch moving',
    label: 'swA return thread-0 default folded',
  })
  assertThreadState(pane, 'thread-1', {
    stateKey: 'needs_attention',
    open: true,
    taskTitles: ['Resolve alpha lock'],
    owners: ['worker-a'],
    goal: 'Unblock alpha lock',
    nowSeq: 2,
    nowSnippet: 'Alpha lock blocked',
    label: 'swA return thread-1 default open',
  })
  assert.deepEqual(attentionMembersOf(pane), ['worker-a'])
})
