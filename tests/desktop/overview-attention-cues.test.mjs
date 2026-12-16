// Neutral "Needs attention" vs loud "Needs you" cues across list, chip, and Plan threads.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, mount, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const COPY = {
  en: { attn: 'Needs attention', you: 'Needs you' },
  'pt-BR': { attn: 'Precisa de atenção', you: 'Precisa de você' },
}
const stallOf = (extra) => ({ stalled: true, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1, ...extra })
const attn = (extra) => member('m-1', { status: 'needs_attention', run_state: 'stopped', ...extra })
const threadPlan = { goal: 'Ship', threads: [{ title: 'Checkout', tasks: [{ title: 'Fix lock', owner: 'm-1' }] }] }

function assertLoud(el, label) {
  assert.equal(el !== null, true, `${label}: missing`)
  assert.equal(el.style.background, ATTENTION, `${label}: attention fill`)
  assert.equal(el.style.color, 'var(--ui-bg-chrome)', `${label}: surface ink`)
  assert.equal(el.style.fontWeight, '600', `${label}: bold`)
}

function assertNeutral(el, label) {
  assert.equal(el !== null, true, `${label}: missing`)
  assert.notEqual(el.style.background, ATTENTION, `${label}: no attention fill`)
  assert.equal(el.style.border.includes(ATTENTION) || el.style.borderColor === ATTENTION, true, `${label}: attention outline`)
}

function assertSurfaceCues(row, chip, kind, copy, label) {
  const isYou = kind === 'needs_you'
  const [wantSel, dropSel] = isYou ? ['[data-needs-you]', '[data-needs-attention]'] : ['[data-needs-attention]', '[data-needs-you]']
  const [text, check] = isYou ? [copy.you, assertLoud] : [copy.attn, assertNeutral]

  for (const [where, root] of [['row', row], ['chip', chip]]) {
    const cue = root.querySelector(wantSel)
    check(cue, `${label} ${where}`)
    assert.equal(textOf(cue), text, `${label} ${where} text`)
    assert.equal(absent(root, dropSel), true, `${label} ${where} omits opposite cue`)
  }
}

test('list row, chip, and Plan thread show neutral Needs attention vs loud Needs you in EN and pt-BR', async () => {
  const scenarios = [
    ['member attention', 'needs_attention', { members: [attn({ reason: 'stopped_with_handoff', next_actor: 'coordinator' })] }],
    ['stall member next_actor', 'needs_attention', {
      members: [attn({ reason: 'unanswered_question', next_actor: 'm-2' })],
      stall: stallOf({ reason: 'unanswered_question', next_actor: 'm-2', needs_you: false }),
    }],
    ['stall run_unconfirmed', 'needs_attention', {
      members: [attn({ run_state: 'running', reason: 'run_unconfirmed', next_actor: 'coordinator' })],
      stall: stallOf({ reason: 'run_unconfirmed', next_actor: 'coordinator', needs_you: false }),
    }],
    ['stall not_dispatched', 'needs_attention', {
      members: [attn({ reason: 'not_dispatched', next_actor: 'coordinator' })],
      stall: stallOf({ reason: 'not_dispatched', next_actor: 'coordinator', needs_you: false }),
    }],
    ['stall unknown', 'needs_attention', {
      members: [attn({ reason: 'unknown', next_actor: 'coordinator' })],
      stall: stallOf({ reason: 'unknown', next_actor: 'coordinator', needs_you: false }),
    }],
    ['stall needs_you true', 'needs_you', {
      members: [attn({ reason: 'stopped_with_handoff', next_actor: 'coordinator' })],
      stall: stallOf({ reason: 'stopped_with_handoff', next_actor: 'coordinator', needs_you: true }),
    }],
  ]

  for (const [language, copy] of Object.entries(COPY)) {
    for (const [name, kind, spec] of scenarios) {
      const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', plan: threadPlan, ...spec }] })
      const pane = await openPane(env)
      const chip = await mount(env.contribution('statusBar.right').render())
      const row = pane.querySelector('[data-swarm-row="sw1"]')
      assertSurfaceCues(row, chip, kind, copy, `${language}/${name}`)

      await click(row)
      await env.tick()
      const threadState = pane.querySelector('[data-thread-card="thread-0"] [data-thread-state="needs_attention"]')
      assertNeutral(threadState, `${language}/${name} thread state`)
      assert.equal(textOf(threadState), copy.attn, `${language}/${name} thread state text`)
      assert.equal(absent(pane, '[data-thread-state="needs_you"]'), true, `${language}/${name} thread never Needs you`)
      await cleanup()
    }
  }
})

