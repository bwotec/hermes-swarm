// The Lead card of the Overview says the role, and a state only when there is one.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const QUIET_INK = 'var(--portal-nav-ink, var(--ui-text-secondary))'
const COPY = {
  en: { role: 'Coordinator', needsYou: 'Needs you', ended: 'Ended', closed: 'Closed', stopped: 'Stopped', yourCall: 'Your call', working: 'Working', unread: '2 unread mentions', members: 'Members', graph: 'Graph', rowWaiting: 'Lead · Waiting for you', rowEnded: 'Lead ended', rowWorking: 'Lead · Working', hub: 'needs you' },
  'pt-BR': { role: 'Coordenador', needsYou: 'Precisa de você', ended: 'Encerrou', closed: 'Encerrado', stopped: 'Parado', yourCall: 'Sua decisão', working: 'Trabalhando', unread: '2 menções não lidas', members: 'Membros', graph: 'Grafo', rowWaiting: 'Lead · Aguardando você', rowEnded: 'Lead terminou', rowWorking: 'Lead · Trabalhando', hub: 'precisa de você' },
}

const lead = (extra = {}) => member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active', ...extra })
const worker = () => member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended', last_post_seq: 1, last_post_preview: 'Reported progress' })
const stall = (extra = {}) => ({
  stalled: true,
  reason: 'no_activity',
  next_actor: 'coordinator',
  needs_you: true,
  idle_seconds: 900,
  threshold_seconds: 600,
  last_activity_at: 1_800_000_001,
  ...extra,
})

async function openSwarm(language, { openDecisions = 0, ...spec } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: [lead(), worker()], ...spec }] })
  const { detail } = env.backend
  env.backend.detail = (swarm, query) => ({ ...detail(swarm, query), open_decisions: openDecisions })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}
const cardOf = (pane) => pane.querySelector('[data-team-lead]')
/** The words on the card, and the same in its accessible name. */
function says(pane, words, message = words) {
  assert.equal(textOf(cardOf(pane).querySelector('[data-status]')), words, message)
  assert.equal(cardOf(pane).getAttribute('role'), 'group', `${message}: role`)
  assert.equal(cardOf(pane).getAttribute('aria-label'), words, `${message}: accessible name`)
}
const isLoud = (pane) => !absent(cardOf(pane), '[data-needs-you]')

for (const [language, copy] of Object.entries(COPY)) {
  test(`${language}: the three situations show the words of the table`, async () => {
    for (const [name, spec, words, loud] of [
      ['normal', {}, copy.role, false],
      ['a Stall that waits for somebody else', { stall: stall({ needs_you: false }) }, copy.role, false],
      ['the Lead must act', { stall: stall() }, `${copy.role} · ${copy.needsYou}`, true],
      ['the session ended', { stall: stall({ needs_you: false }), lead_ended: true }, `${copy.role} · ${copy.ended}`, false],
      ['ended wins over Needs you', { stall: stall(), lead_ended: true }, `${copy.role} · ${copy.ended}`, false],
    ]) {
      const { pane } = await openSwarm(language, spec)
      says(pane, words, name)
      assert.equal(isLoud(pane), loud, `${name}: loud cue`)
      assert.equal(textOf(cardOf(pane)).includes(copy.working), false, `${name}: never the word for working`)
      await cleanup()
    }
  })

  test(`${language}: only the state is loud, not the role`, async () => {
    const { pane } = await openSwarm(language, { stall: stall() })
    const loud = [...cardOf(pane).querySelectorAll('[data-needs-you]')].find((el) => textOf(el) !== '!')
    assert.equal(textOf(loud), copy.needsYou)
    assert.equal(loud.style.background, ATTENTION)
    assert.equal(cardOf(pane).querySelector('[data-status]').style.background, '')
  })

  test(`${language}: an open Decision alone does not turn Needs you on`, async () => {
    const { pane } = await openSwarm(language, { openDecisions: 2, stall: stall({ reason: 'awaiting_decision', next_actor: 'operator', needs_you: false }) })
    says(pane, copy.role)
    assert.equal(isLoud(pane), false)
    assert.equal(textOf(pane.querySelector('[data-attention-line="decisions"] [data-your-call]')).startsWith(copy.yourCall), true)
  })

  test(`${language}: unread messages after the end are a quiet count, not a state`, async () => {
    const { pane } = await openSwarm(language, { members: [lead({ unread_mentions: 2 }), worker()], stall: stall(), lead_ended: true })
    says(pane, `${copy.role} · ${copy.ended}`)
    const count = [...cardOf(pane).querySelectorAll('div')].find((el) => el.children.length === 0 && textOf(el) === copy.unread)
    assert.equal(count !== undefined, true, 'the count is on the card')
    assert.equal(count.style.color, QUIET_INK)
    assert.equal(count.style.fontWeight, '400')
    assert.equal(isLoud(pane), false)
  })

  test(`${language}: a Swarm that is no longer active keeps its word after the role`, async () => {
    for (const [state, word] of [['closed', copy.closed], ['abandoned', copy.stopped]]) {
      const { pane } = await openSwarm(language, { state, members: [lead({ status: 'idle', rule: 'swarm_closed' }), worker()] })
      says(pane, `${copy.role} · ${word}`, state)
      await cleanup()
    }
  })

  test(`${language}: Members and the Colony keep their own words`, async () => {
    for (const [spec, row, hubSays] of [
      [{}, copy.rowWorking, false],
      [{ stall: stall() }, copy.rowWaiting, true],
      [{ stall: stall(), lead_ended: true }, copy.rowEnded, false],
    ]) {
      const { pane } = await openSwarm(language, spec)
      await click(button(pane, copy.members))
      assert.equal(textOf(pane.querySelector('[data-member-row="coordinator"] [data-status]')), row)
      await click(button(pane, copy.graph))
      const hub = textOf(pane.querySelector('[data-colony-label="hub"]'))
      assert.equal(hub.includes(copy.hub), hubSays, `hub: ${hub}`)
      await cleanup()
    }
  })
}
