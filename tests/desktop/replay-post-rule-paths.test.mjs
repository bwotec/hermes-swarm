// Replay post-rule parity across scratch, replayCheckpoints, and prevStep over 260 posts.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const { REPLAY_CHECKPOINT_EVERY, replayCheckpoints, replayStateAt } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const T = 1_800_000_000
const post = (seq, at, author, text, extra = {}) => ({
  swarm_id: 'sw1', seq, author, kind: 'post', text, mentions: [], mention_all: false, refs: [], created_at: T + at, ...extra,
})

function buildLongFixture() {
  const roster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    { name: 'runless', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'alpha', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'late', role: 'verifier', created_at: T + 1000, killed_at: T + 4800, run_state: 'killed' },
  ]
  const runs = [
    { member: 'alpha', started_at: T + 10, ended_at: T + 1200 },
    { member: 'alpha', started_at: T + 2000, ended_at: T + 2600 },
    { member: 'late', started_at: T + 1200, ended_at: T + 2200 },
  ]
  const posts = []
  let now = 0
  for (let seq = 1; seq <= 260; seq += 1) {
    now += seq === 101 ? 300 : 20
    if (seq === 52) {
      posts.push(post(seq, now, 'coordinator', '@late start verification prep', { kind: 'brief', mentions: ['late'] }))
    } else if (seq === 99) {
      posts.push(post(seq, now, 'coordinator', '@runless inspect batch', { mentions: ['runless'] }))
    } else if (seq === 100) {
      posts.push(post(seq, now, 'coordinator', 'checkpoint hundred'))
    } else if (seq === 101 || seq === 201 || seq % 23 === 0) {
      posts.push(post(seq, now, 'system', `system event ${seq}`, { kind: 'system' }))
    } else if (seq === 150) {
      posts.push(post(seq, now, 'coordinator', '@runless can you review?', { mentions: ['runless'] }))
    } else if (seq === 151) {
      posts.push(post(seq, now, 'alpha', 'working on build'))
    } else if (seq === 152) {
      posts.push(post(seq, now, 'runless', 'reviewed batch'))
    } else if (seq === 199) {
      posts.push(post(seq, now, 'coordinator', '@runless please verify', { mentions: ['runless'] }))
    } else if (seq === 200) {
      posts.push(post(seq, now, 'alpha', 'note at checkpoint'))
    } else if (seq === 202) {
      posts.push(post(seq, now, 'runless', 'verified'))
    } else if (seq % 25 === 0) {
      const mentions = seq % 50 === 0 ? ['runless'] : []
      posts.push(post(seq, now, 'coordinator', `@all broadcast ${seq}`, { mentions, mention_all: true }))
    } else if (seq % 17 === 0) {
      posts.push(post(seq, now, 'coordinator', `@alpha waiting on #${seq - 1}`, { mentions: ['alpha'] }))
    } else if (seq % 3 === 0) {
      posts.push(post(seq, now, 'alpha', `@coordinator step ${seq}`, { mentions: ['coordinator'] }))
    } else if (seq % 3 === 1) {
      posts.push(post(seq, now, 'runless', `notes ${seq}`))
    } else {
      posts.push(post(seq, now, 'coordinator', `@runless update ${seq}`, { mentions: ['runless'] }))
    }
  }
  return { posts, roster, runs, swarm: { created_at: T } }
}

test('criterion 10: replayCheckpoints and prevStep chain match uncheckpointed replayStateAt across 260 posts', () => {
  const frozen = buildLongFixture()
  assert.ok(frozen.posts.length >= 250 && frozen.posts.length > 2 * REPLAY_CHECKPOINT_EVERY)

  const cp = replayCheckpoints(frozen)
  let prev = null
  const byK = []
  for (let k = 0; k <= frozen.posts.length; k += 1) {
    const scratch = replayStateAt(frozen, k)
    const fromCp = replayStateAt(frozen, k, cp)
    const fromPrev = replayStateAt(frozen, k, null, prev)
    assert.equal(JSON.stringify(fromCp), JSON.stringify(scratch), `checkpoints k=${k}`)
    assert.equal(JSON.stringify(fromPrev), JSON.stringify(scratch), `prevStep k=${k}`)
    prev = fromPrev
    byK.push(scratch)
  }

  assert.deepEqual([byK[52].members.coordinator, byK[52].members.late], ['working', 'working'], 'late named before Run')
  assert.deepEqual([byK[100].members.coordinator, byK[100].members.runless], ['working', 'working'], 'checkpoint 100')
  assert.deepEqual([byK[101].members.coordinator, byK[101].members.runless], ['working', 'working'], 'system post +300s')
  assert.deepEqual([byK[151].members.coordinator, byK[152].members.coordinator], ['resting', 'working'], 'ask then reply')
  assert.deepEqual([byK[200].members.coordinator, byK[200].members.runless], ['resting', 'working'], 'ask at checkpoint 200')
  assert.deepEqual([byK[201].members.coordinator, byK[201].members.runless], ['resting', 'working'], 'system after checkpoint 200')
  assert.equal(byK[202].members.coordinator, 'working', 'reply after system post wakes Lead')
})
