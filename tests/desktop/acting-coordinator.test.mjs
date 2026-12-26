// The alert names who acts on a Member: its manager while it is free to, otherwise the Lead.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, REPO, button, cleanup, click, member, mount, openPane, setup, textOf } from './harness.mjs'

const { replayStateAt, replayVerdictProjections } = await import(new URL(`file://${PLUGIN_PATH}`).href)

afterEach(cleanup)

async function lines(members, language, more = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, ...more }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return [...pane.querySelectorAll('[data-attention-line]')].map((el) => textOf(el).replace(/ · #\d+$/, ''))
}
const attn = (name, reason, extra = {}) =>
  member(name, { status: 'needs_attention', run_state: 'stopped', reason, state: 'must_act', state_reason: reason, next_actor: extra.acting ?? 'coordinator', ...extra })
const REASONS = ['stopped_with_handoff', 'ended_with_unread', 'run_unconfirmed', 'not_dispatched', 'unknown']

for (const language of ['en', 'pt-BR']) {
  test(`${language}: every line for the Lead names the manager instead when it acts`, async () => {
    const forLead = await lines(REASONS.map((reason, i) => attn(`m-${i}`, reason)), language)
    await cleanup()
    const forManager = await lines(REASONS.map((reason, i) => attn(`m-${i}`, reason, { acting: 'head' })), language)
    assert.equal(forLead.length, REASONS.length)
    assert.equal(forLead.every((line) => line.startsWith('Lead: ')), true, forLead.join('|'))
    assert.deepEqual(forManager, forLead.map((line) => line.replace('Lead: ', '@head: ')))
  })

  test(`${language}: failed Members have one line for each who acts`, async () => {
    const failed = (name, extra = {}) => member(name, { run_state: 'stopped', subagent_id: `sa-${name}`, failure_kind: 'auth', next_actor: 'peer', ...extra })
    const found = await lines([failed('a'), failed('b', { acting: 'head' }), failed('c')], language)
    assert.equal(found.length, 2)
    assert.equal(found[0].startsWith('Lead: '), true, found[0])
    assert.equal(found[0].includes('@a') && found[0].includes('@c') && !found[0].includes('@b'), true, found[0])
    assert.equal(found[1].startsWith('@head: ') && found[1].includes('@b'), true, found[1])
  })
}

test('an unread REJECT keeps its own words when the manager continues the Member', async () => {
  const found = await lines([attn('coder', 'ended_with_unread', { rule: 'unread_reject', acting: 'head' })], 'en')
  assert.deepEqual(found, ['@head: continue @coder, it has an unread REJECT'])
})

test('a question for the manager is a wait on it', async () => {
  const found = await lines([attn('coder', 'unanswered_question', { acting: 'head', waiting_on: ['head'] })], 'en')
  assert.deepEqual(found, ['@coder waits on @head'])
})

test('a question for the Lead is for the Lead, also while the manager acts', async () => {
  const asked = [attn('coder', 'unanswered_question', { acting: 'head', next_actor: 'coordinator', waiting_on: ['coordinator'] })]
  assert.deepEqual(await lines(asked, 'en'), ["Lead: answer @coder's question"])
  await cleanup()
  assert.deepEqual(await lines(asked, 'pt-BR'), ['Lead: responder à pergunta de @coder'])
})

/** What the real engine answers at each step of a story in tests/hermes. */
function play(module, story, printed = 's.play()') {
  const code = `import json, sys; sys.path.insert(0, ${JSON.stringify(REPO)}); from tests.hermes.${module} import ${story}; s = ${story}(); s.setUp(); print(json.dumps(${printed})); s.tearDown(); s.doCleanups()`
  const done = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', code], { encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return JSON.parse(done.stdout)
}

test('the ring, the chip and the list speak for the Lead only when a step is his', async () => {
  // The list that the real engine answers at each step of `ListStory`.
  const played = play('test_acting_coordinator', 'ListStory')
  const env = await setup({ language: 'en', swarms: [{ id: 'sw1', title: 'Ship', members: [member('coder')] }] })
  const { summary } = env.backend
  let counts = {}
  env.backend.summary = (swarm) => ({ ...summary(swarm), ...counts })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-list-filter="action"]'))
  const chip = await mount(env.contribution('statusBar.right').render())
  const seen = {}
  for (const [step, { swarms: [row] }] of Object.entries(played)) {
    const { needs_attention, failed_members, stalled, needs_you } = row
    counts = { needs_attention, failed_members, stalled, needs_you }
    env.backend.swarm('sw1').rev += 1
    await env.tick()
    const listed = [...pane.querySelectorAll('[data-list-group], [data-row-reason]')].map(textOf).join(': ')
    await click(pane.querySelector('[data-list-filter="all"]'))
    await click(pane.querySelector('[data-swarm-row="sw1"]'))
    await env.tick()
    const ring = pane.querySelector('[role="tablist"] [data-action-mark]')?.getAttribute('data-action-mark') ?? 'none'
    seen[step] = [listed, ring, chip.querySelector('[data-needs-attention]') !== null]
    await click(button(pane, /^Swarms/))
    await click(pane.querySelector('[data-list-filter="action"]'))
  }
  const quiet = ['', 'none', false]
  assert.deepEqual(seen, {
    'the manager continues its Member': quiet,
    'the manager has a failed one too': quiet,
    'a direct one failed': ['For the Lead 1: 1 Member failed', 'lead', true],
    'a direct one was called': ['For the Lead 1: 1 Member needs a next step', 'lead', true],
    'only the manager again': quiet,
    'the manager is over': ['For the Lead 1: 1 Member failed', 'lead', true],
  })
})

test('Replay judges a delivery in a lane like the live row', () => {
  const { found, posts } = play('test_lane_verdicts', 'VerdictStory', "{'found': s.play(), 'posts': s.answer(f'/swarms/{s.sid}/messages')['messages']}")
  const { detail } = found['the Lead accepts']
  const frozen = { posts, roster: detail.members, runs: detail.runs, swarm: detail.swarm, detail }
  const seen = Object.entries(found).map(([step, { row, detail: then }]) => {
    const { state, verdict, waiting_on: waits } = replayVerdictProjections(frozen, replayStateAt(frozen, then.swarm.head_seq)).get('coder')
    assert.deepEqual([state, verdict.kind, verdict.seq, waits], [row.state, row.verdict.kind, row.verdict.seq, row.waiting_on], step)
    return [step, state]
  })
  assert.deepEqual(seen, [
    ['delivered', 'awaiting_verdict'],
    ['rejected', 'must_act'],
    ['the manager accepts', 'must_act'],
    ['the manager is over', 'must_act'],
    ['a later Run of the manager accepts', 'must_act'],
    ['the Lead accepts', 'accepted'],
  ])
})
