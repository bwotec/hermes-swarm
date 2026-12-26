// Acknowledge one Stall episode: an explicit, local, per-scope mark that quiets only that Stall.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, button, cleanup, click, makeCtx, member, mount, openPane, readMarkKey, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const { READ_MARK_DELAY_MS } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const COPY = {
  en: {
    acknowledge: 'Acknowledge',
    acknowledged: 'Acknowledged · still stalled',
    undo: 'Undo',
    copy: 'Copy close command',
    // What the chip says: the cue and why.
    chipStall: 'Needs attention The work has stopped',
    chipMember: 'Needs attention 1 Member needs a next step',
    chipYou: 'Needs you The Lead waits for a message',
  },
  'pt-BR': {
    acknowledge: 'Marcar como visto',
    acknowledged: 'Visto · ainda parado',
    undo: 'Desfazer',
    copy: 'Copiar comando de encerramento',
    chipStall: 'Precisa de atenção O trabalho parou',
    chipYou: 'Precisa de você O Lead espera uma mensagem',
  },
}

const lead = () => member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active' })
const stall = (extra = {}) => ({
  stalled: true,
  reason: 'unknown',
  next_actor: 'coordinator',
  needs_you: false,
  idle_seconds: 31_500,
  threshold_seconds: 600,
  last_activity_at: 1_800_000_100,
  evidence_seq: null,
  ...extra,
})
/** The orphaned Board of the bench: stalled for a long time, cause unknown, nobody needs attention. */
const stalled = (extra = {}) => ({
  id: 'sw1',
  title: 'Ship',
  members: [lead(), member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended' })],
  stall: stall(),
  ...extra,
})

const urgencyCues = (root) => root.querySelectorAll('[data-needs-you], [data-needs-attention]').length
const ackButton = (pane) => pane.querySelector('button[data-stall-acknowledge]')
const ackLine = (pane) => pane.querySelector('[data-stall-acknowledged]')

/** The label on the chip, and after it the reason, which only its tooltip has. */
const said = (chip) => [textOf(chip), (chip.getAttribute('title') ?? '').replace(/^[^:]*: /, '')].join(' ')

async function chipOf(env) {
  await env.tick()
  const chip = await mount(env.contribution('statusBar.right').render())
  return chip.querySelector('button')
}

async function openSwarm(env, title = /Ship/) {
  const pane = await openPane(env)
  await click(button(pane, title))
  await env.tick()
  return pane
}

async function backToList(env, pane) {
  await click(button(pane, 'Swarms'))
  await env.tick()
}

const listCues = (pane, id) => urgencyCues(pane.querySelector(`[data-swarm-row="${id}"]`))

test('opening the Swarm acknowledges nothing; the explicit click does, in both languages', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const env = await setup({ language, swarms: [stalled()] })
    const pane = await openSwarm(env)
    for (let i = 0; i < 3; i += 1) await env.tick()
    assert.equal(said(await chipOf(env)), copy.chipStall, `${language}: opening and polling keep the chip`)
    assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, `${language}: the Stall alert stays`)
    assert.equal(textOf(ackButton(pane)), copy.acknowledge, `${language}: Acknowledge button`)
    assert.equal(textOf(pane.querySelector('[data-stall-banner] button[data-copy-close]')), copy.copy, `${language}: copy close on the alert`)

    const intervals = env.liveIntervals().length
    const requests = env.calls.length
    await click(ackButton(pane))
    assert.equal(env.calls.length, requests, `${language}: the click sends nothing`)
    assert.equal(env.liveIntervals().length, intervals, `${language}: no new polling timer`)
    assert.equal(absent(pane, '[data-stall-banner]'), true, `${language}: alert replaced`)
    const line = ackLine(pane)
    assert.equal(line !== null, true, `${language}: acknowledged line`)
    assert.equal(line.getAttribute('role'), null, `${language}: the line is quiet, not an alert`)
    assert.equal(textOf(line.querySelector('[data-stall-acknowledged-text]')), copy.acknowledged, `${language}: line text`)
    assert.equal(textOf(line.querySelector('button[data-stall-undo]')), copy.undo, `${language}: Undo`)
    assert.equal(textOf(line.querySelector('button[data-copy-close]')), copy.copy, `${language}: copy close on the line`)
    assert.equal(urgencyCues(await chipOf(env)), 0, `${language}: chip quiet`)
    await backToList(env, pane)
    assert.equal(listCues(pane, 'sw1'), 0, `${language}: list row quiet`)
    await cleanup()
  }
})

test('the copy control on the alert and on the acknowledged line copies the close preview', async () => {
  const env = await setup({ swarms: [stalled()] })
  env.fake.profile.set('work')
  const pane = await openSwarm(env)
  await click(pane.querySelector('[data-stall-banner] button[data-copy-close]'))
  await click(ackButton(pane))
  await click(ackLine(pane).querySelector('button[data-copy-close]'))
  assert.deepEqual(env.fake.clipboard, ['hermes -p work swarm-board close sw1', 'hermes -p work swarm-board close sw1'])
})

