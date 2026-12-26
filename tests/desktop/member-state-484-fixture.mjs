// Fixtures for the Members tab state vocabulary: one roster whose Overview rows carry the projected
// `state` (every state, every Must act cause) and one legacy roster whose rows carry none.
import { member, run } from './harness.mjs'

const T = 1_800_000_000

const verdict = (kind, seq, by, pending) => ({ kind, seq, by, pending })

/** One row per projected state, as the engine serializes `overview.members[]`. */
export const stateMembers = [
  member('coordinator', { role: 'coordinator', state: 'lead', last_post_seq: 1 }),
  member('coder-1', { state: 'working', rule: 'run_active' }),
  member('coder-2', {
    run_state: 'stopped',
    status: 'needs_attention',
    rule: 'unanswered_question',
    reason: 'unanswered_question',
    state: 'waiting',
    waiting_on: ['reviewer-1'],
    last_post_seq: 2,
  }),
  member('coder-3', {
    run_state: 'stopped',
    status: 'done',
    rule: 'latest_post_done',
    state: 'awaiting_verdict',
    verdict: verdict('none', null, [], ['reviewer-1']),
    waiting_on: ['reviewer-1'],
    last_post_seq: 3,
  }),
  member('coder-4', {
    run_state: 'stopped',
    status: 'done',
    rule: 'latest_post_done',
    state: 'awaiting_verdict',
    verdict: verdict('none', null, [], []),
    waiting_on: ['coordinator'],
    last_post_seq: 4,
  }),
  member('coder-5', {
    status: 'done',
    rule: 'latest_post_done',
    state: 'awaiting_verdict',
    verdict: verdict('none', null, [], ['reviewer-1']),
    waiting_on: ['reviewer-1'],
    last_post_seq: 5,
  }),
  member('coder-6', {
    run_state: 'stopped',
    status: 'done',
    rule: 'latest_post_done',
    state: 'accepted',
    verdict: verdict('accepted', 12, ['reviewer-1'], []),
    last_post_seq: 6,
  }),
  member('reviewer-1', {
    role: 'verifier',
    run_state: 'stopped',
    status: 'done',
    rule: 'latest_post_done',
    state: 'done',
    last_post_seq: 12,
  }),
  member('coder-7', {
    run_state: 'stopped',
    status: 'done',
    rule: 'latest_post_done',
    state: 'must_act',
    state_reason: 'rejected',
    verdict: verdict('rejected', 14, ['reviewer-1'], []),
    last_post_seq: 7,
  }),
  member('coder-8', {
    run_state: 'stopped',
    status: 'idle',
    rule: 'run_ended',
    state: 'must_act',
    state_reason: 'stopped_without_done',
    last_post_seq: 8,
  }),
  member('coder-9', {
    status: 'needs_attention',
    rule: 'run_unconfirmed',
    reason: 'run_unconfirmed',
    state: 'must_act',
  }),
  member('coder-10', {
    run_state: 'stopped',
    status: 'needs_attention',
    rule: 'stopped_with_unread_mentions',
    reason: 'stopped_with_handoff',
    unread_mentions: 1,
    state: 'must_act',
  }),
  member('coder-11', {
    run_state: 'planned',
    status: 'needs_attention',
    rule: 'not_dispatched',
    reason: 'not_dispatched',
    state: 'must_act',
  }),
  member('coder-12', { run_state: 'planned', status: 'queued', rule: 'awaiting_start', state: 'queued' }),
  member('coder-13', {
    run_state: 'killed',
    killed_at: T + 50,
    status: 'done',
    rule: 'member_killed',
    state: 'retired',
  }),
]

/** The Runs behind `stateMembers`: an open Run for each running Member, one ended Run for the stopped ones. */
export const stateRuns = [
  run('coder-1'),
  run('coder-5'),
  run('coder-9', { started_at: T - 3600 }),
  ...['coder-2', 'coder-3', 'coder-4', 'coder-6', 'reviewer-1', 'coder-7', 'coder-8', 'coder-10'].map((name) =>
    run(name, { ended_at: T + 100, end_status: 'completed' }),
  ),
]

/** Posts 1..14 so every `#seq` in the rows resolves. */
export const statePosts = Array.from({ length: 14 }, (_, i) => ({
  author: i === 0 ? 'coordinator' : i === 11 || i === 13 ? 'reviewer-1' : `coder-${i + 1}`,
  text: i === 11 ? '[done] ACCEPT @coder-6' : i === 13 ? '[done] REJECT @coder-7 tests' : `post ${i + 1}`,
}))

/** The same Members with no projected `state` (an engine from before the state vocabulary). */
export const legacyMembers = [
  member('coordinator', { role: 'coordinator', last_post_seq: 1 }),
  member('coder-1', { rule: 'run_active' }),
  member('coder-2', {
    run_state: 'stopped',
    status: 'needs_attention',
    rule: 'unanswered_question',
    reason: 'unanswered_question',
    waiting_on: ['reviewer-1'],
    last_post_seq: 2,
  }),
  member('coder-3', { run_state: 'stopped', status: 'review', rule: 'checkpoint_awaiting_review', last_post_seq: 3 }),
  member('coder-4', { run_state: 'stopped', status: 'done', rule: 'latest_post_done', last_post_seq: 4 }),
  member('coder-5', { status: 'done', rule: 'latest_post_done', last_post_seq: 5 }),
  member('reviewer-1', { role: 'verifier', run_state: 'stopped', status: 'done', rule: 'latest_post_done', last_post_seq: 12 }),
  member('coder-7', {
    run_state: 'stopped',
    status: 'needs_attention',
    rule: 'ended_with_unread',
    reason: 'ended_with_unread',
    last_post_seq: 7,
  }),
  member('coder-8', { run_state: 'stopped', status: 'idle', rule: 'run_ended', last_post_seq: 8 }),
  member('coder-9', { status: 'needs_attention', rule: 'run_unconfirmed', reason: 'run_unconfirmed' }),
  member('coder-11', { run_state: 'planned', status: 'needs_attention', rule: 'not_dispatched', reason: 'not_dispatched' }),
  member('coder-12', { run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  member('coder-13', { run_state: 'killed', killed_at: T + 50, status: 'done', rule: 'member_killed' }),
]

export const legacyRuns = [
  run('coder-1'),
  run('coder-5'),
  run('coder-9', { started_at: T - 3600 }),
  ...['coder-2', 'coder-3', 'coder-4', 'reviewer-1', 'coder-7', 'coder-8'].map((name) =>
    run(name, { ended_at: T + 100, end_status: 'completed', ...(name === 'coder-7' ? { ended_with_unread: true } : {}) }),
  ),
]
