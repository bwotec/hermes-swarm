// Lead ended: a stalled Swarm whose Lead session Hermes recorded as ended is quiet, with a close command to copy.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, memberRow, mount, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const COPY = {
  en: {
    title: 'Lead ended',
    tile: 'Coordinator · Ended',
    body: "The Lead's session has ended, so nobody will continue this Swarm.",
    copy: 'Copy close command',
    copied: 'Copied the close command. Run it in a terminal: it shows a preview and changes nothing.',
    needsYou: 'Needs you',
    needsAttention: 'Needs attention',
    working: 'Working',
    members: 'Members',
  },
  'pt-BR': {
    title: 'Lead terminou',
    tile: 'Coordenador · Encerrou',
    body: 'A sessão do Lead terminou, então ninguém vai continuar este Swarm.',
    copy: 'Copiar comando de encerramento',
    copied: 'Comando copiado. Rode-o em um terminal: ele mostra uma prévia e não muda nada.',
    needsYou: 'Precisa de você',
    needsAttention: 'Precisa de atenção',
    working: 'Trabalhando',
    members: 'Membros',
  },
}

const lead = () => member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active' })
const stall = (extra = {}) => ({
  stalled: true,
  reason: 'no_activity',
  next_actor: 'coordinator',
  needs_you: true,
  idle_seconds: 31_500,
  threshold_seconds: 600,
  last_activity_at: 1,
  ...extra,
})
/** The orphaned Swarm: stalled, the Stall says needs_you, and Hermes recorded the Lead's end. */
const orphan = (extra = {}) => ({
  id: 'sw_6aecd2cba177',
  title: 'Festival scheduler',
  members: [lead(), member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended' })],
  stall: stall(),
  lead_ended: true,
  ...extra,
})
/** A second stalled Swarm whose Lead is alive: it still needs attention. */
const stuck = () => ({
  id: 'sw_live',
  title: 'Live work',
  members: [lead(), member('impl-9', { run_state: 'stopped', status: 'idle', rule: 'run_ended' })],
  stall: stall({ reason: 'unknown', needs_you: false }),
  lead_ended: false,
})

/** The label on the chip, and after it the reason, which only its tooltip has. */
const said = (chip) => [textOf(chip), (chip.getAttribute('title') ?? '').replace(/^[^:]*: /, '')].join(' ')

async function chipOf(env) {
  await env.tick()
  const chip = await mount(env.contribution('statusBar.right').render())
  return chip.querySelector('button')
}

async function openOverview(swarm, options = {}) {
  const env = await setup({ ...options, swarms: [swarm] })
  const pane = await openPane(env)
  await click(button(pane, new RegExp(swarm.title)))
  await env.tick()
  return { env, pane }
}

const urgencyCues = (root) => root.querySelectorAll('[data-needs-you], [data-needs-attention]').length

test('chip and list show no urgency for a Lead-ended Swarm, even when its Stall says needs_you', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const env = await setup({ language, swarms: [orphan()] })
    const chip = await chipOf(env)
    assert.equal(urgencyCues(chip), 0, `${language}: no urgency cue on the chip`)
    assert.equal([copy.needsYou, copy.needsAttention].includes(textOf(chip)), false, `${language}: chip text ${textOf(chip)}`)
    const pane = await openPane(env)
    const row = pane.querySelector('[data-swarm-row="sw_6aecd2cba177"]')
    assert.equal(row !== null, true, `${language}: list row rendered`)
    assert.equal(urgencyCues(row), 0, `${language}: no urgency cue on the list row`)
    await cleanup()
  }
})

test('a second Swarm that needs attention still raises the chip and opens it', async () => {
  const env = await setup({ swarms: [orphan(), stuck()] })
  const chip = await chipOf(env)
  assert.equal(said(chip), `${COPY.en.needsAttention} The work has stopped`)
  await click(chip)
  await env.tick()
  assert.equal(env.fake.lastWorkspace() !== undefined, true, 'the chip opened the pane')
  const pane = await openPane(env)
  assert.equal(urgencyCues(pane.querySelector('[data-swarm-row="sw_live"]')), 1, 'the live stalled Swarm keeps its cue')
  assert.equal(urgencyCues(pane.querySelector('[data-swarm-row="sw_6aecd2cba177"]')), 0, 'the Lead-ended Swarm stays quiet')
})