test('the acknowledgement survives a reload and stays in its own connection and profile', async () => {
  const env = await setup({ swarms: [stalled()] })
  const pane = await openSwarm(env)
  await click(ackButton(pane))
  await cleanup()
  env.unload()

  // Reload: a fresh plugin instance on the same Desktop storage.
  const reloaded = { ...makeCtx(env.backend), fake: env.fake, backend: env.backend }
  reloaded.ctx.storage = env.ctx.storage
  env.plugin.register(reloaded.ctx)
  assert.equal(urgencyCues(await chipOf(reloaded)), 0, 'chip quiet after reload')
  const again = await openSwarm(reloaded)
  assert.equal(ackLine(again) !== null, true, 'acknowledged line after reload')

  env.fake.profile.set('work')
  assert.equal(said(await chipOf(reloaded)), COPY.en.chipStall, 'another profile does not see it')
  env.fake.profile.set('default')
  assert.equal(urgencyCues(await chipOf(reloaded)), 0, 'back in its profile it is acknowledged again')
  env.fake.connectionId.set('remote-1')
  assert.equal(said(await chipOf(reloaded)), COPY.en.chipStall, 'another connection does not see it')
  env.fake.connectionId.set(null)
  env.fake.focusedSessionOwner.set({ connectionId: null, profile: 'research' })
  assert.equal(said(await chipOf(reloaded)), COPY.en.chipStall, 'the focused chat owner scope does not see it')
})

/** The acknowledgement stored for Swarm `id` under the (connection, profile) ctx.rest reads from. */
const storedAck = (env, connection, profile, id = 'sw1') => env.ctx.storage.get(`stallAck.${JSON.stringify([connection, profile, id])}`, null)
const servedEpisode = (env) => env.backend.handle('/swarms').swarms.find((s) => s.id === 'sw1').stall_episode

test('Desktop 1.0.0-1.0.2: the mark and the close command follow the window profile ctx.rest reads, not the focused chat', async () => {
  const env = await setup({ swarms: [stalled()] })
  env.fake.legacyHost()
  // That host already has a focused chat owner, but ctx.rest ignores it: the Board comes from local/default.
  env.fake.focusedSessionOwner.set({ connectionId: 'local', profile: 'research' })
  const pane = await openSwarm(env)
  await click(ackButton(pane))
  assert.equal(storedAck(env, '', 'default'), servedEpisode(env), 'stored under the window scope')
  assert.equal(storedAck(env, 'local', 'research'), null, 'nothing under the focused chat scope')
  await click(ackLine(pane).querySelector('button[data-copy-close]'))
  assert.deepEqual(env.fake.clipboard, ['hermes -p default swarm-board close sw1'], 'the close command names the serving profile')

  env.fake.focusedSessionOwner.set(null)
  assert.equal(urgencyCues(await chipOf(env)), 0, 'refocusing the same Board keeps it acknowledged')
  env.fake.focusedSessionOwner.set({ connectionId: 'local', profile: 'research' })
  env.fake.profile.set('work')
  assert.equal(said(await chipOf(env)), COPY.en.chipStall, 'another window profile does not see it')
})

test('Desktop 1.0.3+: the mark and the close command follow the chat owner, else the gateway profile', async () => {
  const env = await setup({ swarms: [stalled()] })
  // An untagged chat stamps another profile, but with no resolved owner ctx.rest goes to the gateway.
  env.fake.gatewayProfile.set('default')
  env.fake.profile.set('newsanalyst')
  const pane = await openSwarm(env)
  await click(ackButton(pane))
  assert.equal(storedAck(env, '', 'default'), servedEpisode(env), 'stored under the gateway scope')
  assert.equal(storedAck(env, '', 'newsanalyst'), null, 'nothing under the chat stamp')
  await click(ackLine(pane).querySelector('button[data-copy-close]'))
  assert.deepEqual(env.fake.clipboard, ['hermes -p default swarm-board close sw1'], 'the close command names the serving profile')

  env.fake.profile.set('default')
  assert.equal(urgencyCues(await chipOf(env)), 0, 'refocusing the same Board keeps it acknowledged')
  env.fake.focusedSessionOwner.set({ connectionId: 'c1', profile: 'research' })
  assert.equal(said(await chipOf(env)), COPY.en.chipStall, 'a resolved owner routes elsewhere and does not see it')
  env.fake.focusedSessionOwner.set({ connectionId: null, profile: '' })
  assert.equal(urgencyCues(await chipOf(env)), 0, 'an owner with empty halves falls back to the window scope')
  env.fake.gatewayProfile.set('work')
  assert.equal(said(await chipOf(env)), COPY.en.chipStall, 'another gateway profile under the same chat does not see it')
})

