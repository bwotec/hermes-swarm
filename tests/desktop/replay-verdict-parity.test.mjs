// Parity tests for replayVerdictProjections: pins the exact ordered Map output across every
// frame of a multi-round Replay fixture (briefs, verifier posts, multi-verifier rounds, REJECT and
// redelivery, notEnlisted and retired verifiers, Lead verdicts, verifier/scout [done] and REJECT,
// case-insensitive matching, non-contiguous seqs, forward/backward/random scrubbing, and fallbacks).
// Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const {
  replayCheckpoints,
  replayStateAt,
  replayVerdictProjections,
} = await import(new URL(`file://${PLUGIN_PATH}`).href)

const T = 1_800_000_000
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

function buildVerdictFixture() {
  const roster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    { name: 'reviewer-1', role: 'verifier', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'coder-a', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'scout-1', role: 'scout', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'reviewer-2', role: 'verifier', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'coder-b', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'qa-late', role: 'verifier', created_at: T + 70, killed_at: T + 140, run_state: 'killed' },
    { name: 'coder-c', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
  ]
  const posts = [
    // k=1: brief naming producer + multiple verifiers (out of roster order) + notEnlisted verifier + unknown name
    post(10, 10, 'coordinator', 'Work on @coder-a with @reviewer-2, @reviewer-1, @qa-late', {
      kind: 'brief',
      mentions: ['CODER-A', 'reviewer-2', 'reviewer-1', 'qa-late', 'ghost'],
    }),
    // k=2: coder-a delivers round 1 while qa-late is still notEnlisted
    post(12, 20, 'CODER-A', '[done] round 1 built', { mentions: ['reviewer-1', 'reviewer-2'] }),
    // k=3: coder-b delivers with no linked verifier yet (awaits coordinator)
    post(15, 30, 'coder-b', '[done] initial draft'),
    // k=4: verifier post mentions coder-b (case-insensitive) -> links reviewer-2 to coder-b
    post(18, 40, 'Reviewer-2', '@CODER-B taking a look', { mentions: ['CODER-B'] }),
    // k=5: reviewer-2 accepts coder-a (case-insensitive verdict producer & by)
    post(21, 50, 'reviewer-2', 'ACCEPT @coder-a looks good', { mentions: ['coder-a'] }),
    // k=6: reviewer-1 posts [done] + REJECT coder-a (by in roster order; reviewer-1 own [done] is plain done)
    post(25, 60, 'reviewer-1', '[done]\nREJECT @coder-a missing edge case', { mentions: ['coder-a'] }),
    // k=7: qa-late is now enlisted -> joins coder-a pending even while rejected
    post(28, 70, 'qa-late', '@coordinator joined late', { mentions: ['coordinator'] }),
    // k=8: Lead also REJECTs coder-a -> latest REJECT seq wins, by in roster order
    post(30, 80, 'COORDINATOR', 'REJECT @coder-a fix lint too', { mentions: ['coder-a'] }),
    // k=9: scout-1 posts own [done] -> plain done
    post(33, 90, 'scout-1', '[done] recon finished'),
    // k=10: coder-a redelivers [done] -> resets round 1 verdicts; all 3 verifiers pending
    post(36, 100, 'coder-a', '[done] round 2 fixed', { mentions: ['reviewer-1', 'reviewer-2', 'qa-late'] }),
    // k=11: reviewer-2 posts [done] + two verdicts at the same seq (coder-a + coder-b)
    post(40, 110, 'reviewer-2', '[done]\nACCEPT @coder-a\nACCEPT @coder-b', { mentions: ['coder-a', 'coder-b'] }),
    // k=12: reviewer-1 accepts coder-a (reviewer-1 leaves done; coder-a still awaits qa-late)
    post(42, 120, 'reviewer-1', 'ACCEPT @coder-a verified', { mentions: ['coder-a'] }),
    // k=13: coder-c delivers with no linked verifiers -> awaiting coordinator
    post(45, 130, 'coder-c', '[done] standalone task'),
    // k=14: qa-late retires at t=140 -> drops from pending; coder-a flips to accepted (seq 42)
    post(48, 140, 'coordinator', 'Retiring @qa-late', { mentions: ['qa-late'] }),
    // k=15: Lead accepts coder-c
    post(50, 150, 'coordinator', 'ACCEPT @coder-c ship it', { mentions: ['coder-c'] }),
    // k=16: Lead REJECTs scout-1's [done]
    post(53, 160, 'coordinator', 'REJECT @scout-1 cite sources', { mentions: ['scout-1'] }),
    // k=17: Lead REJECTs reviewer-2's [done]
    post(56, 170, 'coordinator', 'REJECT @reviewer-2 missed test', { mentions: ['reviewer-2'] }),
    // k=18: scout-1 redelivers [done] -> flips back to plain done
    post(60, 180, 'scout-1', '[done] sources cited'),
    // k=19: reviewer-1 posts [done] -> plain done again
    post(62, 190, 'reviewer-1', '[done] signoff complete'),
    // k=20: coder-b posts non-done follow-up -> leaves done state and projection Map
    post(65, 200, 'coder-b', 'Follow-up note after accept'),
  ]
  const verdicts = [
    { seq: 21, by: 'Reviewer-2', producer: 'CODER-A', kind: 'accepted' },
    { seq: 25, by: 'reviewer-1', producer: 'coder-a', kind: 'rejected' },
    { seq: 30, by: 'COORDINATOR', producer: 'coder-a', kind: 'rejected' },
    { seq: 40, by: 'reviewer-2', producer: 'coder-a', kind: 'accepted' },
    { seq: 40, by: 'reviewer-2', producer: 'coder-b', kind: 'accepted' },
    { seq: 42, by: 'reviewer-1', producer: 'coder-a', kind: 'accepted' },
    { seq: 50, by: 'coordinator', producer: 'coder-c', kind: 'accepted' },
    { seq: 53, by: 'coordinator', producer: 'scout-1', kind: 'rejected' },
    { seq: 56, by: 'coordinator', producer: 'reviewer-2', kind: 'rejected' },
  ]
  return {
    posts,
    roster,
    runs: [],
    swarm: { created_at: T },
    detail: { members: roster, verdicts, swarm: { created_at: T } },
  }
}

