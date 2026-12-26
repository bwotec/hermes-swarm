// One story of two deliveries, as an older engine sends it and as the engine of today does. Today each
// verdict has `delivery`, the number of the `[done]` that it counts for. Without that field the pane reads the verdicts
// as it always did. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, button, cleanup, click, member, memberRow, openMembers, run, textOf, type } from './harness.mjs'
import { mockGraphWidth, req } from './colony-port.mjs'

const { replayStateAt, replayVerdictProjections } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000 // the harness stores post n at T + n
const post = (seq, author, text, extra = {}) => ({ seq, author, kind: 'post', text, mentions: [], mention_all: false, refs: [], created_at: T + seq, ...extra })
const verdict = (seq, by, kind, delivery) => ({ seq, by, producer: 'coder-1', kind, delivery })
const POSTS = [
  post(1, 'coordinator', 'Build the list. @rev-1 checks it.', { kind: 'brief', mentions: ['coder-1', 'rev-1'] }),
  post(2, 'coder-1', '[done] the list is ready.'),
  post(3, 'coder-1', '[done] the list is sorted.'),
  post(4, 'rev-1', '[done] looked at #2\nACCEPT @coder-1'),
  post(5, 'rev-1', '[done] looked at #2 again\nREJECT @coder-1 ac-1'),
  post(6, 'rev-1', '[done] looked at #3\nREJECT @coder-1 ac-1'),
  post(7, 'coordinator', 'It can wait.\nACCEPT @coder-1'),
  post(8, 'rev-1', '[done] looked at #3 again\nREJECT @coder-1 ac-2'),
  post(9, 'rev-1', '[done] one more look at #3\nACCEPT @coder-1'),
]
const VERDICTS = [
  verdict(4, 'rev-1', 'accepted', 2),
  verdict(5, 'rev-1', 'rejected', 2),
  verdict(6, 'rev-1', 'rejected', 3),
  verdict(7, 'coordinator', 'accepted', 3),
  verdict(8, 'rev-1', 'rejected', 3),
  verdict(9, 'rev-1', 'accepted', 3),
]
const WAITS = ['awaiting_verdict', 'none', null, [], ['rev-1']]
const REV = ['rev-1']
const BOTH = ['coordinator', 'rev-1']
const accepted = (seq, by) => ['accepted', 'accepted', seq, by, []]
const rejected = (seq, by) => ['must_act', 'rejected', seq, by, []]

/** What each engine sends, and what the producer's delivery is after post 3, 4, 5 and so on. */
const ENGINES = {
  'an older engine, without `delivery`': {
    verdicts: VERDICTS.map(({ delivery: _delivery, ...event }) => event),
    // Each verdict after the last `[done]` counts, and no ACCEPT lifts a REJECT.
    after: [WAITS, accepted(4, REV), rejected(5, REV), rejected(6, REV), rejected(6, BOTH), rejected(8, BOTH), rejected(8, BOTH)],
  },
  'the engine of today, with `delivery`': {
    verdicts: VERDICTS,
    // #4 and #5 judged the delivery before. The ACCEPT of the Lead lifts #6, that of the verifier does not lift #8.
    after: [WAITS, WAITS, WAITS, rejected(6, REV), accepted(7, BOTH), rejected(8, BOTH), rejected(8, BOTH)],
  },
}

for (const [engine, { verdicts, after }] of Object.entries(ENGINES)) {
  test(`${engine}: Replay folds each verdict`, () => {
    const roster = ['coordinator', 'coder-1', 'rev-1'].map((name, i) => ({ name, role: ['coordinator', 'worker', 'verifier'][i], created_at: T, killed_at: null, run_state: 'stopped' }))
    const swarm = { id: 'sw1', created_at: T }
    const frozen = { posts: POSTS, roster, runs: [], swarm, detail: { id: 'sw1', members: roster, verdicts, swarm } }
    const seen = after.map((_, i) => {
      const { state, verdict: found } = replayVerdictProjections(frozen, replayStateAt(frozen, i + 3)).get('coder-1')
      return [state, found.kind, found.seq, found.by, found.pending]
    })
    assert.deepEqual(seen, after)
  })
}

test('a skipped verdict accepts nothing when its verifier is retired and nobody else has to judge', () => {
  const roster = [
    { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
    { name: 'coder-1', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    { name: 'rev-1', role: 'verifier', created_at: T, killed_at: T + 4, run_state: 'killed' },
  ]
  const swarm = { id: 'sw1', created_at: T }
  const seen = Object.values(ENGINES).map(({ verdicts }) => {
    const frozen = { posts: POSTS.slice(0, 4), roster, runs: [], swarm, detail: { id: 'sw1', members: roster, verdicts: verdicts.slice(0, 1), swarm } }
    const { state, verdict: found, waiting_on: waits } = replayVerdictProjections(frozen, replayStateAt(frozen, 4)).get('coder-1')
    return [state, found.kind, found.seq, waits]
  })
  assert.deepEqual(seen, [['accepted', 'accepted', 4, []], ['awaiting_verdict', 'none', null, ['coordinator']]])
})

const WORDS = {
  awaiting_verdict: () => 'Delivered · awaiting verdict from @rev-1',
  accepted: (seq) => `Accepted · #${seq}`,
  must_act: (seq) => `Must act · REJECT #${seq}`,
}
// After the ACCEPT of an older delivery, and after the ACCEPT of the Lead.
for (const last of [4, 7]) {
  for (const [engine, { verdicts, after }] of Object.entries(ENGINES)) {
    test(`${engine}: the live row and Replay say the same after #${last}`, async () => {
      const [state, kind, seq, by, pending] = after[last - 3]
      const row = { state, state_reason: state === 'must_act' ? kind : null, waiting_on: pending, verdict: { kind, seq, by, pending } }
      const ended = (name, from, to) => run(name, { started_at: T + from, ended_at: T + to, end_status: 'completed' })
      const stage = mockGraphWidth(876, cleanups)
      const { pane } = await openMembers({
        now: T + 200,
        swarm: {
          posts: POSTS.slice(0, last),
          verdicts: verdicts.filter((event) => event.seq <= last),
          runs: [ended('coder-1', 0, 3), ended('rev-1', 2, last)],
          members: [
            member('coordinator', { role: 'coordinator', state: 'lead', created_at: T }),
            member('coder-1', { ...row, run_state: 'stopped', status: 'done', created_at: T, last_post_seq: 3 }),
            member('rev-1', { role: 'verifier', state: 'done', run_state: 'stopped', status: 'done', created_at: T, last_post_seq: Math.min(last, 6) }),
          ],
        },
      })
      const words = WORDS[state](seq)
      assert.equal(textOf(memberRow(pane, 'coder-1').querySelector('[data-member-control="status"]')), words, 'Members')
      await click(button(pane, 'Graph'))
      await stage.resize(876)
      const ant = () => req(pane, '[data-colony-ant="coder-1"]').getAttribute('title').split(' · @coder-1 · ')[1]
      assert.equal(ant(), words, 'live Colony')
      await click(req(pane, '[data-replay-control="start"]'))
      await type(req(pane, '[data-replay-slider]'), String(last))
      assert.equal(ant(), words, 'Replay')
    })
  }
}
