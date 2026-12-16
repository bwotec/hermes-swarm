import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const members = [
  member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_state == running' }),
  member('impl-1', { status: 'working', rule: 'run_state == running', unread_mentions: 2 }),
  member('verifier', {
    role: 'verifier',
    run_state: 'stopped',
    status: 'needs_attention',
    rule: 'ended_with_unread',
  }),
  member('scout', { role: 'scout', run_state: 'stopped', status: 'done', rule: 'latest post contains [done]' }),
]

async function overview(extra = {}) {
  const env = await setup({
    swarms: [
      {
        id: 'sw1',
        title: 'Ship the parser',
        goal: 'Parse every config file',
        plan: { tasks: { 'impl-1': 'schema + WAL', verifier: { label: 'concurrency tests' } }, threads: ['storage', { title: 'redaction' }] },
        members,
        ...extra,
      },
    ],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship the parser/))
  await env.tick()
  return { env, pane }
}

test('Overview shows the goal and the Plan threads', async () => {
  const { pane } = await overview()
  const text = textOf(pane)
  assert.match(text, /Parse every config file/)
  assert.match(text, /storage/)
  assert.match(text, /redaction/)
})

test('Overview shows the Plan goal once the Lead revises it, not the creation-time goal', async () => {
  const { env, pane } = await overview()
  env.backend.setPlan('sw1', { goal: 'Parse only the YAML files', threads: ['storage'] })
  await env.tick()
  const goal = textOf(pane.querySelector('[data-overview-goal]'))
  assert.match(goal, /Parse only the YAML files/)
  assert.doesNotMatch(goal, /Parse every config file/)
})

test('Overview shows each task in Running or Progress with its rule as the tooltip and unread Mentions on the Team tile', async () => {
  const { pane } = await overview()
  const running = pane.querySelector('[data-overview-section="running"]')
  assert.equal(running !== null, true, 'Running section')
  assert.match(textOf(running), /schema \+ WAL/)
  assert.match(textOf(running), /@impl-1/)
  const implTile = pane.querySelector('[data-team-tile="impl-1"]')
  assert.equal(implTile !== null, true, 'impl-1 team tile')
  assert.match(textOf(implTile), /2 unread mentions/)

  const progress = pane.querySelector('[data-overview-section="progress"]')
  await click(progress.querySelector('button[aria-expanded]'))
  const progressText = textOf(progress)
  assert.match(progressText, /concurrency tests/)
  assert.match(progressText, /@verifier/)
  assert.match(progressText, /Needs attention/)
  const tips = [...progress.querySelectorAll('[data-tip]')].map((el) => el.getAttribute('data-tip'))
  assert.equal(tips.includes('Rule: The last Run ended with unread mentions · Run: stopped'), true)
  assert.match(progressText, /@scout/)
})

test('Overview tallies Running, Progress done count, and attention counters', async () => {
  const { pane } = await overview()
  assert.match(textOf(pane.querySelector('[data-overview-section="running"]')), /\bRunning\s+1\b/)
  assert.match(textOf(pane.querySelector('[data-overview-section="progress"]')), /1 of 3 tasks done/)
  assert.match(textOf(pane.querySelector('[data-overview-counters]')), /1 needs attention/)
})

test('the Stall banner shows while the Swarm is stalled and clears by itself', async () => {
  const { env, pane } = await overview()
  assert.ok(absent(pane, '[data-stall-banner]'))

  env.backend.setStall('sw1', { stalled: true, reason: 'no Board activity', idle_seconds: 900, threshold_seconds: 600 })
  await env.tick()
  const banner = pane.querySelector('[data-stall-banner]')
  assert.ok(banner, 'banner after the Swarm stalls')
  assert.match(textOf(banner), /Stalled/)
  assert.doesNotMatch(textOf(banner), /no Board activity/)
  assert.match(textOf(banner), /The cause is unknown\./)
  assert.match(textOf(banner), /15 min/)

  env.backend.setStall('sw1', { stalled: false, reason: null, idle_seconds: 0 })
  await env.tick()
  assert.ok(absent(pane, '[data-stall-banner]'))
})

test('Copy to composer puts a status summary in the composer without sending or writing', async () => {
  const { env, pane } = await overview({ stall: { stalled: true, reason: 'no Board activity', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 } })
  env.clearCalls()
  await click(button(pane, 'Copy to composer'))
  assert.equal(env.fake.composerInserts.length, 1)
  const text = env.fake.composerInserts[0].text
  assert.match(text, /Ship the parser/)
  assert.match(text, /@verifier/)
  assert.match(text, /ended_with_unread/)
  assert.match(text, /no Board activity/)
  assert.equal(env.fake.submits.length, 0)
  assert.ok(env.calls.every((c) => !c.opts || !c.opts.method))
  assert.match(textOf(pane), /Nothing was sent/)
})

test("Copy to composer addresses the Lead's own composer, not whichever chat is active", async () => {
  const { env, pane } = await overview({ lead_session_id: 'lead-7' })
  await click(button(pane, 'Copy to composer'))
  assert.equal(env.fake.composerInserts[0].sessionId, 'lead-7')
})

test("when the Lead's chat is not open the summary goes to the clipboard instead", async () => {
  const { env, pane } = await overview({ lead_session_id: 'lead-7' })
  env.fake.composerAccepts = false // the host's insertText fails closed for a session with no composer
  await click(button(pane, 'Copy to composer'))
  assert.equal(env.fake.clipboard.length, 1)
  assert.match(env.fake.clipboard[0], /Ship the parser/)
  assert.match(textOf(pane), /Copied to the clipboard/)
})

test('the empty-state starter prompt still goes to the active composer', async () => {
  const env = await setup()
  const pane = await openPane(env)
  await click(button(pane, 'Draft a Swarm in chat'))
  assert.equal(env.fake.composerInserts[0].sessionId, null)
})
