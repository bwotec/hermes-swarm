// Index-reuse and edge-case tests for replayVerdictProjections:
// Verifies O(1)-build-per-frozen-detail reuse via Proxy read counters (no timing assertions),
// rebuild and isolation across distinct frozen objects with the same Swarm id, missing/empty
// verdicts fallbacks, >10-member numeric roster ordering, unsorted/tied verdicts, frame.k bounds,
// and fresh returned collections. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const {
  replayCheckpoints,
  replayStateAt,
  replayVerdictProjections,
} = await import(new URL(`file://${PLUGIN_PATH}`).href)

const T = 1_800_000_000
const INDEX_PROP_RE = /^(?:0|[1-9]\d*)$/

const post = (seq, at, author, text, extra = {}) => ({
  swarm_id: 'sw1',
  seq,
  author,
  kind: 'post',
  text,
  mentions: [],
  mention_all: false,
  refs: [],
  created_at: T + at,
  ...extra,
})

function trackElementReads(array) {
  let reads = 0
  const proxy = new Proxy(array, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && INDEX_PROP_RE.test(prop)) {
        const idx = Number(prop)
        if (idx < target.length) reads += 1
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  return { proxy, reads: () => reads }
}

function buildLargeReplayData(postCount = 200, verdictKindOverride = null) {
  const roster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    { name: 'reviewer-1', role: 'verifier', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'reviewer-2', role: 'verifier', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'coder-1', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'coder-2', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
  ]
  const posts = []
  const verdicts = []
  const producers = ['coder-1', 'coder-2']
  const verifiers = ['reviewer-1', 'reviewer-2']

  for (let seq = 1; seq <= postCount; seq += 1) {
    const at = seq * 10
    if (seq === 1 || seq % 50 === 1) {
      posts.push(post(seq, at, 'coordinator', 'Brief @coder-1 @coder-2 @reviewer-1 @reviewer-2', {
        kind: 'brief',
        mentions: ['coder-1', 'coder-2', 'reviewer-1', 'reviewer-2'],
      }))
    } else if (seq % 10 === 2) {
      const producer = producers[(Math.floor(seq / 10)) % producers.length]
      posts.push(post(seq, at, producer, `[done] delivery #${seq}`, { mentions: ['reviewer-1', 'reviewer-2'] }))
    } else if (seq % 10 === 5) {
      const producer = producers[(Math.floor(seq / 10)) % producers.length]
      const verifier = verifiers[(Math.floor(seq / 10)) % verifiers.length]
      const kind = verdictKindOverride ?? (seq % 30 === 5 ? 'rejected' : 'accepted')
      posts.push(post(seq, at, verifier, `${kind === 'rejected' ? 'REJECT' : 'ACCEPT'} @${producer}`, { mentions: [producer] }))
      verdicts.push({ seq, by: verifier, producer, kind })
    } else {
      posts.push(post(seq, at, 'coordinator', `note #${seq}`, { mentions: ['coder-1'] }))
    }
  }
  return { roster, posts, verdicts }
}

function makeTrackedFrozen(raw) {
  const postsTracker = trackElementReads(raw.posts)
  const rosterTracker = trackElementReads(raw.roster)
  const verdictsTracker = trackElementReads(raw.verdicts)
  const swarm = { id: 'sw1', created_at: T }
  const frozen = {
    posts: postsTracker.proxy,
    roster: rosterTracker.proxy,
    runs: [],
    swarm,
    detail: { id: 'sw1', members: rosterTracker.proxy, verdicts: verdictsTracker.proxy, swarm },
  }
  return { frozen, postsTracker, rosterTracker, verdictsTracker }
}

test('builds verdict index once per frozen detail with zero element rescans across 200 forward and backward frames', () => {
  const raw = buildLargeReplayData(200)
  // Precompute frames on an untracked copy so frame construction does not affect tracked read counters.
  const refFrozen = {
    posts: raw.posts,
    roster: raw.roster,
    runs: [],
    swarm: { id: 'sw1', created_at: T },
    detail: { id: 'sw1', members: raw.roster, verdicts: raw.verdicts, swarm: { id: 'sw1', created_at: T } },
  }
  const cp = replayCheckpoints(refFrozen)
  // 200 scrub frames: 100 forward (k=1..200 step 2) + 100 backward (k=200..2 step -2)
  const scrubKs = []
  for (let k = 1; k <= 200; k += 2) scrubKs.push(k)
  for (let k = 200; k >= 2; k -= 2) scrubKs.push(k)
  assert.equal(scrubKs.length, 200)
  const frames = scrubKs.map((k) => replayStateAt(refFrozen, k, cp))

  const { frozen, postsTracker, rosterTracker, verdictsTracker } = makeTrackedFrozen(raw)

  // Frame 1 triggers the one-time index build.
  const first = replayVerdictProjections(frozen, frames[0])
  assert.equal(first instanceof Map, true)
  const afterFirstPosts = postsTracker.reads()
  const afterFirstRoster = rosterTracker.reads()
  const afterFirstVerdicts = verdictsTracker.reads()
  assert.ok(afterFirstPosts > 0, `expected initial post scan > 0, got ${afterFirstPosts}`)
  assert.ok(afterFirstVerdicts > 0, `expected initial verdict scan > 0, got ${afterFirstVerdicts}`)
  assert.ok(afterFirstRoster > 0, `expected initial roster scan > 0, got ${afterFirstRoster}`)

  // Frames 2..200 (forward + backward) must reuse the cached index with zero element reads.
  for (let i = 1; i < frames.length; i += 1) {
    const proj = replayVerdictProjections(frozen, frames[i])
    assert.equal(proj instanceof Map, true, `frame idx ${i}`)
  }
  assert.equal(postsTracker.reads() - afterFirstPosts, 0, 'zero extra post element reads on frames 2..200')
  assert.equal(verdictsTracker.reads() - afterFirstVerdicts, 0, 'zero extra verdict element reads on frames 2..200')
  assert.equal(rosterTracker.reads() - afterFirstRoster, 0, 'zero extra roster element reads on frames 2..200')
  assert.equal(postsTracker.reads(), raw.posts.length, 'posts scanned exactly once across all 200 frames')
  assert.equal(verdictsTracker.reads(), raw.verdicts.length, 'verdicts scanned exactly once across all 200 frames')
})

test('rebuilds cleanly for each new frozen object (same Swarm id) with zero cross-detail leakage', () => {
  const rawAccepted = buildLargeReplayData(60, 'accepted')
  const rawRejected = buildLargeReplayData(60, 'rejected')
  const refFrozen = {
    posts: rawAccepted.posts,
    roster: rawAccepted.roster,
    runs: [],
    swarm: { id: 'sw1', created_at: T },
    detail: { id: 'sw1', members: rawAccepted.roster, verdicts: rawAccepted.verdicts, swarm: { id: 'sw1', created_at: T } },
  }
  const cp = replayCheckpoints(refFrozen)
  // At k=15, coder-2 delivered at seq 12 and got a verdict at seq 15 (reviewer-2); at k=5, coder-1 got verdict at seq 5.
  const frames = [5, 15, 25, 35, 45, 55, 15, 5].map((k) => replayStateAt(refFrozen, k, cp))

  // frozen1: accepted verdicts
  const t1 = makeTrackedFrozen(rawAccepted)
  const p1First = replayVerdictProjections(t1.frozen, frames[0])
  assert.equal(p1First.get('coder-1')?.verdict?.by?.[0], 'reviewer-1')
  assert.equal(p1First.get('coder-1')?.state, 'awaiting_verdict')
  const t1AfterBuildPosts = t1.postsTracker.reads()
  const t1AfterBuildVerdicts = t1.verdictsTracker.reads()

  // frozen2: brand-new frozen object identity reusing the SAME tracked arrays and SAME Swarm id 'sw1'
  const frozen2 = {
    posts: t1.postsTracker.proxy,
    roster: t1.rosterTracker.proxy,
    runs: [],
    swarm: { id: 'sw1', created_at: T },
    detail: { id: 'sw1', members: t1.rosterTracker.proxy, verdicts: t1.verdictsTracker.proxy, swarm: { id: 'sw1', created_at: T } },
  }
  const p2First = replayVerdictProjections(frozen2, frames[0])
  assert.deepEqual([...p2First.entries()], [...p1First.entries()])
  const t2AfterBuildPosts = t1.postsTracker.reads()
  const t2AfterBuildVerdicts = t1.verdictsTracker.reads()
  assert.ok(t2AfterBuildPosts > t1AfterBuildPosts, 'new frozen object triggers a fresh post index build')
  assert.ok(t2AfterBuildVerdicts > t1AfterBuildVerdicts, 'new frozen object triggers a fresh verdict index build')

  // Subsequent frames on frozen2 do zero extra reads
  for (let i = 1; i < frames.length; i += 1) {
    replayVerdictProjections(frozen2, frames[i])
  }
  assert.equal(t1.postsTracker.reads() - t2AfterBuildPosts, 0, 'frozen2 reuses its own index on later frames')
  assert.equal(t1.verdictsTracker.reads() - t2AfterBuildVerdicts, 0, 'frozen2 reuses its own verdicts index')

  // frozen3: same Swarm id 'sw1' and same posts/roster, but all verdicts are 'rejected'
  const t3 = makeTrackedFrozen(rawRejected)
  const p3 = replayVerdictProjections(t3.frozen, frames[0])
  assert.equal(p3.get('coder-1')?.state, 'must_act')
  assert.equal(p3.get('coder-1')?.state_reason, 'rejected')
  assert.equal(p3.get('coder-1')?.verdict?.kind, 'rejected')

  // Calling frozen1 again still returns frozen1's accepted-round projection with zero extra reads
  const p1Again = replayVerdictProjections(t1.frozen, frames[0])
  assert.equal(p1Again.get('coder-1')?.state, 'awaiting_verdict')
  assert.equal(p1Again.get('coder-1')?.verdict?.kind, 'none')
  assert.equal(t1.postsTracker.reads() - t2AfterBuildPosts, 0, 'frozen1 cache unaffected by frozen3')
})

test('missing verdicts skips indexing and returns empty Map; empty verdicts [] still projects awaiting_verdict and done', () => {
  const raw = buildLargeReplayData(20)
  const postsTracker = trackElementReads(raw.posts)
  const swarm = { id: 'sw1', created_at: T }
  const noVerdicts = {
    posts: postsTracker.proxy,
    roster: raw.roster,
    runs: [],
    swarm,
    detail: { id: 'sw1', members: raw.roster, swarm },
  }
  const frameAt12 = replayStateAt({ ...noVerdicts, posts: raw.posts }, 12)
  const missingProj = replayVerdictProjections(noVerdicts, frameAt12)
  assert.equal(missingProj instanceof Map, true)
  assert.equal(missingProj.size, 0)
  assert.equal(postsTracker.reads(), 0, 'missing verdicts returns before scanning posts')

  // Empty verdicts array [] must NOT take the missing-verdicts shortcut
  const emptyVerdictsPosts = trackElementReads(raw.posts)
  const emptyVerdictsArr = trackElementReads([])
  const emptyFrozen = {
    posts: emptyVerdictsPosts.proxy,
    roster: raw.roster,
    runs: [],
    swarm,
    detail: { id: 'sw1', members: raw.roster, verdicts: emptyVerdictsArr.proxy, swarm },
  }
  const frameAt2 = replayStateAt({ ...emptyFrozen, posts: raw.posts }, 2)
  const proj1 = replayVerdictProjections(emptyFrozen, frameAt2)
  assert.deepEqual([...proj1.entries()], [
    ['coder-1', {
      state: 'awaiting_verdict',
      state_reason: null,
      verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-1', 'reviewer-2'] },
      waiting_on: ['reviewer-1', 'reviewer-2'],
    }],
  ])
  const readsAfter1 = emptyVerdictsPosts.reads()
  const proj2 = replayVerdictProjections(emptyFrozen, frameAt12)
  assert.equal(proj2.get('coder-2')?.state, 'awaiting_verdict')
  assert.equal(emptyVerdictsPosts.reads() - readsAfter1, 0, 'empty verdicts index is cached across frames')
})

test('preserves numeric roster order for >10 members, unsorted/tied verdicts, frame.k bounds, and fresh arrays', () => {
  // 13 members: coordinator (0), v-01..v-11 (1..11), coder-1 (12)
  const verifiers = Array.from({ length: 11 }, (_, i) => `v-${String(i + 1).padStart(2, '0')}`)
  const roster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    ...verifiers.map((name) => ({ name, role: 'verifier', created_at: T, killed_at: null, run_state: 'stopped' })),
    { name: 'coder-1', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
  ]
  const posts = [
    post(1, 10, 'coordinator', 'Brief all verifiers', {
      kind: 'brief',
      mentions: ['coder-1', ...[...verifiers].reverse()],
    }),
    post(2, 20, 'coder-1', '[done] ready for 11 verifiers'),
    post(3, 30, 'v-11', 'ACCEPT @coder-1'),
    post(4, 40, 'v-02', 'ACCEPT @coder-1'),
    post(5, 50, 'v-10', 'ACCEPT @coder-1'),
    post(6, 60, 'v-01', 'ACCEPT @coder-1'),
  ]
  // Unsorted verdicts with equal-seq tie:
  // For coder-1 at k=6, last verdict in input array order is seq 4 (after seq 6), and at k=5, seq 5 tie preserves order.
  const verdicts = [
    { seq: 6, by: 'v-01', producer: 'coder-1', kind: 'accepted' },
    { seq: 3, by: 'v-11', producer: 'coder-1', kind: 'accepted' },
    { seq: 5, by: 'v-10', producer: 'coder-1', kind: 'accepted' },
    { seq: 4, by: 'v-02', producer: 'coder-1', kind: 'accepted' },
  ]
  const frozen = {
    posts,
    roster,
    runs: [],
    swarm: { id: 'sw-order', created_at: T },
    detail: { id: 'sw-order', members: roster, verdicts, swarm: { id: 'sw-order', created_at: T } },
  }

  // >10-member numeric roster ordering in by ([1, 2, 10, 11], NOT string-sorted [1, 10, 11, 2]) and pending
  const frame6 = replayStateAt(frozen, 6)
  const proj6 = replayVerdictProjections(frozen, frame6)
  const c1 = proj6.get('coder-1')
  assert.deepEqual(c1.verdict.by, ['v-01', 'v-02', 'v-10', 'v-11'])
  assert.deepEqual(c1.verdict.pending, ['v-03', 'v-04', 'v-05', 'v-06', 'v-07', 'v-08', 'v-09'])
  assert.deepEqual(c1.waiting_on, ['v-03', 'v-04', 'v-05', 'v-06', 'v-07', 'v-08', 'v-09'])

  // Fresh returned arrays & Map: mutating output must not leak into subsequent calls
  c1.verdict.by.push('mutated-by')
  c1.verdict.pending.push('mutated-pending')
  c1.waiting_on.push('mutated-wait')
  proj6.delete('coder-1')
  const proj6Again = replayVerdictProjections(frozen, frame6)
  assert.deepEqual(proj6Again.get('coder-1').verdict.by, ['v-01', 'v-02', 'v-10', 'v-11'])
  assert.deepEqual(proj6Again.get('coder-1').verdict.pending, ['v-03', 'v-04', 'v-05', 'v-06', 'v-07', 'v-08', 'v-09'])
  assert.deepEqual(proj6Again.get('coder-1').waiting_on, ['v-03', 'v-04', 'v-05', 'v-06', 'v-07', 'v-08', 'v-09'])

  // Unsorted & tied verdicts: original array order determines `.at(-1)` for both accepted and rejected
  const tieRoster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    { name: 'v-1', role: 'verifier', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'v-2', role: 'verifier', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'w-acc', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'w-rej', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
  ]
  const tiePosts = [
    post(1, 10, 'w-acc', '[done] acc'),
    post(2, 20, 'w-rej', '[done] rej'),
    post(3, 30, 'v-1', 'verdicts round A'),
    post(4, 40, 'v-2', 'verdicts round B'),
  ]
  const tieVerdicts = [
    // Out-of-order seqs: seq 4 comes BEFORE seq 3 in the input array -> `.at(-1)` is seq 3!
    { seq: 4, by: 'v-2', producer: 'w-acc', kind: 'accepted' },
    { seq: 3, by: 'v-1', producer: 'w-acc', kind: 'accepted' },
    // Out-of-order rejects + same-seq tie: seq 4 reject before seq 3 reject -> `.at(-1)` is seq 3!
    { seq: 4, by: 'v-2', producer: 'w-rej', kind: 'rejected' },
    { seq: 3, by: 'v-1', producer: 'w-rej', kind: 'rejected' },
    { seq: 3, by: 'coordinator', producer: 'w-rej', kind: 'accepted' },
  ]
  const tieFrozen = {
    posts: tiePosts,
    roster: tieRoster,
    runs: [],
    swarm: { id: 'sw-tie', created_at: T },
    detail: { id: 'sw-tie', members: tieRoster, verdicts: tieVerdicts, swarm: { id: 'sw-tie', created_at: T } },
  }
  const tieFrame = replayStateAt(tieFrozen, 4)
  const tieProj = replayVerdictProjections(tieFrozen, tieFrame)
  assert.deepEqual(tieProj.get('w-acc'), {
    state: 'accepted',
    state_reason: null,
    verdict: { kind: 'accepted', seq: 3, by: ['v-1', 'v-2'], pending: [] },
    waiting_on: [],
  })
  assert.deepEqual(tieProj.get('w-rej'), {
    state: 'must_act',
    state_reason: 'rejected',
    verdict: { kind: 'rejected', seq: 3, by: ['coordinator', 'v-1', 'v-2'], pending: [] },
    waiting_on: [],
  })

  // frame.k bounds: 0, negative, fractional (2.9 -> 2), NaN, undefined, > posts.length
  const synthMembers = { 'coder-1': 'done' }
  const at0 = [...replayVerdictProjections(frozen, { k: 0, members: synthMembers }).entries()]
  const atNeg = [...replayVerdictProjections(frozen, { k: -5, members: synthMembers }).entries()]
  const atNaN = [...replayVerdictProjections(frozen, { k: Number.NaN, members: synthMembers }).entries()]
  const atUndef = [...replayVerdictProjections(frozen, { members: synthMembers }).entries()]
  const expectedAt0 = [[
    'coder-1',
    { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: [] }, waiting_on: ['coordinator'] },
  ]]
  assert.deepEqual(at0, expectedAt0, 'k=0')
  assert.deepEqual(atNeg, expectedAt0, 'k=-5')
  assert.deepEqual(atNaN, expectedAt0, 'k=NaN')
  assert.deepEqual(atUndef, expectedAt0, 'k=undefined')

  // Fractional k=2.9 matches slice(0, 2.9) -> first 2 posts (brief + [done], seqAt=2, 0 verdicts yet)
  assert.deepEqual(
    [...replayVerdictProjections(frozen, { k: 2.9, members: synthMembers }).entries()],
    [[
      'coder-1',
      { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: verifiers }, waiting_on: verifiers },
    ]],
    'k=2.9 truncates to 2',
  )

  // k > posts.length clamps to posts.length
  assert.deepEqual(
    [...replayVerdictProjections(frozen, { k: 999, members: frame6.members }).entries()],
    [...proj6Again.entries()],
    'k > posts.length matches final frame',
  )
})