test('identical Stall with needs_you false, omitted, or non-boolean vs true reads the API fact strictly', async () => {
  const members = [attn({ reason: 'stopped_with_handoff', evidence_seq: 1, next_actor: 'coordinator' })]
  for (const [label, needsYou, kind] of [
    ['false', false, 'needs_attention'],
    ['omitted', undefined, 'needs_attention'],
    ['truthy non-boolean', 1, 'needs_attention'],
    ['true', true, 'needs_you'],
  ]) {
    const stall = stallOf({ reason: 'stopped_with_handoff', next_actor: 'coordinator', evidence_seq: 1 })
    if (needsYou !== undefined) stall.needs_you = needsYou
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, runs: [], stall, posts: [{ text: 'handoff' }] }] })
    const pane = await openPane(env)
    const chip = await mount(env.contribution('statusBar.right').render())
    const row = pane.querySelector('[data-swarm-row="sw1"]')
    assertSurfaceCues(row, chip, kind, COPY.en, `api/${label}`)
    await click(row)
    await env.tick()
    assert.equal(pane.querySelector('[data-attention-line="needs_you"]') !== null, kind === 'needs_you', `api/${label}: Overview needs_you line`)
    await cleanup()
  }
})

test('with two urgent Swarms, chip shows Needs you and clicking opens the Swarm with needs_you true', async () => {
  const swarms = [
    { id: 'sw-attn', title: 'Attention only', members: [attn({ reason: 'stopped_with_handoff', next_actor: 'coordinator' })] },
    {
      id: 'sw-you',
      title: 'Waiting on you',
      members: [member('m-2', { status: 'queued', run_state: 'planned' })],
      stall: stallOf({ reason: 'no_activity', next_actor: 'coordinator', needs_you: true }),
    },
  ]
  for (const [language, copy] of Object.entries(COPY)) {
    const env = await setup({ language, swarms })
    const chip = await mount(env.contribution('statusBar.right').render())
    await env.tick()
    const chipCue = chip.querySelector('[data-needs-you]')
    assertLoud(chipCue, `${language} two-urgent chip`)
    assert.equal(textOf(chipCue), copy.you)
    assert.equal(absent(chip, '[data-needs-attention]'), true)

    await click(chip.querySelector('button'))
    const pane = await mount(env.fake.lastWorkspace().options.render())
    await env.tick()
    assert.equal(env.paths().some((p) => p.startsWith('/swarms/sw-you')), true, `${language}: opened sw-you`)
    assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Waiting on you', `${language}: title matches sw-you`)
    await cleanup()
  }
})

test('Plan thread state keeps the outlined cue only on an active Swarm and stays quiet on closed and abandoned Swarms', async () => {
  const members = [attn({ reason: 'stopped_with_handoff', next_actor: 'coordinator' })]
  for (const state of ['active', 'closed', 'abandoned']) {
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', state, plan: threadPlan, members }] })
    const pane = await openPane(env)
    await click(pane.querySelector('[data-swarm-row="sw1"]'))
    await env.tick()
    const el = pane.querySelector('[data-thread-card="thread-0"] [data-thread-state="needs_attention"]')
    assert.equal(el !== null, true, `${state}: thread state span rendered`)
    assert.equal(el.getAttribute('data-thread-state'), 'needs_attention', `${state}: data-thread-state stays needs_attention`)
    assert.equal(textOf(el), COPY.en.attn, `${state}: state text stays Needs attention`)
    assert.notEqual(el.style.background, ATTENTION, `${state}: never loud attention fill`)
    if (state === 'active') {
      assertNeutral(el, 'active thread state')
      const width = Number.parseFloat(el.style.borderWidth || el.style.border)
      assert.equal(Number.isFinite(width) && width > 0, true, 'active thread state border width > 0')
    } else {
      assert.equal(el.style.border === '' && el.style.borderWidth === '' && el.style.borderColor === '', true, `${state}: quiet style has no border`)
    }
    await cleanup()
  }
})
