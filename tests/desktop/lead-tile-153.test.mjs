// #153: the Lead tile, the running count and the Stall agree. The tile says Needs you / Precisa de você;
// Members and the Colony say Waiting for you / Aguardando você.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const COPY = {
  en: {
    waiting: 'Waiting for you',
    leadWaiting: 'Lead · Waiting for you',
    working: 'Working',
    leadWorking: 'Lead · Working',
    leadEnded: 'Lead ended',
    lead: 'Coordinator',
    tileWaiting: 'Coordinator · Needs you',
    tileEnded: 'Coordinator · Ended',
    active: 'Active',
    running1: '1 running',
    members: 'Members',
    graph: 'Graph',
    needsYouLine: 'nobody is running',
  },
  'pt-BR': {
    waiting: 'Aguardando você',
    leadWaiting: 'Lead · Aguardando você',
    working: 'Trabalhando',
    leadWorking: 'Lead · Trabalhando',
    leadEnded: 'Lead terminou',
    lead: 'Coordenador',
    tileWaiting: 'Coordenador · Precisa de você',
    tileEnded: 'Coordenador · Encerrou',
    active: 'Ativo',
    running1: '1 em execução',
    members: 'Membros',
    graph: 'Grafo',
    needsYouLine: 'ninguém está em execução',
  },
}

const lead = () => member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active' })
const worker = (extra = {}) =>
  member('impl-1', {
    run_state: 'stopped',
    status: 'idle',
    rule: 'run_ended',
    last_post_seq: 1,
    last_post_preview: 'Reported progress',
    ...extra,
  })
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

const statusOf = (root, selector = '[data-status]') => root.querySelector(selector)

test('with needs_you true, the Lead tile reads Needs you, Members and Colony read Waiting for you, and none reads Working (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const plan = {
      goal: 'Ship the release',
      threads: [{ title: 'Release', tasks: [{ title: 'Lead work', owner: 'coordinator' }] }],
    }
    const { pane } = await openSwarm(swarm({ plan }), { language })

    const team = pane.querySelector('[data-team-lead]')
    assert.equal(team !== null, true, `${language}: Lead tile rendered`)
    const teamStatus = statusOf(team)
    assert.equal(teamStatus !== null, true, `${language}: Lead status rendered`)
    assert.equal(teamStatus.getAttribute('data-status'), 'lead_waiting', `${language}: Lead data-status`)
    assert.equal(textOf(teamStatus), copy.tileWaiting, `${language}: Lead tile wording`)
    assert.equal(textOf(team).includes(copy.working), false, `${language}: Lead tile not Working`)
    const teamCue = teamStatus.querySelector('[data-needs-you]')
    assert.equal(teamCue !== null, true, `${language}: Lead tile carries the loud cue`)
    assert.equal(teamCue.style.background, ATTENTION, `${language}: Lead tile attention fill`)
    assert.equal(teamCue.style.color, 'var(--ui-bg-chrome)', `${language}: Lead tile attention ink`)
    assert.equal(team.querySelector('[data-ant]').getAttribute('data-ant-pose'), 'resting', `${language}: Lead ant not working`)
    assert.equal(absent(team, '[data-run-timer]'), true, `${language}: no Lead tile timer`)

    const running = pane.querySelector('[data-overview-section="running"]')
    assert.equal(running !== null, true, `${language}: Plan model still sees the Lead task as working`)
    assert.equal(textOf(running).includes('Lead work'), true, `${language}: Lead task stays in Running`)

    await click(button(pane, copy.members))
    const row = pane.querySelector('[data-member-row="coordinator"]')
    assert.equal(row !== null, true, `${language}: Lead row rendered`)
    const rowStatus = statusOf(row)
    assert.equal(rowStatus !== null, true, `${language}: Lead row status rendered`)
    assert.equal(rowStatus.getAttribute('data-status'), 'lead_waiting', `${language}: Lead row data-status`)
    assert.equal(textOf(rowStatus), copy.leadWaiting, `${language}: Lead row wording`)
    assert.equal(rowStatus.style.color, ATTENTION, `${language}: Lead row attention ink`)
    assert.equal(textOf(row).includes(copy.working), false, `${language}: Lead row not Working`)
    assert.equal(absent(row, '[data-run-timer]'), true, `${language}: no Lead row timer`)

    await click(button(pane, copy.graph))
    const queen = pane.querySelector('[data-colony-ant="coordinator"]')
    assert.equal(queen !== null, true, `${language}: colony queen rendered`)
    assert.equal(queen.getAttribute('title'), `${copy.lead} · @coordinator · ${copy.waiting}`, `${language}: colony title`)
    assert.equal(queen.getAttribute('aria-label'), `${copy.lead} · @coordinator · ${copy.waiting}`, `${language}: colony aria-label`)
    assert.equal(queen.querySelector('[data-ant]').getAttribute('data-ant-pose'), 'resting', `${language}: colony queen resting`)
    assert.equal((queen.getAttribute('title') ?? '').includes(copy.working), false, `${language}: colony not Working`)

    const hub = pane.querySelector('[data-colony-cell-btn="hub"]')
    assert.equal(hub !== null, true, `${language}: colony hub cell button rendered`)
    await click(hub)
    const cardRow = pane.querySelector('[data-colony-card-row="coordinator"]')
    assert.equal(cardRow !== null, true, `${language}: colony hub card Lead row rendered`)
    const cardStatus = [...cardRow.querySelectorAll('span')].find((el) => textOf(el) === copy.waiting) ?? null
    assert.equal(cardStatus !== null, true, `${language}: colony card row wording`)
    assert.equal(cardStatus.style.color, ATTENTION, `${language}: colony card row attention ink`)
    await cleanup()
  }
})