test('Desktop 1.0.3+: a gateway profile switch alone resets the pane to the new scope', async () => {
  const env = await setup({ swarms: [stalled()] })
  const pane = await openSwarm(env)
  const healthReads = () => env.paths().filter((p) => p === '/health').length
  const before = healthReads()
  await act(async () => env.fake.gatewayProfile.set('work'))
  await env.tick()
  assert.equal(healthReads() - before, 1, 'one fresh /health read for the new scope')
  assert.equal(ackButton(pane), null, 'the old Swarm view is gone')
})

test('a new Stall episode brings back the alert and the chip; Undo does the same at once', async () => {
  const env = await setup({ swarms: [stalled()] })
  const pane = await openSwarm(env)
  await click(ackButton(pane))

  env.backend.setStall('sw1', { last_activity_at: 1_800_000_200 })
  await env.tick()
  assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, 'new activity: alert back')
  assert.equal(absent(pane, '[data-stall-acknowledged]'), true, 'new activity: line gone')
  assert.equal(said(await chipOf(env)), COPY.en.chipStall, 'new activity: chip back')

  await click(ackButton(pane))
  env.backend.setStall('sw1', { reason: 'not_dispatched' })
  await env.tick()
  assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, 'changed cause: alert back')

  await click(ackButton(pane))
  env.backend.setStall('sw1', { stalled: false })
  await env.tick()
  assert.equal(absent(pane, '[data-stall-banner]') && absent(pane, '[data-stall-acknowledged]'), true, 'recovered: nothing')
  env.backend.setStall('sw1', { stalled: true, last_activity_at: 1_800_000_300 })
  await env.tick()
  assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, 'a later Stall: alert back')

  await click(ackButton(pane))
  await click(ackLine(pane).querySelector('button[data-stall-undo]'))
  assert.equal(pane.querySelector('[data-stall-banner]') !== null, true, 'Undo: alert back at once')
  assert.equal(said(await chipOf(env)), COPY.en.chipStall, 'Undo: chip back')
})

test('Acknowledge never hides a Member that needs attention, Needs you, or another urgent Swarm', async () => {
  const attention = await setup({
    swarms: [
      stalled({
        members: [lead(), member('impl-1', { run_state: 'stopped', status: 'needs_attention', reason: 'stopped_with_handoff', next_actor: 'coordinator' })],
        stall: stall({ reason: 'stopped_with_handoff' }),
      }),
    ],
  })
  const pane = await openSwarm(attention)
  await click(ackButton(pane))
  assert.equal(said(await chipOf(attention)), COPY.en.chipMember, 'Member attention keeps the chip')
  assert.equal(pane.querySelector('[data-attention-line="lead"][data-member="impl-1"]') !== null, true, 'Member line stays')
  await backToList(attention, pane)
  assert.equal(listCues(pane, 'sw1'), 1, 'Member attention keeps the list cue')
  await cleanup()

  for (const [language, copy] of Object.entries(COPY)) {
    const needsYou = await setup({ language, swarms: [stalled({ stall: stall({ reason: 'no_activity', needs_you: true }) })] })
    const youPane = await openSwarm(needsYou)
    assert.equal(youPane.querySelector('[data-stall-banner]') !== null, true, `${language}: needs_you alert`)
    assert.equal(absent(youPane, 'button[data-stall-acknowledge]'), true, `${language}: no Acknowledge with needs_you`)
    assert.equal(said(await chipOf(needsYou)), copy.chipYou, `${language}: chip says Needs you`)
    await cleanup()
  }

  const two = await setup({ swarms: [stalled(), stalled({ id: 'sw2', title: 'Docs' })] })
  const first = await openSwarm(two)
  await click(ackButton(first))
  const chip = await chipOf(two)
  assert.equal(said(chip), COPY.en.chipStall, 'a second urgent Swarm keeps the chip')
  await backToList(two, first)
  assert.deepEqual([listCues(first, 'sw1'), listCues(first, 'sw2')], [0, 1], 'only the acknowledged Swarm is quiet')
  await click(chip)
  await two.tick()
  assert.equal(two.fake.lastWorkspace() !== undefined, true, 'the chip still opens the pane')
})

test('unchanged polls keep the acknowledgement, and the read mark still works', async () => {
  const env = await setup({ swarms: [stalled({ posts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] })] })
  const pane = await openSwarm(env)
  env.ctx.storage.set(readMarkKey(), 1)
  await click(ackButton(pane))
  const rev = env.backend.swarm('sw1').rev
  for (let i = 0; i < 3; i += 1) await env.tick()
  assert.equal(env.backend.swarm('sw1').rev, rev, 'only unchanged answers came back')
  assert.equal(ackLine(pane) !== null, true, 'still acknowledged after unchanged polls')

  await click(pane.querySelector('[data-tab="board"]'))
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 3, 'the read mark moves as before')
  await click(pane.querySelector('[data-tab="overview"]'))
  assert.equal(ackLine(pane) !== null, true, 'the read mark leaves the acknowledgement alone')
  assert.equal(env.calls.every((c) => !c.opts?.method || c.opts.method === 'GET'), true, 'only GET requests')
})
