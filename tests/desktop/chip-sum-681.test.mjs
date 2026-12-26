// The number beside Your call is the sum of the open Decisions of every active Swarm, and its
// tooltip names each Swarm that waits. One waiting Swarm opens on its Decisions tab, several open the list.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, mount, openPane, setup, textOf } from './harness.mjs'
import { decision, serveDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const swarm = (id, title, rest = {}) => ({
  id,
  title,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ text: 'hi' }],
  lead_session_id: `chat-${id}`,
  ...rest,
})
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))

/** Three active Swarms and a closed one, where `counts` gives the open Decisions of each. */
async function setupCounts(counts, language = 'en') {
  const env = await setup({
    language,
    swarms: [swarm('sw1', 'Ship'), swarm('sw2', 'Dock'), swarm('sw3', 'Crane'), swarm('sw4', 'Old pier', { state: 'closed' })],
  })
  const { summary } = env.backend
  env.backend.summary = (s) => ({ ...summary(s), open_decisions: counts[s.id] ?? 0 })
  env.setCount = (id, n) => {
    counts[id] = n
    env.backend.swarm(id).rev += 1
    return env.tick()
  }
  return env
}

async function mountChip(env) {
  const chip = await mount(env.contribution('statusBar.right').render())
  await env.tick()
  return () => chip.querySelector('button')
}

/** Click the chip and mount the pane that it opened. */
async function openFromChip(env, chip) {
  await click(chip())
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  return pane
}

const rowCounts = (pane) =>
  Object.fromEntries(
    [...pane.querySelectorAll('[data-swarm-row]')].map((row) => [
      row.getAttribute('data-swarm-row'),
      textOf(row.querySelector('[data-row-decisions]')?.firstElementChild) || null,
    ]),
  )
const selectedTab = (pane) => pane.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab') ?? null

const COPY = {
  en: {
    call: 'Your call',
    all: '6 decisions in 3 Swarms:\n1 decision in Ship\n3 decisions in Dock\n2 decisions in Crane',
    two: '4 decisions in 2 Swarms:\n1 decision in Ship\n3 decisions in Dock',
    one: '3 decisions in Dock',
  },
  'pt-BR': {
    call: 'Sua decisão',
    all: '6 decisões em 3 Swarms:\n1 decisão em Ship\n3 decisões em Dock\n2 decisões em Crane',
    two: '4 decisões em 2 Swarms:\n1 decisão em Ship\n3 decisões em Dock',
    one: '3 decisões em Dock',
  },
}

test('the number is the sum over every active Swarm, a closed one adds nothing, and the tooltip names each with its own', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const env = await setupCounts({ sw1: 1, sw2: 3, sw3: 2, sw4: 5 }, language)
    const chip = await mountChip(env)
    assert.equal(textOf(chip()), `${copy.call} (6)`, `${language}: the sum`)
    assert.equal(chip().getAttribute('title'), copy.all, `${language}: the tooltip says the sum in words, then each Swarm`)
    const [sum, ...each] = copy.all.split('\n')
    assert.equal(chip().getAttribute('aria-label'), `${copy.call}. ${sum} ${each.join('. ')}`, `${language}: the name says the same`)
    assert.equal(textOf(chip().querySelector('[aria-hidden="true"]')), '(6)', `${language}: the number alone is for the eye`)

    await env.setCount('sw3', 0)
    assert.equal(textOf(chip()), `${copy.call} (4)`, language)
    assert.equal(chip().getAttribute('title'), copy.two, `${language}: a Swarm that no longer waits is not named`)

    await env.setCount('sw1', 0)
    assert.equal(textOf(chip()), `${copy.call} (3)`, language)
    assert.equal(chip().getAttribute('title'), copy.one, `${language}: one Swarm alone, as before`)
    await cleanup()
  }
})

test('a Swarm without a title is named by its id', async () => {
  const env = await setupCounts({ sw1: 1, sw2: 1 })
  env.backend.swarm('sw2').title = ''
  const chip = await mountChip(env)
  assert.equal(chip().getAttribute('title'), '2 decisions in 2 Swarms:\n1 decision in Ship\n1 decision in sw2')
})

test('after a Send the sum falls at once, before the Swarm list is read again', async () => {
  const env = await setup({ swarms: [swarm('sw1', 'Ship'), swarm('sw2', 'Dock')] })
  env.fake.composerSessions = new Set(['chat-sw1', 'chat-sw2'])
  serveDecisions(env.backend, 'sw1', range(2))
  serveDecisions(env.backend, 'sw2', range(3))
  const pane = await showDecisions(env)
  const chip = await mountChip(env)
  assert.equal(textOf(chip()), 'Your call (5)')

  await click(pane.querySelector('[data-decision="1"] [data-decision-control="agree"]'))
  assert.equal(textOf(chip()), 'Your call (5)', 'a choice that was not sent is still open')
  await click(pane.querySelector('[data-decisions-bar="send"]'))
  assert.equal(textOf(chip()), 'Your call (4)')
  assert.equal(chip().getAttribute('title'), '4 decisions in 2 Swarms:\n1 decision in Ship\n3 decisions in Dock')
  await env.tick()
  assert.equal(textOf(chip()), 'Your call (4)', 'the same once the list is read')
})

test('with several waiting Swarms a click opens the list, where each row that waits shows its own number', async () => {
  const env = await setupCounts({ sw1: 1, sw2: 3 })
  const chip = await mountChip(env)
  const pane = await openFromChip(env, chip)
  assert.equal(absent(pane, '[data-list-heading]'), false, 'the list is on screen')
  assert.deepEqual(rowCounts(pane), { sw1: '1 decision', sw2: '3 decisions', sw3: null, sw4: null })
})

test('with several waiting Swarms a click leaves the open Swarm for the list, and the chat in focus does not take it back', async () => {
  const env = await setupCounts({ sw1: 1, sw2: 3 })
  env.fake.focusChat('chat-sw3')
  const pane = await openPane(env)
  const chip = await mountChip(env)
  assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Crane', 'the pane follows the chat')
  await click(chip())
  await env.tick()
  await env.tick()
  assert.equal(absent(pane, '[data-swarm-title]'), true)
  assert.equal(absent(pane, '[data-list-heading]'), false)
})

test('with one waiting Swarm a click opens its Decisions tab, whichever Swarm the pane shows', async () => {
  const env = await setupCounts({ sw2: 3, sw4: 5 })
  env.fake.focusChat('chat-sw1')
  const pane = await openPane(env)
  const chip = await mountChip(env)
  assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Ship')
  await click(chip())
  await env.tick()
  assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Dock')
  assert.equal(selectedTab(pane), 'decisions')
})

test('with no open Decision the chip says and does what it did', async () => {
  const env = await setupCounts({ sw4: 5 })
  const chip = await mountChip(env)
  assert.equal(textOf(chip()), 'Swarm: 3 running')
  assert.equal(chip().hasAttribute('title'), false)
  const pane = await openFromChip(env, chip)
  assert.equal(absent(pane, '[data-list-heading]'), false, 'several active Swarms and none that needs the operator: the list')
})
