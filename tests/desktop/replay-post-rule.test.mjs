// Pure Replay post-rule tests for the Lead and Members without a started Run.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const { REPLAY_CHECKPOINT_EVERY, replayCheckpoints, replayStateAt } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const T = 1_800_000_000
const post = (seq, at, author, text, extra = {}) => ({
  swarm_id: 'sw1', seq, author, kind: 'post', text, mentions: [], mention_all: false, refs: [], created_at: T + at, ...extra,
})
const mRec = (name, role = 'worker', created = 0, extra = {}) => ({
  name, role, created_at: T + created, killed_at: null, run_state: 'stopped', ...extra,
})
const fx = (roster, posts, runs = []) => ({ posts, roster, runs, swarm: { created_at: T } })
const membersAt = (frozen, k) => replayStateAt(frozen, k).members

function realShapeFixture() {
  return fx(
    [mRec('coordinator', 'coordinator', 0, { run_state: 'running' }), mRec('coletor'), mRec('verificador', 'verifier', 109)],
    [
      post(1, 0, 'coordinator', 'Collect the recent records and post [done] with the path.', { kind: 'brief', mentions: ['coletor'] }),
      post(2, 62, 'coletor', 'Checkpoint for @verificador: first source parsed cleanly.', { mentions: [] }),
      post(3, 82, 'coletor', '[done] @coordinator records saved and validated.', { mentions: ['coordinator'] }),
      post(4, 109, 'coordinator', 'Check @coletor output on a second source and post [done].', { kind: 'brief', mentions: ['verificador', 'coletor'] }),
      post(5, 178, 'verificador', 'Checkpoint @coordinator: checking each entry now.', { mentions: ['coordinator'] }),
      post(6, 209, 'verificador', '[done] @coordinator @coletor all entries confirmed.', { mentions: ['coordinator', 'coletor'] }),
      post(7, 226, 'system', '[done] Swarm closed: all entries verified.', { kind: 'system', mentions: [] }),
    ],
    [
      { member: 'coletor', started_at: T + 11, ended_at: T + 101 },
      { member: 'verificador', started_at: T + 122, ended_at: T + 217 },
    ],
  )
}

test('criterion 1: real Swarm shape projects Lead and not-yet-started Members from posts', () => {
  const frozen = realShapeFixture()
  const expected = [
    { coordinator: 'resting', coletor: 'resting', verificador: 'notEnlisted' },
    { coordinator: 'working', coletor: 'working', verificador: 'notEnlisted' },
    { coordinator: 'working', coletor: 'working', verificador: 'notEnlisted' },
    { coordinator: 'working', coletor: 'done', verificador: 'notEnlisted' },
    { coordinator: 'working', coletor: 'done', verificador: 'working' },
    { coordinator: 'working', coletor: 'done', verificador: 'working' },
    { coordinator: 'working', coletor: 'done', verificador: 'done' },
    { coordinator: 'working', coletor: 'done', verificador: 'done' },
  ]
  for (let k = 0; k < expected.length; k += 1) assert.deepEqual(membersAt(frozen, k), expected[k], `k=${k}`)
})

test('criterion 3: Lead works on every frame it authored unless row 4 rests it, ignoring its own Runs', () => {
  const real = realShapeFixture()
  assert.deepEqual([membersAt(real, 1).coordinator, membersAt(real, 4).coordinator], ['working', 'working'])

  const frozen = fx(
    [mRec('coordinator', 'coordinator'), mRec('x')],
    [
      post(1, 0, 'coordinator', 'Start the batch.', { kind: 'brief', mentions: ['x'] }),
      post(2, 10, 'coordinator', '@all status update.', { mention_all: true }),
      post(3, 20, 'coordinator', '@x please confirm the output.', { mentions: ['x'] }),
      post(4, 30, 'coordinator', 'Moving to the next batch.'),
    ],
    [{ member: 'coordinator', started_at: T - 10, ended_at: T - 5 }],
  )
  assert.deepEqual([1, 2, 3, 4].map((k) => membersAt(frozen, k).coordinator), ['working', 'working', 'resting', 'working'])
})

