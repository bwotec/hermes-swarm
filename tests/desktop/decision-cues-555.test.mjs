// Your call: the cues for open Decisions in the Swarm list, the Overview and the status chip, kept
// apart from Needs you, plus the text of the Stall reason `awaiting_decision`.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, React, absent, button, cleanup, click, member, mount, openPane, setup, textOf } from './harness.mjs'

const { TABS } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const shippedTabs = [...TABS]

/** Offer a stand-in Decisions tab, or no Decisions tab at all, whatever TABS ships. */
function offerDecisionsTab(offered) {
  const others = shippedTabs.filter((entry) => entry.id !== 'decisions')
  const standIn = {
    id: 'decisions',
    label: 'tab.board',
    view: () => React.createElement('div', { 'data-stand-in-decisions': '' }),
    scrolls: false,
    shown: true,
  }
  TABS.splice(0, TABS.length, ...others.slice(0, 2), ...(offered ? [standIn] : []), ...others.slice(2))
}

afterEach(async () => {
  await cleanup()
  TABS.splice(0, TABS.length, ...shippedTabs)
})

const COPY = {
  en: {
    call: 'Your call',
    needsYou: 'Needs you',
    row: { 1: '1 decision waiting for your answer', 3: '3 decisions waiting for your answer' },
    rowShown: { 1: '1 decision', 3: '3 decisions' },
    line: { 1: 'Your call: 1 decision waits for your answer', 3: 'Your call: 3 decisions wait for your answer' },
    link: { 1: '1 decision waits for your answer', 3: '3 decisions wait for your answer' },
    chipTitle: { 1: '1 decision in Ship', 3: '3 decisions in Ship' },
    reason: 'The Lead is waiting for your decision before the next step.',
  },
  'pt-BR': {
    call: 'Sua decisão',
    needsYou: 'Precisa de você',
    row: { 1: '1 decisão à espera da sua resposta', 3: '3 decisões à espera da sua resposta' },
    rowShown: { 1: '1 decisão', 3: '3 decisões' },
    line: { 1: 'Sua decisão: 1 decisão espera a sua resposta', 3: 'Sua decisão: 3 decisões esperam a sua resposta' },
    link: { 1: '1 decisão espera a sua resposta', 3: '3 decisões esperam a sua resposta' },
    chipTitle: { 1: '1 decisão em Ship', 3: '3 decisões em Ship' },
    reason: 'O Lead espera a sua decisão para dar o próximo passo.',
  },
}
const LANGUAGES = Object.entries(COPY)
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'

const needsYouStall = {
  stalled: true,
  reason: 'stopped_with_handoff',
  idle_seconds: 900,
  threshold_seconds: 600,
  last_activity_at: 1,
  next_actor: 'coordinator',
  needs_you: true,
}
const awaitingStall = { ...needsYouStall, reason: 'awaiting_decision', next_actor: 'operator', needs_you: false }

/** Swarms whose API payloads carry `open_decisions` only where `counts` names the Swarm. */
async function setupCounts(counts, { language = 'en', swarms = [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] } = {}) {
  const env = await setup({ language, swarms })
  const withCount = (payload, id) => {
    delete payload.open_decisions
    return Object.hasOwn(counts, id) ? { ...payload, open_decisions: counts[id] } : payload
  }
  const { summary, detail } = env.backend
  env.backend.summary = (swarm) => withCount(summary(swarm), swarm.id)
  env.backend.detail = (swarm, query) => withCount(detail(swarm, query), swarm.id)
  env.setCount = (id, n) => {
    counts[id] = n
    env.backend.swarm(id).rev += 1
  }
  return env
}

const rowOf = (pane, id = 'sw1') => pane.querySelector(`[data-swarm-row="${id}"]`)
const decisionLine = (pane) => pane.querySelector('[data-attention-line="decisions"]')
const selectedTab = (pane) => pane.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab') ?? null

async function mountChip(env) {
  const chip = await mount(env.contribution('statusBar.right').render())
  await env.tick()
  return chip
}

async function openOverview(env) {
  const pane = await openPane(env)
  await click(rowOf(pane))
  await env.tick()
  return pane
}

/** Click the status chip and mount the pane it opened. */
async function openFromChip(env) {
  const chip = await mountChip(env)
  await click(chip.querySelector('button'))
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  return pane
}

const assertNoDecisionCue = (root, label) =>
  assert.equal(absent(root, '[data-your-call], [data-row-decisions], [data-attention-line="decisions"]'), true, label)

