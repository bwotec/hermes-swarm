import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, member, memberRow, openMembers, run, textOf } from './harness.mjs'

afterEach(cleanup)

test('an unread rejection after Run end shows the projected attention, and no unread Mentions of that Run', async () => {
  const members = [member('impl-1', { run_state: 'stopped', status: 'needs_attention', rule: 'ended_with_unread', state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 2, by: ['reviewer-1'], pending: [] } })]
  const runs = [run('impl-1', { ended_at: 1_800_000_100, ended_with_unread: false })]
  const { pane } = await openMembers({ swarm: { members, runs } })
  const row = memberRow(pane, 'impl-1')
  assert.equal(textOf(row.querySelector('[data-status="needs_attention"]')), 'Must act · REJECT #2')
  assert.equal(absent(row, '[data-ended-unread]'), true)
})
