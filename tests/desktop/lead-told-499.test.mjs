import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const stall = {
  stalled: true,
  reason: 'unanswered_question',
  next_actor: 'impl-1',
  needs_you: false,
  lead_turn_at: 1_800_000_401,
  last_activity_at: 1_800_000_001,
  idle_seconds: 900,
  threshold_seconds: 600,
}

for (const [language, copy] of [['en', 'Lead told at'], ['pt-BR', 'Lead avisado às']]) {
  test(`Overview trusts the Lead told flag over the old time calculation (${language})`, async () => {
    const env = await setup({
      language,
      swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], stall }],
    })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    assert.equal(absent(pane, '[data-lead-told]'), false, 'legacy payload uses the time window')
    env.backend.setStall('sw1', { ...stall, lead_told: false })
    await env.tick()
    assert.equal(absent(pane, '[data-lead-told]'), true, 'cause changed within the window')
    env.backend.setStall('sw1', { ...stall, next_actor: 'coordinator', lead_told: true, idle_seconds: 1500 })
    await env.tick()
    assert.equal(textOf(pane.querySelector('[data-lead-told]')).startsWith(copy), true)
  })
}
