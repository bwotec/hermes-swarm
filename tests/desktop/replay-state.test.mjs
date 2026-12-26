// Pure Replay engine tests: constants, delay pacing, state projection, freeze cutoff, and checkpoints.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const {
  REPLAY_CHECKPOINT_EVERY, REPLAY_EVEN_MS, REPLAY_HOLD_MS, REPLAY_SPEEDS, REPLAY_TRAVEL_MS,
  mentionsFold, replayCheckpoints, replayDelay, replayStateAt,
} = await import(new URL(`file://${PLUGIN_PATH}`).href)

const T = 1_800_000_000
const post = (seq, at, author, text, extra = {}) => ({
  swarm_id: 'sw1', seq, author, kind: 'post', text, mentions: [], mention_all: false, refs: [], created_at: T + at, ...extra,
})
const pair = (from, to, direct, broadcast) => ({ from, to, direct, broadcast })

function buildStateFixture() {
  const roster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    { name: 'w-resume', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'w-same', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'w-late', role: 'worker', created_at: T + 30, killed_at: T + 60, run_state: 'killed' },
  ]
  const runs = [
    { member: 'w-resume', started_at: T + 10, ended_at: T + 30 },
    { member: 'w-resume', started_at: T + 40, ended_at: T + 50 },
    { member: 'w-same', started_at: T + 10, ended_at: T + 35 },
    { member: 'w-same', started_at: T + 40, ended_at: T + 70 },
    { member: 'w-late', started_at: T + 30, ended_at: T + 70 },
  ]
  const posts = [
    post(1, 10, 'coordinator', '@w-same Finish with [done]', { kind: 'brief', mentions: ['w-same'] }),
    post(2, 20, 'W-RESUME', '@all [DONE] part one', { mention_all: true }),
    post(3, 30, 'w-late', '@coordinator joined', { mentions: ['COORDINATOR'] }),
    post(4, 40, 'w-same', '@w-resume [done] handoff', { mentions: ['w-resume'] }),
    post(5, 50, 'coordinator', '@all sync', { mention_all: true }),
    post(6, 60, 'coordinator', '@all wrap', { mention_all: true }),
  ]
  return { posts, roster, runs, swarm: { created_at: T } }
}

test('constants and replayDelay across even/real pacings, speeds, clamps, and null fromPost', () => {
  assert.deepEqual(
    [REPLAY_EVEN_MS, REPLAY_HOLD_MS, REPLAY_TRAVEL_MS, REPLAY_CHECKPOINT_EVERY, REPLAY_SPEEDS],
    [1400, 300, 850, 100, [0.5, 1, 2, 4, 8]],
  )
  const a = post(1, 0, 'a', 'x')
  assert.deepEqual(REPLAY_SPEEDS.map((speed) => replayDelay(a, post(2, 10, 'a', 'y'), { pacing: 'even', speed })), [2800, 1400, 700, 350, 175])
  for (const [gap, expected] of [
    [0, [150, 150, 150, 150, 150]],
    [6, [200, 150, 150, 150, 150]],
    [60, [2000, 1000, 500, 250, 150]],
    [600, [2000, 2000, 2000, 2000, 1250]],
  ]) {
    assert.deepEqual(REPLAY_SPEEDS.map((speed) => replayDelay(a, post(2, gap, 'a', 'y'), { pacing: 'real', speed })), expected, `real ${gap}s`)
  }
  for (const pacing of ['even', 'real']) {
    for (const speed of REPLAY_SPEEDS) assert.equal(replayDelay(null, post(1, 10, 'a', 'x'), { pacing, speed }), 300, `null ${pacing} ${speed}x`)
  }
})