// Fixed expected Map entries captured from unchanged base 7a57276 for every frame k = 0..20.
const EXPECTED_BY_FRAME = [
  [0, []],
  [1, []],
  [
    2,
    [
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-1', 'reviewer-2'] }, waiting_on: ['reviewer-1', 'reviewer-2'] }],
    ],
  ],
  [
    3,
    [
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-1', 'reviewer-2'] }, waiting_on: ['reviewer-1', 'reviewer-2'] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: [] }, waiting_on: ['coordinator'] }],
    ],
  ],
  [
    4,
    [
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-1', 'reviewer-2'] }, waiting_on: ['reviewer-1', 'reviewer-2'] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-2'] }, waiting_on: ['reviewer-2'] }],
    ],
  ],
  [
    5,
    [
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: ['reviewer-2'], pending: ['reviewer-1'] }, waiting_on: ['reviewer-1'] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-2'] }, waiting_on: ['reviewer-2'] }],
    ],
  ],
  [
    6,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 25, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-2'] }, waiting_on: ['reviewer-2'] }],
    ],
  ],
  [
    7,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 25, by: ['reviewer-1', 'reviewer-2'], pending: ['qa-late'] }, waiting_on: [] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-2'] }, waiting_on: ['reviewer-2'] }],
    ],
  ],
  [
    8,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 30, by: ['coordinator', 'reviewer-1', 'reviewer-2'], pending: ['qa-late'] }, waiting_on: [] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-2'] }, waiting_on: ['reviewer-2'] }],
    ],
  ],
  [
    9,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 30, by: ['coordinator', 'reviewer-1', 'reviewer-2'], pending: ['qa-late'] }, waiting_on: [] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-2'] }, waiting_on: ['reviewer-2'] }],
    ],
  ],
  [
    10,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-1', 'reviewer-2', 'qa-late'] }, waiting_on: ['reviewer-1', 'reviewer-2', 'qa-late'] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-2'] }, waiting_on: ['reviewer-2'] }],
    ],
  ],
  [
    11,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: ['reviewer-2'], pending: ['reviewer-1', 'qa-late'] }, waiting_on: ['reviewer-1', 'qa-late'] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
    ],
  ],
  [
    12,
    [
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: ['reviewer-1', 'reviewer-2'], pending: ['qa-late'] }, waiting_on: ['qa-late'] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
    ],
  ],
  [
    13,
    [
      ['coder-a', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: ['reviewer-1', 'reviewer-2'], pending: ['qa-late'] }, waiting_on: ['qa-late'] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-c', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: [] }, waiting_on: ['coordinator'] }],
    ],
  ],
  [
    14,
    [
      ['coder-a', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 42, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-c', { state: 'awaiting_verdict', state_reason: null, verdict: { kind: 'none', seq: null, by: [], pending: [] }, waiting_on: ['coordinator'] }],
    ],
  ],
  [
    15,
    [
      ['coder-a', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 42, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-c', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 50, by: ['coordinator'], pending: [] }, waiting_on: [] }],
    ],
  ],
  [
    16,
    [
      ['coder-a', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 42, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['scout-1', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 53, by: ['coordinator'], pending: [] }, waiting_on: [] }],
      ['reviewer-2', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-c', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 50, by: ['coordinator'], pending: [] }, waiting_on: [] }],
    ],
  ],
  [
    17,
    [
      ['coder-a', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 42, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['scout-1', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 53, by: ['coordinator'], pending: [] }, waiting_on: [] }],
      ['reviewer-2', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 56, by: ['coordinator'], pending: ['reviewer-1'] }, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-c', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 50, by: ['coordinator'], pending: [] }, waiting_on: [] }],
    ],
  ],
  [
    18,
    [
      ['coder-a', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 42, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 56, by: ['coordinator'], pending: ['reviewer-1'] }, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-c', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 50, by: ['coordinator'], pending: [] }, waiting_on: [] }],
    ],
  ],
  [
    19,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 42, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 56, by: ['coordinator'], pending: ['reviewer-1'] }, waiting_on: [] }],
      ['coder-b', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 40, by: ['reviewer-2'], pending: [] }, waiting_on: [] }],
      ['coder-c', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 50, by: ['coordinator'], pending: [] }, waiting_on: [] }],
    ],
  ],
  [
    20,
    [
      ['reviewer-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['coder-a', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 42, by: ['reviewer-1', 'reviewer-2'], pending: [] }, waiting_on: [] }],
      ['scout-1', { state: 'done', state_reason: null, verdict: null, waiting_on: [] }],
      ['reviewer-2', { state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 56, by: ['coordinator'], pending: ['reviewer-1'] }, waiting_on: [] }],
      ['coder-c', { state: 'accepted', state_reason: null, verdict: { kind: 'accepted', seq: 50, by: ['coordinator'], pending: [] }, waiting_on: [] }],
    ],
  ],
]