test('the Overview replaces the Stall alert with a quiet Lead ended section in both languages', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const { pane } = await openOverview(orphan(), { language })
    const section = pane.querySelector('[data-overview-section="lead-ended"]')
    assert.equal(section !== null, true, `${language}: Lead ended section rendered`)
    assert.equal(section.getAttribute('role'), null, `${language}: not an alert`)
    assert.equal(textOf(section.querySelector('[data-lead-ended-title]')), copy.title, `${language}: title`)
    assert.equal(textOf(section.querySelector('[data-lead-ended-body]')), copy.body, `${language}: sentence`)
    assert.equal(textOf(section.querySelector('button[data-copy-close]')), copy.copy, `${language}: copy button`)
    assert.equal(absent(pane, '[data-stall-banner]'), true, `${language}: no Stall alert`)
    assert.equal(absent(pane, '[role="alert"]'), true, `${language}: nothing alerts`)
    assert.equal(absent(pane, '[data-attention-line="needs_you"]'), true, `${language}: no Needs you line`)
    await cleanup()
  }
})

test('the copy button copies the exact close command with the active profile and Swarm ID', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const env = await setup({ language, swarms: [orphan()] })
    env.fake.profile.set('work')
    const pane = await openPane(env)
    await click(button(pane, /Festival scheduler/))
    await env.tick()
    await click(pane.querySelector('button[data-copy-close]'))
    assert.deepEqual(env.fake.clipboard, ['hermes -p work swarm-board close sw_6aecd2cba177'], `${language}: copied command`)
    assert.equal(textOf(pane).includes(copy.copied), true, `${language}: notice`)
    await cleanup()
  }
})

test('the copied command names the focused chat owner profile, the one the pane reads', async () => {
  const env = await setup({ swarms: [orphan()] })
  env.fake.focusedSessionOwner.set({ connectionId: 'c1', profile: 'research' })
  const pane = await openPane(env)
  await click(button(pane, /Festival scheduler/))
  await env.tick()
  await click(pane.querySelector('button[data-copy-close]'))
  assert.deepEqual(env.fake.clipboard, ['hermes -p research swarm-board close sw_6aecd2cba177'])
})

test('the Lead row says Lead ended and the tile Ended instead of working, in both languages', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const { pane } = await openOverview(orphan(), { language })
    const tile = pane.querySelector('[data-team-lead]')
    assert.equal(tile !== null, true, `${language}: Lead tile rendered`)
    assert.equal(textOf(tile).includes(copy.tile), true, `${language}: tile says ${copy.tile}: ${textOf(tile)}`)
    assert.equal(textOf(tile).includes(copy.working), false, `${language}: tile no longer says working`)
    assert.equal(absent(tile, '[data-status="working"]'), true, `${language}: no working status`)
    await click(button(pane, copy.members))
    const row = memberRow(pane, 'coordinator')
    assert.equal(row !== null, true, `${language}: Lead row rendered`)
    assert.equal(textOf(row).includes(copy.title), true, `${language}: row says ${copy.title}: ${textOf(row)}`)
    assert.equal(textOf(row).includes(copy.working), false, `${language}: row no longer says working`)
    await cleanup()
  }
})

test('a Lead-ended flag arriving on an unchanged poll quiets the Swarm, and a reopened session restores the alert', async () => {
  const { env, pane } = await openOverview(orphan({ lead_ended: false }))
  assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, 'Stall alert before the lookup says ended')
  const intervals = env.liveIntervals().length
  const rev = env.backend.swarm('sw_6aecd2cba177').rev

  env.backend.setLeadEnded('sw_6aecd2cba177', true)
  await env.tick()
  assert.equal(env.backend.swarm('sw_6aecd2cba177').rev, rev, 'no rev change: the field rides the derived answer')
  assert.equal(pane.querySelector('[data-overview-section="lead-ended"]') !== null, true, 'quiet section after the poll')
  assert.equal(absent(pane, '[data-stall-banner]'), true, 'alert gone after the poll')
  assert.equal(urgencyCues(await chipOf(env)), 0, 'chip quiet after the list poll')

  env.backend.setLeadEnded('sw_6aecd2cba177', false)
  await env.tick()
  assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, 'alert back once Hermes reopens the session')
  assert.equal(absent(pane, '[data-overview-section="lead-ended"]'), true, 'quiet section gone')
  assert.equal(env.liveIntervals().length, intervals, 'no new polling timer')
})