test('a Swarm list row shows how many Decisions are open, loud, singular for 1, and drops the count when none is left', async () => {
  for (const [language, copy] of LANGUAGES) {
    const env = await setupCounts({ sw1: 3 }, { language })
    const pane = await openPane(env)
    const chip = rowOf(pane).querySelector('[data-row-decisions]')
    assert.equal(textOf(chip), copy.row[3], `${language}: accessible text`)
    assert.equal(textOf(chip.firstElementChild), copy.rowShown[3], `${language}: visible text`)
    assert.equal(chip.lastElementChild.style.width, '1px', `${language}: the rest is for screen readers`)
    assert.equal(chip.style.background, ATTENTION, `${language}: solid attention fill, as Needs you has`)
    assert.equal(chip.style.whiteSpace, 'nowrap', `${language}: the count never wraps`)

    env.setCount('sw1', 1)
    await env.tick()
    assert.equal(textOf(rowOf(pane).querySelector('[data-row-decisions]')), copy.row[1], `${language}: singular`)

    env.setCount('sw1', 0)
    await env.tick()
    assertNoDecisionCue(pane, `${language}: nothing at 0`)
    await cleanup()
  }
})

test('a row with both cues shows Needs you and the Decision count', async () => {
  for (const [language, copy] of LANGUAGES) {
    const env = await setupCounts(
      { sw1: 3 },
      { language, swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], stall: needsYouStall }] },
    )
    const pane = await openPane(env)
    assert.equal(textOf(rowOf(pane).querySelector('[data-needs-you]')), copy.needsYou, language)
    assert.equal(textOf(rowOf(pane).querySelector('[data-row-decisions]')), copy.row[3], language)
    await cleanup()
  }
})

test('the Overview line counts the open Decisions and opens the Decisions tab', async () => {
  offerDecisionsTab(true)
  for (const [language, copy] of LANGUAGES) {
    const env = await setupCounts({ sw1: 3 }, { language })
    const pane = await openOverview(env)
    assert.equal(textOf(decisionLine(pane)), copy.line[3], language)
    assert.equal(decisionLine(pane).closest('section').getAttribute('aria-label'), copy.call, `${language}: section name`)

    env.setCount('sw1', 1)
    await env.tick()
    assert.equal(textOf(decisionLine(pane)), copy.line[1], `${language}: singular`)

    const link = button(decisionLine(pane), copy.link[1])
    assert.equal(link.style.color, 'inherit', `${language}: text ink, since the accent is under 4.5:1 on a dark card`)
    assert.equal(link.style.textDecoration, 'underline', `${language}: still reads as a link`)
    await click(link)
    assert.equal(selectedTab(pane), 'decisions', `${language}: tab opened`)
    assert.equal(absent(pane, '[data-stand-in-decisions]'), false, `${language}: tab view on screen`)
    await cleanup()
  }
})

test('the Overview line goes away once the last Decision is answered', async () => {
  const env = await setupCounts({ sw1: 1 })
  const pane = await openOverview(env)
  assert.equal(decisionLine(pane) !== null, true)
  env.setCount('sw1', 0)
  await env.tick()
  assertNoDecisionCue(pane, 'no line at 0')
})

test('the Overview line comes first and leaves the Needs you line as it was', async () => {
  const env = await setupCounts({ sw1: 2 }, { swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], stall: needsYouStall }] })
  const pane = await openOverview(env)
  const lines = [...pane.querySelectorAll('[data-attention-block] [data-attention-line]')]
  assert.deepEqual(
    lines.map((line) => line.getAttribute('data-attention-line')),
    ['decisions', 'needs_you'],
  )
  assert.equal(textOf(lines[1]), 'Needs you: nobody is running, and the next step needs your message to the Lead')
})

test('the status chip says Your call above Needs you and opens that Swarm on its Decisions tab', async () => {
  offerDecisionsTab(true)
  for (const [language, copy] of LANGUAGES) {
    const env = await setupCounts(
      { sw1: 3 },
      {
        language,
        swarms: [
          { id: 'sw0', title: 'Stuck', members: [member('impl-1')], stall: needsYouStall },
          { id: 'sw1', title: 'Ship', members: [member('impl-1')] },
        ],
      },
    )
    const chip = await mountChip(env)
    const control = chip.querySelector('button')
    assert.equal(textOf(control), `${copy.call} (3)`, `${language}: chip text`)
    assert.equal(control.getAttribute('title'), copy.chipTitle[3], `${language}: which Swarm and how many`)
    await cleanup()

    const pane = await openFromChip(env)
    assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Ship', `${language}: the Swarm with Decisions`)
    assert.equal(selectedTab(pane), 'decisions', `${language}: its Decisions tab`)
    await cleanup()
  }
})