test('replayVerdictProjections matches fixed baseline table on forward, backward, and random-access scrubs', () => {
  const frozen = buildVerdictFixture()
  const cp = replayCheckpoints(frozen)
  const expectedMap = new Map(EXPECTED_BY_FRAME)

  // Forward scrub (0 -> last)
  for (let k = 0; k <= frozen.posts.length; k += 1) {
    const frame = replayStateAt(frozen, k, cp)
    const proj = replayVerdictProjections(frozen, frame)
    assert.equal(proj instanceof Map, true, `forward k=${k} returns Map`)
    assert.deepEqual([...proj.entries()], expectedMap.get(k), `forward k=${k}`)
  }

  // Backward scrub (last -> 0) on the same frozen payload
  for (let k = frozen.posts.length; k >= 0; k -= 1) {
    const frame = replayStateAt(frozen, k, cp)
    const proj = replayVerdictProjections(frozen, frame)
    assert.deepEqual([...proj.entries()], expectedMap.get(k), `backward k=${k}`)
  }

  // Non-sequential jump scrub
  const jumps = [14, 2, 17, 6, 20, 0, 11, 8, 10, 5, 19, 1, 15, 7, 12, 3, 18, 4, 16, 9, 13]
  for (const k of jumps) {
    const frame = replayStateAt(frozen, k, cp)
    const proj = replayVerdictProjections(frozen, frame)
    assert.deepEqual([...proj.entries()], expectedMap.get(k), `jump k=${k}`)
  }
})

test('replayVerdictProjections ignores future and non-numeric verdicts, and handles missing verdicts or frame.members', () => {
  const base = buildVerdictFixture()
  const withNoise = {
    ...base,
    detail: {
      ...base.detail,
      verdicts: [
        ...base.detail.verdicts,
        { seq: null, by: 'coordinator', producer: 'coder-a', kind: 'rejected' },
        { seq: 999, by: 'coordinator', producer: 'coder-a', kind: 'rejected' },
      ],
    },
  }
  const lastFrame = replayStateAt(withNoise, withNoise.posts.length)
  assert.deepEqual([...replayVerdictProjections(withNoise, lastFrame).entries()], EXPECTED_BY_FRAME.at(-1)[1])

  // Missing verdicts array -> empty Map (legacy engine fallback)
  const noVerdicts = { ...base, detail: { members: base.roster, swarm: base.swarm } }
  const nullVerdicts = { ...base, detail: { members: base.roster, verdicts: null, swarm: base.swarm } }
  const noDetail = { posts: base.posts, roster: base.roster, runs: [], swarm: base.swarm }
  const frameAt15 = replayStateAt(base, 15)
  for (const [label, payload] of [
    ['missing verdicts', noVerdicts],
    ['null verdicts', nullVerdicts],
    ['missing detail', noDetail],
  ]) {
    const proj = replayVerdictProjections(payload, frameAt15)
    assert.equal(proj instanceof Map, true, `${label} returns Map`)
    assert.equal(proj.size, 0, `${label} returns empty Map`)
  }

  // Missing frame or frame.members -> empty Map
  for (const [label, badFrame] of [
    ['null frame', null],
    ['undefined frame', undefined],
    ['missing members', { k: 15 }],
  ]) {
    const proj = replayVerdictProjections(base, badFrame)
    assert.equal(proj instanceof Map, true, `${label} returns Map`)
    assert.equal(proj.size, 0, `${label} returns empty Map`)
  }
})
