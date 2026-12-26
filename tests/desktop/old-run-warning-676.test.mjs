// A Member with an open Run shows no warning about an earlier Run, in Members and in the head of the Transcript.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, click, fakeGateway, member, memberRow, openMembers, run, textOf } from './harness.mjs'

afterEach(cleanup)

const T = 1_800_000_000
const ENDED = { subagent_id: 'sa-1', started_at: T, ended_at: T + 100, end_status: 'unknown', ended_with_unread: true }
const OPEN = { subagent_id: 'sa-1', started_at: T + 200 }
const LINE = { en: 'Had unread Mentions when its last Run ended', 'pt-BR': 'Tinha Menções não lidas ao fim do último Run' }

/** What one Member's row and then its Transcript head show: the line and the tile's dot, null when absent. */
async function shown({ language = 'en', runs, ...over }) {
  const gateway = fakeGateway().child('sa-1', { rows: [{ role: 'assistant', text: 'At work', timestamp: T }] })
  const members = [member('impl-1', { subagent_id: 'sa-1', rule: 'run_active', state: 'working', ...over })]
  const { pane } = await openMembers({ language, gateway, swarm: { members, runs: runs.map((r) => run('impl-1', r)) } })
  const facts = (root) => ({
    line: root.querySelector('[data-ended-unread]') ? textOf(root.querySelector('[data-ended-unread]')) : null,
    dot: [...root.querySelector('[data-ant]').parentElement.children].find((el) => el.style.borderRadius === '50%')?.style.background ?? null,
  })
  const row = facts(memberRow(pane, 'impl-1'))
  await click(memberRow(pane, 'impl-1').querySelector('[data-member-control="transcript"]'))
  return [row, facts(pane.querySelector('[data-transcript="impl-1"]'))]
}
const both = (facts) => [facts, facts]
const WORKING = 'var(--ui-accent)'
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'

for (const language of ['en', 'pt-BR']) {
  test(`${language}: a Member that works again has neither the line nor the yellow dot of its earlier Run`, async () => {
    assert.deepEqual(await shown({ language, runs: [ENDED, OPEN] }), both({ line: null, dot: WORKING }))
  })

  test(`${language}: a stopped Member whose last Run left Mentions unread keeps the line and the dot`, async () => {
    const stopped = { run_state: 'stopped', status: 'needs_attention', state: null, rule: 'ended_with_unread' }
    assert.deepEqual(await shown({ language, runs: [ENDED], ...stopped }), both({ line: LINE[language], dot: ATTENTION }))
  })
}

test('a stopped Member that waits for a review keeps the line of its last Run', async () => {
  const waits = { run_state: 'stopped', status: 'review', state: 'waiting', rule: 'checkpoint_awaiting_review' }
  const [row, head] = await shown({ runs: [ENDED], ...waits })
  assert.deepEqual([row.line, head.line], [LINE.en, LINE.en])
})

test('a silent open Run keeps its own warning, without the line of the earlier Run', async () => {
  const silent = { status: 'needs_attention', state: null, rule: 'run_unconfirmed' }
  assert.deepEqual(await shown({ runs: [ENDED, OPEN], ...silent }), both({ line: null, dot: ATTENTION }))
})

test('a Member that waits for another keeps the dot of the wait', async () => {
  const waits = { status: 'working', state: 'working', waiting_on: ['verifier'] }
  assert.deepEqual(await shown({ runs: [ENDED, OPEN], ...waits }), both({ line: null, dot: ATTENTION }))
})

test('only the last Run counts: an unread end before a clean one is over', async () => {
  const stopped = { run_state: 'stopped', status: 'idle', state: 'must_act', rule: 'run_ended' }
  const clean = { ...OPEN, ended_at: T + 300, end_status: 'completed' }
  const [row] = await shown({ runs: [ENDED, clean], ...stopped })
  assert.equal(row.line, null)
})