test('a Swarm with both cues shows Your call on the chip, and Needs you again once nothing is open', async () => {
  const env = await setupCounts({ sw1: 1 }, { swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], stall: needsYouStall }] })
  const chip = await mountChip(env)
  assert.equal(textOf(chip.querySelector('button')), 'Your call (1)')
  assert.equal(chip.querySelector('button').getAttribute('title'), '1 decision in Ship')
  env.setCount('sw1', 0)
  await env.tick()
  assert.equal(textOf(chip.querySelector('button')), 'Needs you')
  assert.equal(chip.querySelector('button').getAttribute('title'), 'Ship: The Lead waits for a message')
})

test('without a Decisions tab, the chip opens the Swarm on its Overview and the Overview line stays there', async () => {
  offerDecisionsTab(false)
  const env = await setupCounts({ sw1: 3 })
  const pane = await openFromChip(env)
  assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Ship')
  assert.equal(selectedTab(pane), 'overview')
  await click(button(decisionLine(pane), '3 decisions wait for your answer'))
  assert.equal(selectedTab(pane), 'overview')
  assert.equal(decisionLine(pane) !== null, true)
})

test('an ended Lead keeps the Decision cues, because the next step is still the answer', async () => {
  const env = await setupCounts(
    { sw1: 1 },
    { swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], stall: needsYouStall, lead_ended: true }] },
  )
  const chip = await mountChip(env)
  assert.equal(textOf(chip.querySelector('button')), 'Your call (1)')
  const pane = await openPane(env)
  assert.equal(textOf(rowOf(pane).querySelector('[data-row-decisions]')), '1 decision waiting for your answer')
  assert.equal(absent(rowOf(pane), '[data-needs-you]'), true)
})

test('a Swarm that is no longer active shows no Decision cue', async () => {
  const env = await setupCounts({ sw1: 2 }, { swarms: [{ id: 'sw1', title: 'Ship', state: 'closed', members: [member('impl-1')] }] })
  const pane = await openPane(env)
  assertNoDecisionCue(pane, 'list row')
  await click(rowOf(pane))
  await env.tick()
  assertNoDecisionCue(pane, 'Overview')
})

test('the Stall reason awaiting_decision has its own text and is not Needs you', async () => {
  for (const [language, copy] of LANGUAGES) {
    const env = await setupCounts(
      { sw1: 1 },
      { language, swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], stall: awaitingStall }] },
    )
    const pane = await openPane(env)
    assert.equal(absent(rowOf(pane), '[data-needs-you]'), true, `${language}: row`)
    await click(rowOf(pane))
    await env.tick()
    const banner = pane.querySelector('[data-stall-banner]')
    assert.equal(textOf(banner.querySelector('[data-stall-reason]')), copy.reason, `${language}: reason text`)
    assert.equal(absent(banner, '[data-stall-next-step]'), true, `${language}: no advice for an unknown cause`)
    assert.equal(absent(pane, '[data-attention-line="needs_you"]'), true, `${language}: no Needs you line`)
    await cleanup()
  }
})

test('a row stalled only by an open Decision shows the count alone, and a Member that needs attention still shows', async () => {
  for (const [needsAttention, shown] of [
    [0, false],
    [1, true],
  ]) {
    const env = await setupCounts(
      { sw1: 1 },
      { swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], stall: awaitingStall }] },
    )
    const { summary } = env.backend
    env.backend.summary = (swarm) => ({ ...summary(swarm), needs_attention: needsAttention })
    const pane = await openPane(env)
    assert.equal(textOf(rowOf(pane).querySelector('[data-row-decisions]')), COPY.en.row[1], `${needsAttention}: count`)
    assert.equal(
      textOf(rowOf(pane)).includes('Needs attention'),
      shown,
      `${needsAttention} Members need attention: the badge`,
    )
    await cleanup()
  }
})

test('a payload without open_decisions, or with a value that is not a positive whole number, shows no cue', async () => {
  for (const counts of [{}, { sw1: null }, { sw1: 0 }, { sw1: -1 }, { sw1: 1.5 }, { sw1: '3' }]) {
    const label = JSON.stringify(counts)
    const env = await setupCounts(counts)
    const chip = await mountChip(env)
    assert.equal(textOf(chip.querySelector('button')), 'Swarm: 1 running', `${label}: chip`)
    const pane = await openPane(env)
    assertNoDecisionCue(pane, `${label}: list row`)
    await click(rowOf(pane))
    await env.tick()
    assertNoDecisionCue(pane, `${label}: Overview`)
    assert.equal(selectedTab(pane), 'overview', label)
    await cleanup()
  }
})