test('an unknown lookup (null) keeps the Stall alert and the urgency', async () => {
  const { env, pane } = await openOverview(orphan({ lead_ended: null }))
  assert.equal(env.backend.summary(env.backend.swarm(orphan().id)).lead_ended, null, 'the fixture serves null')
  assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, 'Stall alert stays')
  assert.equal(absent(pane, '[data-overview-section="lead-ended"]'), true, 'no Lead ended section')
  assert.equal(said(await chipOf(env)), `${COPY.en.needsYou} The Lead waits for a message`, 'chip still says Needs you')
})

/** The triage probe: impl-1 stopped with an unread handoff from the Lead, then the Lead session ended. */
const handoffOrphan = (extra = {}) =>
  orphan({
    members: [
      lead(),
      member('impl-1', { run_state: 'stopped', status: 'needs_attention', reason: 'stopped_with_handoff', next_actor: 'coordinator', evidence_seq: 1, rule: 'run_ended' }),
    ],
    stall: stall({ reason: 'stopped_with_handoff', evidence_seq: 1 }),
    ...extra,
  })
const HANDOFF = {
  en: { fact: '@impl-1 stopped with an unread handoff', instruction: 'Lead: continue @impl-1, stopped with an unread handoff' },
  'pt-BR': { fact: '@impl-1 parou com um handoff não lido', instruction: 'Lead: continuar @impl-1, que parou com um handoff não lido' },
}
const attentionLines = (pane) => [...pane.querySelectorAll('[data-attention-line]')].map((line) => textOf(line))

test('with the Lead ended, a Member attention line states the fact and tells no Lead to act, in both languages', async () => {
  for (const [language, copy] of Object.entries(HANDOFF)) {
    const { pane } = await openOverview(handoffOrphan(), { language })
    const lines = attentionLines(pane)
    assert.equal(lines.some((text) => text.includes('Lead:')), false, `${language}: no Lead instruction in ${JSON.stringify(lines)}`)
    const line = pane.querySelector('[data-attention-line][data-member="impl-1"]')
    assert.equal(line !== null, true, `${language}: the Member attention line stays`)
    assert.equal(textOf(line).startsWith(copy.fact), true, `${language}: fact ${textOf(line)}`)
    assert.equal(pane.querySelector('[data-overview-section="lead-ended"]') !== null, true, `${language}: Lead ended section`)
    await cleanup()
  }
})

test('a reopened Lead session brings back the Lead instruction for the Member', async () => {
  const { env, pane } = await openOverview(handoffOrphan())
  env.backend.setLeadEnded('sw_6aecd2cba177', false)
  await env.tick()
  const line = pane.querySelector('[data-attention-line][data-member="impl-1"]')
  assert.equal(textOf(line).startsWith(HANDOFF.en.instruction), true, `instruction back: ${textOf(line)}`)
})

/** The triage probe for I4: a Lead-owned task, a current Lead [done], an unfinished worker. */
const doneLeadOrphan = (extra = {}) =>
  orphan({
    title: 'Ship',
    members: [
      member('coordinator', { role: 'coordinator', run_state: 'running', status: 'done', rule: 'latest_post_done' }),
      member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended' }),
    ],
    plan: { goal: 'Ship it', threads: [{ title: 'Release', tasks: [{ title: 'Prepare', owner: 'coordinator' }, { title: 'Finish', owner: 'impl-1' }] }] },
    stall: stall({ reason: 'no_activity', needs_you: false }),
    ...extra,
  })

test('with the Lead ended, a Lead-owned task done by a current Lead [done] stays done in Overview and Graph', async () => {
  for (const leadEnded of [false, true]) {
    const { pane } = await openOverview(doneLeadOrphan({ lead_ended: leadEnded }))
    const progress = textOf(pane.querySelector('[data-overview-section="progress"]'))
    assert.match(progress, /1 of 2 tasks done/, `lead_ended ${leadEnded}: Overview progress ${progress}`)
    assert.doesNotMatch(progress, /Up next · \d+\s*Prepare/, `lead_ended ${leadEnded}: Prepare is not queued`)
    await click(button(pane, 'Graph'))
    const hub = pane.querySelector('[data-colony-label="hub"]')
    assert.match(textOf(hub), /1\/2/, `lead_ended ${leadEnded}: Graph hub ${textOf(hub)}`)
    await cleanup()
  }
})