test('the Lead tile reads only its role again when needs_you is false, and follows an unchanged poll (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const { env, pane } = await openSwarm(swarm({ stall: stall({ needs_you: false }) }), { language })
    const team = pane.querySelector('[data-team-lead]')
    assert.equal(statusOf(team) !== null, true, `${language}: Lead status rendered`)
    assert.equal(statusOf(team).getAttribute('data-status'), 'working', `${language}: Lead data-status when needs_you false`)
    assert.equal(textOf(statusOf(team)), copy.lead, `${language}: Lead tile wording when needs_you false`)
    assert.equal(team.querySelector('[data-ant]').getAttribute('data-ant-pose'), 'working', `${language}: Lead ant working`)

    await click(button(pane, copy.members))
    const rowStatus = statusOf(pane.querySelector('[data-member-row="coordinator"]'))
    assert.equal(textOf(rowStatus), copy.leadWorking, `${language}: Lead row wording when needs_you false`)
    assert.equal(rowStatus.getAttribute('data-status'), 'working', `${language}: Lead row data-status when needs_you false`)

    await click(button(pane, copy.graph))
    const queen = pane.querySelector('[data-colony-ant="coordinator"]')
    assert.equal(queen.getAttribute('title'), `${copy.lead} · @coordinator · ${copy.working}`, `${language}: colony working`)
    assert.equal(queen.querySelector('[data-ant]').getAttribute('data-ant-pose'), 'working', `${language}: colony ant working`)
    await cleanup()
  }

  const { env, pane } = await openSwarm(swarm(), { language: 'en' })
  assert.equal(statusOf(pane.querySelector('[data-team-lead]')).getAttribute('data-status'), 'lead_waiting')
  env.backend.setStall('sw1', {
    stalled: true,
    reason: 'no_activity',
    next_actor: 'coordinator',
    needs_you: false,
    idle_seconds: 900,
    threshold_seconds: 600,
    last_activity_at: 1_800_000_001,
  })
  await env.tick()
  assert.equal(statusOf(pane.querySelector('[data-team-lead]')).getAttribute('data-status'), 'working')
  assert.equal(textOf(statusOf(pane.querySelector('[data-team-lead]'))), 'Coordinator')

  env.backend.setStall('sw1', {
    stalled: true,
    reason: 'no_activity',
    next_actor: 'coordinator',
    needs_you: true,
    idle_seconds: 900,
    threshold_seconds: 600,
    last_activity_at: 1_800_000_001,
  })
  await env.tick()
  assert.equal(statusOf(pane.querySelector('[data-team-lead]')).getAttribute('data-status'), 'lead_waiting')
  assert.equal(textOf(statusOf(pane.querySelector('[data-team-lead]'))), 'Coordinator · Needs you')
})

