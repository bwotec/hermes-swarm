// The Worker Transcript Viewer in the Members tab: `session.transcript` on the Lead session, order
// oldest, tail-polled with `next_cursor` while the worker runs.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, fakeGateway, member, memberRow, openMembers, run, textOf } from './harness.mjs'

afterEach(cleanup)

const members = [
  member('coordinator', { role: 'coordinator', status: 'queued', rule: 'awaiting_start' }),
  member('impl-1', { option_hint: 'code', subagent_id: 'sa-1', child_session_id: 'child-1' }),
  member('impl-2', { option_hint: 'code', subagent_id: 'sa-2', child_session_id: 'child-2' }),
  member('verifier', { role: 'verifier', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
]
const runs = [run('impl-1', { subagent_id: 'sa-1' }), run('impl-2', { subagent_id: 'sa-2' })]

const user = (text) => ({ role: 'user', text, timestamp: 1_800_000_010, row_kind: 'message' })
const assistant = (text) => ({ role: 'assistant', text, timestamp: 1_800_000_030, row_kind: 'message' })
const tool = (name, context) => ({ role: 'tool', name, context, timestamp: 1_800_000_020 })

/** The Members tab with `gateway` behind host.request. */
const viewer = (gateway = fakeGateway()) => openMembers({ gateway, swarm: { members, runs } })

/** Open Member `name`'s transcript from its row. */
async function openTranscript(pane, name) {
  await click(button(memberRow(pane, name), 'Transcript'))
}

const shownRoles = (pane) => [...pane.querySelectorAll('[data-transcript-row]')].map((row) => row.getAttribute('data-role'))
const panelText = (pane) => textOf(pane.querySelector('[data-transcript]'))
const transcriptRequests = (env) => env.fake.requests.filter((r) => r.method === 'session.transcript')

const TAIL_MS = 3000
/** Every live interval: the walking-ant ticker as 'ant', every other timer as its ms period. */
const timers = (env) => env.liveIntervals().map((t) => (t.ms === 250 && t.fn.name === 'step' ? 'ant' : String(t.ms))).sort()
const cursors = (env) => transcriptRequests(env).map((r) => r.params.cursor)

test('a running worker is tail-polled with next_cursor: new rows append, reset replaces', async () => {
  const gateway = fakeGateway().child('sa-1', { rows: [user('Run the tests')], running: true })
  const { env, pane } = await viewer(gateway)
  await openTranscript(pane, 'impl-1')
  assert.deepEqual(timers(env), ['1500', String(TAIL_MS), 'ant'], 'one tail timer while running')

  await env.tick()
  assert.deepEqual(cursors(env), [null, 'cursor:lead-session:sa-1:oldest:1'], 'the held cursor, not a restart')
  assert.deepEqual(shownRoles(pane), ['user'], 'an empty tail page changes nothing')

  gateway.append('sa-1', tool('terminal', 'npm test'), assistant('Tests pass.'))
  await env.tick()
  assert.deepEqual(shownRoles(pane), ['assistant', 'tool', 'user'], 'reset: false appends')
  assert.equal(cursors(env).at(-1), 'cursor:lead-session:sa-1:oldest:1')

  gateway.replace('sa-1', [user('Compacted history')])
  await env.tick()
  assert.deepEqual(shownRoles(pane), ['user'], 'reset: true replaces')
  assert.match(panelText(pane), /Compacted history/)
  assert.doesNotMatch(panelText(pane), /Tests pass/)
  assert.deepEqual(timers(env), ['1500', String(TAIL_MS), 'ant'])
})

test('when the worker completes the last rows land and the tail timer stops for good', async () => {
  const gateway = fakeGateway().child('sa-1', { rows: [user('Run the tests')], running: true })
  const { env, pane } = await viewer(gateway)
  await openTranscript(pane, 'impl-1')
  gateway.append('sa-1', assistant('All done.'))
  gateway.finish('sa-1')
  await env.tick()
  assert.deepEqual(shownRoles(pane), ['assistant', 'user'])
  assert.match(panelText(pane), /Finished\./)
  assert.doesNotMatch(panelText(pane), /Running/)
  assert.deepEqual(timers(env), ['1500', 'ant'], 'running: false and an empty page stop the tail')
  const asked = transcriptRequests(env).length
  await env.tick()
  await env.tick()
  assert.equal(transcriptRequests(env).length, asked, 'nothing more is asked')
})

test('a completed transcript longer than one page is read page by page, then nothing more', async () => {
  const rows = Array.from({ length: 250 }, (_, i) => (i % 2 ? assistant(`reply ${i}`) : user(`ask ${i}`)))
  const gateway = fakeGateway().child('sa-1', { rows, running: false })
  const { env, pane } = await viewer(gateway)
  await openTranscript(pane, 'impl-1')
  assert.deepEqual(cursors(env), [
    null,
    'cursor:lead-session:sa-1:oldest:100',
    'cursor:lead-session:sa-1:oldest:200',
    'cursor:lead-session:sa-1:oldest:250',
  ])
  assert.equal(pane.querySelectorAll('[data-transcript-row]').length, 250)
  assert.match(textOf(pane.querySelector('[data-transcript-row]:first-child')), /reply 249/)
  assert.deepEqual(timers(env), ['1500', 'ant'])
  assert.match(panelText(pane), /Finished\./)
})

test('available: false (unknown child or archived parent) is a notice, with no rows and no tail', async () => {
  const gateway = fakeGateway() // knows no child: sa-1 answers available: false
  const { env, pane } = await viewer(gateway)
  await openTranscript(pane, 'impl-1')
  assert.match(panelText(pane), /This transcript is not available/)
  assert.equal(pane.querySelectorAll('[data-transcript-row]').length, 0)
  assert.deepEqual(timers(env), ['1500', 'ant'])
})

for (const [reason, sentence] of [
  ['not_found', /does not have the Lead session in the active profile/],
  ['profile_mismatch', /belongs to another profile/],
  ['invalid_params', /refused the transcript request/],
  // Any other 4001 reason (the contract also lists permission_denied) is just as final.
  ['permission_denied', /refused the transcript request/],
]) {
  test(`JSON-RPC 4001 ${reason} is an explicit notice, stops the tail and drops the rows`, async () => {
    const gateway = fakeGateway().child('sa-1', { rows: [user('private ask')], running: true })
    const { env, pane } = await viewer(gateway)
    await openTranscript(pane, 'impl-1')
    assert.deepEqual(timers(env), ['1500', String(TAIL_MS), 'ant'])
    gateway.refuse(reason)
    await env.tick()
    const alert = pane.querySelector('[data-transcript] [role="alert"]')
    assert.ok(alert !== null, 'an alert')
    assert.match(textOf(alert), sentence)
    assert.doesNotMatch(panelText(pane), /private ask/)
    assert.deepEqual(timers(env), ['1500', 'ant'])
    await click(button(pane, 'All Members'))
    assert.ok(memberRow(pane, 'impl-1') !== null, 'the pane still works')
  })
}

test('a gateway that cannot be reached is retried by the tail', async () => {
  const gateway = fakeGateway().child('sa-1', { rows: [user('Run the tests')], running: true })
  const { env, pane } = await viewer(gateway)
  env.fake.gateway = null // host.request rejects: 'Hermes gateway unavailable'
  await openTranscript(pane, 'impl-1')
  assert.match(panelText(pane), /Could not reach the gateway\. Retrying\./)
  assert.deepEqual(timers(env), ['1500', String(TAIL_MS), 'ant'], 'the tail keeps trying')
  env.fake.gateway = (method, params) => gateway.handle(method, params)
  await env.tick()
  assert.deepEqual(shownRoles(pane), ['user'])
  assert.doesNotMatch(panelText(pane), /Could not reach/)
})

/** Switch the host's active profile and come back to the Members tab of `Ship` (the pane resets on a switch). */
async function switchProfile(env, pane, profile) {
  await act(async () => env.fake.profile.set(profile))
  await env.tick()
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Members'))
}

test('every transcript request names the active profile, first page and tail, and never an old one', async () => {
  const gateway = fakeGateway().child('sa-1', { rows: [user('Run the tests')], running: true })
  const { env, pane } = await viewer(gateway)
  await switchProfile(env, pane, 'work')
  await openTranscript(pane, 'impl-1')
  await env.tick()
  const profiles = () => transcriptRequests(env).map((r) => r.params.profile)
  assert.deepEqual(profiles(), ['work', 'work'], 'first page and tail page')
  const before = transcriptRequests(env).length
  await switchProfile(env, pane, 'other')
  await openTranscript(pane, 'impl-1')
  await env.tick()
  const after = profiles().slice(before)
  assert.ok(after.length >= 2, `asked again after the switch (${after.length})`)
  assert.deepEqual([...new Set(after)], ['other'], 'no request after the switch carries the old profile')
})

test('pt-BR: a system row (compaction) has its own label', async () => {
  const gateway = fakeGateway().child('sa-1', {
    rows: [{ role: 'system', text: 'Contexto compactado', timestamp: 1_800_000_010, row_kind: 'compaction' }],
    running: false,
  })
  const { pane } = await openMembers({ gateway, language: 'pt-BR', swarm: { members, runs } })
  await click(button(memberRow(pane, 'impl-1'), 'Transcrição'))
  const header = textOf(pane.querySelector('[data-transcript-row] > div'))
  assert.match(header, /^Sistema/)
  assert.doesNotMatch(header, /system/)
})

test('a worker that has not started a Run shows a calm notice and asks the gateway nothing', async () => {
  const { env, pane } = await viewer()
  await openTranscript(pane, 'verifier')
  assert.match(panelText(pane), /has not started a Run yet/)
  assert.equal(pane.querySelectorAll('[data-transcript] [role="alert"]').length, 0, 'not an error')
  assert.equal(env.fake.requests.length, 0)
  assert.deepEqual(timers(env), ['1500'], 'no transcript timer')
})

test('an active worker: the first page is read on the Lead session, oldest first, and rendered as text', async () => {
  const gateway = fakeGateway().child('sa-1', {
    rows: [user('Run the tests <b>now</b>'), tool('terminal', 'npm test'), assistant('Started.')],
    running: true,
  })
  const { env, pane } = await viewer(gateway)
  await openTranscript(pane, 'impl-1')
  assert.deepEqual(env.fake.requests[0], {
    method: 'session.transcript',
    params: { session_id: 'lead-session', subagent_id: 'sa-1', cursor: null, limit: 100, order: 'oldest', profile: 'default' },
  })
  assert.deepEqual(shownRoles(pane), ['assistant', 'tool', 'user'])
  const text = panelText(pane)
  for (const part of ['@impl-1', 'Run the tests <b>now</b>', 'terminal', 'npm test', 'Started.', 'Running']) {
    assert.ok(text.includes(part), `${part} in: ${text}`)
  }
  assert.equal(pane.querySelectorAll('[data-transcript] b').length, 0, 'model text is never HTML')
  assert.equal(transcriptRequests(env).length, 1)
})
