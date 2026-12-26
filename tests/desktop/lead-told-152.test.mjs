// #152: the quiet "Lead told" line while the Lead turn record is active, in en and pt-BR.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const QUIET_INK = 'var(--portal-nav-ink, var(--ui-text-secondary))'
const LAST_ACTIVITY = 1_800_000_001
const LEAD_TURN_AT = 1_800_000_401
const COPY = {
  en: {
    told: 'Lead told at 5:06 AM; waiting for it to act',
    leadWorking: 'Lead · Working',
    leadWaiting: 'Lead · Waiting for you',
    waiting: 'Waiting for you',
    tile: 'Coordinator',
    tileWaiting: 'Coordinator · Needs you',
    tileEnded: 'Coordinator · Ended',
    members: 'Members',
  },
  'pt-BR': {
    told: 'Lead avisado às 05:06; aguardando ele agir',
    leadWorking: 'Lead · Trabalhando',
    leadWaiting: 'Lead · Aguardando você',
    waiting: 'Aguardando você',
    tile: 'Coordenador',
    tileWaiting: 'Coordenador · Precisa de você',
    tileEnded: 'Coordenador · Encerrou',
    members: 'Membros',
  },
}

const lead = () =>
  member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active' })
const worker = () =>
  member('impl-1', {
    run_state: 'stopped',
    status: 'idle',
    rule: 'run_ended',
    last_post_seq: 1,
    last_post_preview: 'Reported progress',
  })
const stall = (extra = {}) => ({
  stalled: true,
  reason: 'no_activity',
  next_actor: 'coordinator',
  needs_you: false,
  lead_turn_at: LEAD_TURN_AT,
  idle_seconds: 900,
  threshold_seconds: 600,
  last_activity_at: LAST_ACTIVITY,
  ...extra,
})
const swarm = (extra = {}) => ({
  id: 'sw1',
  title: 'Ship',
  members: [lead(), worker()],
  stall: stall(),
  lead_ended: false,
  ...extra,
})

async function openSwarm(spec, { language }) {
  const env = await setup({ language, swarms: [spec] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

test('the active Lead turn shows a quiet Lead told line with host ink and returns the Lead tile to its role alone (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const plan = {
      goal: 'Ship the release',
      threads: [{ title: 'Release', tasks: [{ title: 'Lead work', owner: 'coordinator' }] }],
    }
    const { pane } = await openSwarm(swarm({ plan }), { language })
    const line = pane.querySelector('[data-lead-told]')
    assert.equal(line !== null, true, `${language}: Lead told line rendered`)
    assert.equal(textOf(line), copy.told, `${language}: exact quiet wording`)
    assert.equal(line.getAttribute('data-attention-line'), 'lead_told', `${language}: quiet attention line kind`)
    assert.equal(line.style.color, QUIET_INK, `${language}: quiet ink token`)
    assert.equal(line.style.background, '', `${language}: no attention fill`)
    const claimsArrival = /message|mensagem|your |seu |sua /i.test(textOf(line))
    assert.equal(claimsArrival, false, `${language}: never claims the operator wrote`)
    assert.equal(absent(pane, '[data-needs-you]'), true, `${language}: no loud Needs you badge`)
    assert.equal(absent(pane, '[data-attention-line="needs_you"]'), true, `${language}: no Needs you line`)

    const team = pane.querySelector('[data-team-lead]')
    assert.equal(team !== null, true, `${language}: Lead tile rendered`)
    const teamStatus = team.querySelector('[data-status]')
    assert.equal(teamStatus !== null, true, `${language}: Lead status rendered`)
    assert.equal(teamStatus.getAttribute('data-status'), 'working', `${language}: Lead tile back to Working`)
    assert.equal(textOf(teamStatus), copy.tile, `${language}: Lead tile wording`)
    assert.equal(textOf(team).includes(copy.waiting), false, `${language}: Lead tile not Waiting for you`)
    assert.equal(team.querySelector('[data-ant]').getAttribute('data-ant-pose'), 'working', `${language}: Lead ant working`)

    await click(button(pane, copy.members))
    const rowStatus = pane.querySelector('[data-member-row="coordinator"] [data-status]')
    assert.equal(rowStatus !== null, true, `${language}: Lead row status rendered`)
    assert.equal(rowStatus.getAttribute('data-status'), 'working', `${language}: Lead row back to Working`)
    assert.equal(textOf(rowStatus), copy.leadWorking, `${language}: Lead row wording`)
    assert.equal(textOf(pane.querySelector('[data-member-row="coordinator"]')).includes(copy.waiting), false)
    await cleanup()
  }
})

test('the quiet line disappears when Needs you returns after the window, and the Lead tile reads Needs you (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const { env, pane } = await openSwarm(swarm(), { language })
    assert.equal(absent(pane, '[data-lead-told]'), false, `${language}: quiet line while told`)

    env.backend.setStall('sw1', stall({ needs_you: true }))
    await env.tick()
    assert.equal(absent(pane, '[data-lead-told]'), true, `${language}: quiet line gone on re-arm`)
    const needsYou = pane.querySelector('[data-attention-line="needs_you"]')
    assert.equal(needsYou !== null, true, `${language}: Needs you line back`)
    const teamStatus = pane.querySelector('[data-team-lead] [data-status]')
    assert.equal(teamStatus.getAttribute('data-status'), 'lead_waiting', `${language}: Lead tile waits for you again`)
    assert.equal(textOf(teamStatus), copy.tileWaiting, `${language}: Lead tile wording`)
    await cleanup()
  }
})

test('a stale turn record or an ended Lead shows no quiet line (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const planned = swarm({ stall: stall({ lead_turn_at: LAST_ACTIVITY - 1 }) })
    const first = await openSwarm(planned, { language })
    assert.equal(absent(first.pane, '[data-lead-told]'), true, `${language}: turn older than activity hidden`)
    await cleanup()

    const expired = swarm({ stall: stall({ lead_turn_at: LEAD_TURN_AT, idle_seconds: 1500 }) })
    const second = await openSwarm(expired, { language })
    assert.equal(absent(second.pane, '[data-lead-told]'), true, `${language}: turn past the window hidden`)
    await cleanup()

    const ended = swarm({ lead_ended: true })
    const third = await openSwarm(ended, { language })
    assert.equal(absent(third.pane, '[data-lead-told]'), true, `${language}: ended Lead hides the quiet line`)
    const status = third.pane.querySelector('[data-team-lead] [data-status]')
    assert.equal(status !== null, true, `${language}: ended Lead status rendered`)
    assert.equal(status.getAttribute('data-status'), 'lead_ended', `${language}: Lead ended wins`)
    assert.equal(textOf(status), copy.tileEnded, `${language}: Lead ended wording`)
    await cleanup()
  }
})