test('criterion 4: row 3 works at 44m59s, rests at 45m, and ignores @all even with explicit mentions', () => {
  const roster = [mRec('coordinator', 'coordinator'), mRec('alpha'), mRec('beta')]
  const boundary = fx(roster, [
    post(1, 0, 'coordinator', '@alpha handle batch', { mentions: ['alpha'] }),
    post(2, 2699, 'beta', 'still syncing'),
    post(3, 2700, 'beta', 'next checkpoint'),
  ])
  assert.deepEqual([1, 2, 3].map((k) => membersAt(boundary, k).alpha), ['working', 'working', 'resting'])

  const broadcast = fx(roster, [
    post(1, 0, 'coordinator', '@all sync one', { mentions: [], mention_all: true }),
    post(2, 10, 'coordinator', '@all @alpha sync two', { mentions: ['alpha'], mention_all: true }),
  ])
  assert.deepEqual(
    [membersAt(broadcast, 1).alpha, membersAt(broadcast, 1).beta, membersAt(broadcast, 2).alpha, membersAt(broadcast, 2).beta],
    ['resting', 'resting', 'resting', 'resting'],
  )
})

test('criterion 5: row 5 works at 3m59s and rests at 4m or after three newer Member posts', () => {
  const roster = [mRec('coordinator', 'coordinator'), mRec('x')]
  const byAge = fx(roster, [post(1, 0, 'coordinator', 'starting work'), post(2, 239, 'x', 'update one'), post(3, 240, 'x', 'update two')])
  assert.deepEqual([membersAt(byAge, 2).coordinator, membersAt(byAge, 3).coordinator], ['working', 'resting'])

  const byCount = fx(roster, [
    post(1, 0, 'coordinator', 'starting work'),
    post(2, 10, 'x', 'step one'),
    post(3, 20, 'x', 'step two'),
    post(4, 30, 'x', 'step three'),
  ])
  assert.deepEqual([2, 3, 4].map((k) => membersAt(byCount, k).coordinator), ['working', 'working', 'resting'])
})

test('criterion 6: row 4 rests Lead until first named Member posts, expires at 6h, and prepares ask text', () => {
  const roster = [mRec('coordinator', 'coordinator'), mRec('x'), mRec('y')]
  const flow = fx(roster, [
    post(1, 0, 'coordinator', '@x can you check?', { mentions: ['x'] }),
    post(2, 60, 'y', 'unrelated note'),
    post(3, 120, 'x', 'checked and verified'),
  ])
  assert.deepEqual([1, 2, 3].map((k) => membersAt(flow, k).coordinator), ['resting', 'resting', 'working'])

  const sixHours = fx(roster, [post(1, 0, 'coordinator', '@x can you check?', { mentions: ['x'] }), post(2, 21600, 'y', 'six hours later')])
  assert.equal(membersAt(sixHours, 2).coordinator, 'resting')

  const lineBreak = fx(roster, [post(1, 0, 'coordinator', '@x can\nyou check the output', { mentions: ['x'] }), post(2, 30, 'x', 'confirmed')])
  assert.deepEqual([membersAt(lineBreak, 1).coordinator, membersAt(lineBreak, 2).coordinator], ['resting', 'working'])

  const after400 = fx(roster, [post(1, 0, 'coordinator', `${'a'.repeat(400)} can you check?`, { mentions: ['x'] })])
  assert.equal(membersAt(after400, 1).coordinator, 'working')
})

test('criterion 7: Lead [done] post never marks the Lead Done', () => {
  const roster = [mRec('coordinator', 'coordinator'), mRec('x')]
  const leadDone = fx(roster, [post(1, 0, 'coordinator', '[done] wrapping up the batch')])
  assert.equal(membersAt(leadDone, 1).coordinator, 'working')
})