test('replayStateAt covers continue runs, kill, [done], @all, mid-way enlist, same-second boundaries, and brief [done]', () => {
  const frozen = buildStateFixture()
  const p1 = { 'coordinator->w-same': pair('coordinator', 'w-same', 1, 0) }
  const p2 = { ...p1, 'w-resume->coordinator': pair('w-resume', 'coordinator', 0, 1), 'w-resume->w-same': pair('w-resume', 'w-same', 0, 1) }
  const p3 = { 'coordinator->w-same': p1['coordinator->w-same'], 'w-late->coordinator': pair('w-late', 'coordinator', 1, 0), 'w-resume->coordinator': p2['w-resume->coordinator'], 'w-resume->w-same': p2['w-resume->w-same'] }
  const p4 = { ...p3, 'w-same->w-resume': pair('w-same', 'w-resume', 1, 0) }
  const p5 = {
    'coordinator->w-late': pair('coordinator', 'w-late', 0, 1), 'coordinator->w-resume': pair('coordinator', 'w-resume', 0, 1),
    'coordinator->w-same': pair('coordinator', 'w-same', 1, 1), 'w-late->coordinator': p4['w-late->coordinator'],
    'w-resume->coordinator': p4['w-resume->coordinator'], 'w-resume->w-same': p4['w-resume->w-same'], 'w-same->w-resume': p4['w-same->w-resume'],
  }
  const p6 = { ...p5, 'coordinator->w-resume': pair('coordinator', 'w-resume', 0, 2), 'coordinator->w-same': pair('coordinator', 'w-same', 1, 2) }
  const table = [
    [0, { k: 0, seq: null, author: null, recipients: [], mentionAll: false }, { coordinator: 'resting', 'w-resume': 'working', 'w-same': 'working', 'w-late': 'notEnlisted' }, {}],
    [1, { k: 1, seq: 1, author: 'coordinator', recipients: ['w-same'], mentionAll: false }, { coordinator: 'working', 'w-resume': 'working', 'w-same': 'working', 'w-late': 'notEnlisted' }, p1],
    [2, { k: 2, seq: 2, author: 'w-resume', recipients: ['coordinator', 'w-same'], mentionAll: true }, { coordinator: 'working', 'w-resume': 'done', 'w-same': 'working', 'w-late': 'notEnlisted' }, p2],
    [3, { k: 3, seq: 3, author: 'w-late', recipients: ['coordinator'], mentionAll: false }, { coordinator: 'working', 'w-resume': 'done', 'w-same': 'working', 'w-late': 'working' }, p3],
    [4, { k: 4, seq: 4, author: 'w-same', recipients: ['w-resume'], mentionAll: false }, { coordinator: 'working', 'w-resume': 'working', 'w-same': 'done', 'w-late': 'working' }, p4],
    [5, { k: 5, seq: 5, author: 'coordinator', recipients: ['w-late', 'w-resume', 'w-same'], mentionAll: true }, { coordinator: 'working', 'w-resume': 'resting', 'w-same': 'done', 'w-late': 'working' }, p5],
    [6, { k: 6, seq: 6, author: 'coordinator', recipients: ['w-resume', 'w-same'], mentionAll: true }, { coordinator: 'working', 'w-resume': 'resting', 'w-same': 'done', 'w-late': 'retired' }, p6],
  ]
  for (const [k, meta, members, pairs] of table) {
    const state = replayStateAt(frozen, k)
    const { k: sk, seq, author, recipients, mentionAll } = state
    assert.equal(JSON.stringify({ k: sk, seq, author, recipients, mentionAll }), JSON.stringify(meta), `meta k=${k}`)
    assert.equal(JSON.stringify(state.members), JSON.stringify(members), `members k=${k}`)
    assert.equal(JSON.stringify(state.fold.pairs), JSON.stringify(pairs), `pairs k=${k}`)
  }
})

test('same cutoff is unchanged after later posts and Run end, and fold equals mentionsFold', () => {
  const base = buildStateFixture()
  const frozen = { ...base, runs: [...base.runs, { member: 'coordinator', started_at: T + 60, ended_at: null }] }
  const live = {
    ...frozen,
    posts: [...frozen.posts, post(7, 80, 'w-resume', '@coordinator [done] later', { mentions: ['coordinator'] })],
    runs: [...base.runs, { member: 'coordinator', started_at: T + 60, ended_at: T + 80 }],
  }
  for (let k = 0; k <= frozen.posts.length; k += 1) {
    const fState = replayStateAt(frozen, k)
    assert.equal(JSON.stringify(fState), JSON.stringify(replayStateAt(live, k)), `cutoff k=${k}`)
    assert.equal(JSON.stringify(fState.fold), JSON.stringify(mentionsFold(null, frozen.posts.slice(0, k), frozen.roster)), `fold k=${k}`)
  }
})

test('replayCheckpoints matches uncheckpointed replayStateAt at every k across 250 posts', () => {
  assert.ok(250 > 2 * REPLAY_CHECKPOINT_EVERY)
  const roster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    { name: 'alpha', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'beta', role: 'worker', created_at: T + 80, killed_at: T + 210, run_state: 'killed' },
    { name: 'gamma', role: 'verifier', created_at: T + 120, killed_at: null, run_state: 'running' },
  ]
  const runs = [
    { member: 'alpha', started_at: T + 1, ended_at: T + 95 },
    { member: 'alpha', started_at: T + 110, ended_at: T + 180 },
    { member: 'beta', started_at: T + 80, ended_at: T + 220 },
    { member: 'gamma', started_at: T + 120, ended_at: null },
  ]
  const names = roster.map((m) => m.name)
  const posts = Array.from({ length: 250 }, (_, i) => {
    const seq = i + 1
    const author = names[i % names.length]
    const target = names[(i + 1) % names.length]
    const mentionAll = seq % 25 === 0
    const isDone = seq === 90 || seq === 175 || seq === 240
    return post(seq, seq, author, `${mentionAll ? '@all' : `@${target}`} ${isDone ? '[done]' : `step ${seq}`}`, {
      mentions: mentionAll ? [] : [target], mention_all: mentionAll,
    })
  })
  const frozen = { posts, roster, runs, swarm: { created_at: T } }
  const cp = replayCheckpoints(frozen)
  for (let k = 0; k <= 250; k += 1) {
    assert.equal(JSON.stringify(replayStateAt(frozen, k, cp)), JSON.stringify(replayStateAt(frozen, k, null)), `k=${k}`)
  }
  // The checkpoints of the first posts go on with those that arrive later.
  for (const first of [1, 99, 100, 101, 230]) {
    const grown = replayCheckpoints(frozen, REPLAY_CHECKPOINT_EVERY, replayCheckpoints({ ...frozen, posts: posts.slice(0, first) }))
    assert.deepEqual(grown, cp, `after ${first} posts`)
  }
})