test('lead_ended keeps precedence over lead_waiting in Overview, Members and Colony (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const { pane } = await openSwarm(swarm({ lead_ended: true }), { language })
    const teamStatus = statusOf(pane.querySelector('[data-team-lead]'))
    assert.equal(teamStatus.getAttribute('data-status'), 'lead_ended', `${language}: Overview lead_ended`)
    assert.equal(textOf(teamStatus), copy.tileEnded, `${language}: Overview lead_ended wording`)
    assert.equal(textOf(pane).includes(copy.waiting), false, `${language}: Overview never says Waiting for you`)

    await click(button(pane, copy.members))
    const rowStatus = statusOf(pane.querySelector('[data-member-row="coordinator"]'))
    assert.equal(rowStatus.getAttribute('data-status'), 'lead_ended', `${language}: Members lead_ended`)
    assert.equal(textOf(rowStatus), copy.leadEnded, `${language}: Members lead_ended wording`)
    assert.equal(textOf(pane).includes(copy.waiting), false, `${language}: Members never says Waiting for you`)

    await click(button(pane, copy.graph))
    const queen = pane.querySelector('[data-colony-ant="coordinator"]')
    assert.equal(queen.getAttribute('title'), `${copy.lead} · @coordinator · ${copy.leadEnded}`, `${language}: Colony lead_ended`)
    assert.equal((queen.getAttribute('title') ?? '').includes(copy.waiting), false, `${language}: Colony never says Waiting for you`)
    await cleanup()
  }
})

test('the list shows the state, not N running, when running_count is zero for an unconfirmed Member (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const spec = swarm({
      members: [
        lead(),
        member('impl-1', {
          run_state: 'running',
          status: 'needs_attention',
          rule: 'run_unconfirmed',
          last_post_seq: 1,
          last_post_preview: 'Silent for too long',
        }),
      ],
      stall: stall({ reason: 'run_unconfirmed', needs_you: false }),
    })
    const env = await setup({ language, swarms: [spec] })
    assert.equal(env.backend.summary(env.backend.swarm('sw1')).running_count, 0, `${language}: fake summary uses confirmed running`)
    const pane = await openPane(env)
    await env.tick()
    const row = pane.querySelector('[data-swarm-row="sw1"]')
    assert.equal(row !== null, true, `${language}: swarm row rendered`)
    const rowState = row.querySelector('[data-row-state]')
    assert.equal(textOf(rowState), copy.active, `${language}: list shows the state`)
    assert.equal(textOf(row).includes(copy.running1), false, `${language}: list omits N running`)
    await cleanup()
  }
})

test('a needs_you Stall shows no running count in the list and the Overview line says nobody is running (en, pt-BR)', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const env = await setup({ language, swarms: [swarm()] })
    const list = await openPane(env)
    await env.tick()
    const listState = list.querySelector('[data-swarm-row="sw1"] [data-row-state]')
    assert.equal(textOf(listState), copy.active, `${language}: list row shows the state`)
    assert.equal(textOf(list.querySelector('[data-swarm-row="sw1"]')).includes(copy.running1), false, `${language}: list row has no running badge`)

    await click(button(list, /Ship/))
    await env.tick()
    const line = list.querySelector('[data-attention-line="needs_you"]')
    assert.equal(line !== null, true, `${language}: needs_you attention line rendered`)
    assert.equal(textOf(line).includes(copy.needsYouLine), true, `${language}: Overview line says nobody is running`)
    await cleanup()
  }
})