test('criterion 8: system posts do not advance the post clock or change post-rule state', () => {
  const roster = [mRec('coordinator', 'coordinator'), mRec('x')]
  const sysPost = fx(roster, [
    post(1, 0, 'coordinator', '@x dispatch batch', { mentions: ['x'] }),
    post(2, 300, 'system', 'Swarm status recorded.', { kind: 'system' }),
  ])
  assert.deepEqual(membersAt(sysPost, 1), { coordinator: 'working', x: 'working' })
  assert.deepEqual(membersAt(sysPost, 2), { coordinator: 'working', x: 'working' })
})

test('criterion 9: started Runs keep the Run rule even when named later; before Run start uses post rule', () => {
  const withRuns = fx(
    [mRec('coordinator', 'coordinator'), mRec('done-run'), mRec('late-run')],
    [
      post(1, 30, 'coordinator', '@done-run @late-run take tasks', { mentions: ['done-run', 'late-run'] }),
      post(2, 120, 'late-run', 'in progress'),
      post(3, 160, 'coordinator', '@late-run follow up', { mentions: ['late-run'] }),
    ],
    [{ member: 'done-run', started_at: T + 10, ended_at: T + 20 }, { member: 'late-run', started_at: T + 100, ended_at: T + 150 }],
  )
  assert.deepEqual([membersAt(withRuns, 1)['done-run'], membersAt(withRuns, 1)['late-run']], ['resting', 'working'])
  assert.deepEqual([membersAt(withRuns, 2)['late-run'], membersAt(withRuns, 3)['late-run']], ['working', 'resting'])
})

test('Member without any Run takes the post rule in every frame', () => {
  const runless = fx(
    [mRec('coordinator', 'coordinator'), mRec('scout', 'scout', 0, { killed_at: T + 400 }), mRec('peer')],
    [
      post(1, 0, 'coordinator', '@scout check files', { mentions: ['scout'] }),
      post(2, 60, 'scout', '@peer please confirm', { mentions: ['peer'] }),
      post(3, 120, 'peer', 'confirmed'),
      post(4, 380, 'scout', '[done] all checked', { mentions: ['coordinator'] }),
      post(5, 400, 'coordinator', '@scout closing', { mentions: ['scout'] }),
    ],
  )
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((k) => membersAt(runless, k).scout), ['resting', 'working', 'resting', 'working', 'done', 'retired'])
})

function askIndentFixture(text) {
  return fx(
    [mRec('coordinator', 'coordinator'), mRec('x'), mRec('y')],
    [
      post(1, 0, 'coordinator', text, { mentions: ['x'] }),
      post(2, 60, 'y', 'unrelated update'),
      post(3, 300, 'y', 'five minutes later'),
    ],
  )
}

function leadAcrossReplayPaths(frozen, frames = [1, 2, 3]) {
  const cp1 = replayCheckpoints(frozen, 1)
  const cp2 = replayCheckpoints(frozen, 2)
  const maxK = Math.max(...frames)
  const frameSet = new Set(frames)
  const lead = []
  let prev = replayStateAt(frozen, 0)
  for (let k = 1; k <= maxK; k += 1) {
    const scratch = replayStateAt(frozen, k)
    const fromCp1 = replayStateAt(frozen, k, cp1)
    const fromCp2 = replayStateAt(frozen, k, cp2)
    const fromPrev = replayStateAt(frozen, k, null, prev)
    assert.equal(JSON.stringify(fromCp1), JSON.stringify(scratch), `checkpoint(1) k=${k}`)
    assert.equal(JSON.stringify(fromCp2), JSON.stringify(scratch), `checkpoint(2) k=${k}`)
    assert.equal(JSON.stringify(fromPrev), JSON.stringify(scratch), `prevStep k=${k}`)
    prev = fromPrev
    if (frameSet.has(k)) lead.push(scratch.members.coordinator)
  }
  return lead
}

test('NBSP-indented list marker in ask rests Lead at 0s, 60s, and 300s across all replay paths', () => {
  const frozen = askIndentFixture('@x can\n\u00a0- you check the output')
  assert.deepEqual(leadAcrossReplayPaths(frozen), ['resting', 'resting', 'resting'])
})

test('form-feed-indented list marker in ask rests Lead at 0s, 60s, and 300s across all replay paths', () => {
  const frozen = askIndentFixture('@x can\n\f- you check the output')
  assert.deepEqual(leadAcrossReplayPaths(frozen), ['resting', 'resting', 'resting'])
})

test('vertical-tab-indented list marker in ask rests Lead at 0s, 60s, and 300s across all replay paths', () => {
  const frozen = askIndentFixture('@x can\n\v- you check the output')
  assert.deepEqual(leadAcrossReplayPaths(frozen), ['resting', 'resting', 'resting'])
})

test('ideographic-space-indented list marker in ask rests Lead at 0s, 60s, and 300s across all replay paths', () => {
  const frozen = askIndentFixture('@x can\n\u3000- you check the output')
  assert.deepEqual(leadAcrossReplayPaths(frozen), ['resting', 'resting', 'resting'])
})

test('space and tab indents keep Lead resting; posts with no ask marker stay working while recent', () => {
  assert.deepEqual(leadAcrossReplayPaths(askIndentFixture('@x can\n - you check the output')), ['resting', 'resting', 'resting'], 'space')
  assert.deepEqual(leadAcrossReplayPaths(askIndentFixture('@x can\n\t- you check the output')), ['resting', 'resting', 'resting'], 'tab')
  assert.deepEqual(leadAcrossReplayPaths(askIndentFixture('@x review the output')), ['working', 'working', 'resting'], 'no ask plain')
  assert.deepEqual(leadAcrossReplayPaths(askIndentFixture('@x review\n\u00a0- the output')), ['working', 'working', 'resting'], 'no ask indented list')
})

test('heading marker indented with non-ASCII or control whitespace in ask rests Lead', () => {
  for (const [label, indent] of [
    ['NBSP', '\u00a0'],
    ['form feed', '\f'],
    ['vertical tab', '\v'],
    ['ideographic space', '\u3000'],
    ['space', ' '],
  ]) {
    const frozen = askIndentFixture(`@x can\n${indent}## you check the output`)
    assert.deepEqual(leadAcrossReplayPaths(frozen), ['resting', 'resting', 'resting'], label)
  }
})

test('NBSP-indented ask matches across scratch, default replayCheckpoints, and prevStep', () => {
  const roster = [mRec('coordinator', 'coordinator'), mRec('x'), mRec('y')]
  const posts = []
  for (let seq = 1; seq < REPLAY_CHECKPOINT_EVERY; seq += 1) {
    posts.push(post(seq, seq * 10, 'y', `prep ${seq}`))
  }
  const askSeq = REPLAY_CHECKPOINT_EVERY
  const askAt = askSeq * 10
  posts.push(
    post(askSeq, askAt, 'coordinator', '@x can\n\u00a0- you check the output', { mentions: ['x'] }),
    post(askSeq + 1, askAt + 60, 'y', 'unrelated update'),
    post(askSeq + 2, askAt + 300, 'y', 'five minutes later'),
  )
  const frozen = fx(roster, posts)
  const cp = replayCheckpoints(frozen)
  let prev = replayStateAt(frozen, askSeq - 1)
  const lead = []
  for (const k of [askSeq, askSeq + 1, askSeq + 2]) {
    const scratch = replayStateAt(frozen, k)
    const fromCp = replayStateAt(frozen, k, cp)
    const fromPrev = replayStateAt(frozen, k, null, prev)
    assert.equal(JSON.stringify(fromCp), JSON.stringify(scratch), `default checkpoint k=${k}`)
    assert.equal(JSON.stringify(fromPrev), JSON.stringify(scratch), `prevStep k=${k}`)
    prev = fromPrev
    lead.push(scratch.members.coordinator)
  }
  assert.deepEqual(lead, ['resting', 'resting', 'resting'])
})
