// The status chip carries the number of open Decisions, with one waiting Swarm the same one that its
// Decisions tab shows, and the tab lists open Decisions by their number.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, cleanup, click, fakeBackend, loadFakeSdk, makeCtx, member, mount, setup, textOf } from './harness.mjs'
import { decision, openDecisions, serveDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

// A plugin copy imported with `?portal=true|false` runs on a host whose `usePortalShell` answers that.
const FAKE_SDK = new URL('./fake-sdk.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const portal = /[?&]portal=(true|false)$/.exec(context.parentURL ?? '')?.[1]
    if (specifier !== '@hermes/plugin-sdk' || !portal) return nextResolve(specifier, context)
    const source = `export * from ${JSON.stringify(FAKE_SDK)}; export const usePortalShell = () => ${portal}`
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})

const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const ship = (id, title) => ({ id, title, members: [member('coordinator', { role: 'coordinator' }), member('impl-1')], posts: [{ text: 'hi' }] })

async function mountChip(env) {
  const chip = await mount(env.contribution('statusBar.right').render())
  await env.tick()
  return () => chip.querySelector('button')
}

/** What a screen reader gets from `control`: its name without the hidden parts, then its tooltip. */
function spoken(control) {
  const copy = control.cloneNode(true)
  for (const el of copy.querySelectorAll('[aria-hidden="true"]')) el.remove()
  return [textOf(copy), control.getAttribute('title')]
}

const tabCount = (pane) => textOf(pane.querySelector('[data-tab="decisions"] [data-tab-count]')) || null
const chipCount = (control) => /\((\d+)\)$/.exec(textOf(control))?.[1] ?? null
const order = (pane, scope = '[data-decisions-scroll] > ul') =>
  [...pane.querySelectorAll(`${scope} [data-decision]`)].map((el) => Number(el.getAttribute('data-decision')))
const press = (pane, n, name) => click(pane.querySelector(`[data-decision="${n}"] [data-decision-control="${name}"]`))
const send = (pane) => click(pane.querySelector('[data-decisions-bar="send"]'))

for (const portal of [true, false]) {
  test(`the chip shows the number in ${portal ? 'the redesign' : 'classic'}, in both languages, and a screen reader hears it once`, async () => {
    for (const [language, call, one, many] of [
      ['en', 'Your call', '1 decision in Ship', (n) => `${n} decisions in Ship`],
      ['pt-BR', 'Sua decisão', '1 decisão em Ship', (n) => `${n} decisões em Ship`],
    ]) {
      const { fake } = await loadFakeSdk()
      fake.reset()
      const backend = fakeBackend({ language, swarms: [ship('sw1', 'Ship')] })
      const env = makeCtx(backend)
      ;(await import(`${pathToFileURL(PLUGIN_PATH).href}?portal=${portal}`)).default.register(env.ctx)
      const { summary } = backend
      let open = 0
      backend.summary = (swarm) => ({ ...summary(swarm), open_decisions: open })
      const chip = await mountChip(env)
      for (const n of [1, 9, 10, 50]) {
        open = n
        backend.swarm('sw1').rev += 1
        await env.tick()
        assert.equal(textOf(chip()), `${call} (${n})`, `${language}: visible text`)
        assert.deepEqual(spoken(chip()), [call, n === 1 ? one : many(n)], `${language}: name, then tooltip`)
        // Classic's bar squeezes its items; the redesign's never does, and there the chip has no style of its own.
        if (!portal) assert.equal(chip().style.whiteSpace, 'nowrap', `${language}: one line in a crowded bar`)
      }
      open = 0
      backend.swarm('sw1').rev += 1
      await env.tick()
      assert.equal(absent(chip(), '[data-your-call]'), true, `${language}: no cue at 0`)
      assert.equal(chip().hasAttribute('title'), false, `${language}: no tooltip at 0`)
      await cleanup()
      env.unload()
    }
  })
}

test('the chip and the tab show the same number after an answer, a request for context, a withdrawal, a revision and a new Decision', async () => {
  const { env, api, pane } = await openDecisions(range(5))
  const chip = await mountChip(env)
  const both = () => [chipCount(chip()), tabCount(pane)]
  assert.deepEqual(both(), ['5', '5'])

  await press(pane, 2, 'agree')
  assert.deepEqual(both(), ['5', '5'], 'a choice that was not sent is still open')
  await send(pane)
  assert.deepEqual(both(), ['4', '4'], 'answered, before the Swarm list is read again')
  await env.tick()
  assert.deepEqual(both(), ['4', '4'], 'answered')

  await press(pane, 3, 'context')
  await click(pane.querySelector('[data-decision="3"] input[value="today"]'))
  await press(pane, 3, 'context-send')
  assert.deepEqual(both(), ['3', '3'], 'D3 waits for context, before the Swarm list is read again')
  await env.tick()
  assert.deepEqual(both(), ['3', '3'], 'D3 waits for context')

  api.withdraw(4)
  await env.tick()
  assert.deepEqual(both(), ['2', '2'], 'withdrawn')
  api.revise(3)
  await env.tick()
  assert.deepEqual(both(), ['3', '3'], 'the revision hands D3 back')
  api.add(decision(6))
  await env.tick()
  assert.deepEqual(both(), ['4', '4'], 'a new Decision')
})

test('the number follows the Swarm while the pane is on another tab', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  const chip = await mountChip(env)
  await click(pane.querySelector('[data-tab="overview"]'))
  api.add(decision(3))
  await env.tick()
  assert.deepEqual([chipCount(chip()), tabCount(pane)], ['3', '3'])
  api.withdraw(1)
  await env.tick()
  assert.deepEqual([chipCount(chip()), tabCount(pane)], ['2', '2'])
})

test('with two Swarms the number is their sum, and the last answer in one leaves that of the other', async () => {
  const env = await setup({ swarms: [ship('sw1', 'Ship'), ship('sw2', 'Dock')] })
  env.fake.composerSessions = new Set(['lead-session'])
  serveDecisions(env.backend, 'sw1', [decision(1)])
  serveDecisions(env.backend, 'sw2', range(3))
  const pane = await showDecisions(env)
  const chip = await mountChip(env)
  assert.equal(textOf(chip()), 'Your call (4)')
  assert.equal(chip().getAttribute('title'), '4 decisions in 2 Swarms:\n1 decision in Ship\n3 decisions in Dock')

  // The last answer in Ship moves the chip on to Dock at once, and a click opens what it counts.
  await press(pane, 1, 'agree')
  await send(pane)
  assert.equal(textOf(chip()), 'Your call (3)')
  assert.equal(chip().getAttribute('title'), '3 decisions in Dock')
  await click(chip())
  await env.tick()
  assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Dock')
  assert.equal(tabCount(pane), '3')
})

test('answering the last Decision of a Swarm that waited only for it never flashes Needs attention', async () => {
  const stall = { stalled: true, reason: 'awaiting_decision', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1, next_actor: 'operator', needs_you: false }
  const { env, pane } = await openDecisions([decision(1)], { stall })
  const chip = await mountChip(env)
  assert.equal(textOf(chip()), 'Your call (1)')
  await press(pane, 1, 'agree')
  await send(pane)
  assert.equal(textOf(chip()), 'Swarm: 1 running', 'before the Swarm list is read again')
})

test('open Decisions are listed by number, whatever they block and whenever they were asked', async () => {
  const { env, api, pane } = await openDecisions([
    decision(1, { blocks: 'nothing' }),
    decision(2),
    decision(10),
    decision(3, { blocks: 'the release', created_at: 1_800_000_900 }),
    decision(4),
  ])
  assert.deepEqual(order(pane), [1, 2, 3, 4, 10])

  api.revise(2, { blocks: 'the docs', updated_at: 1_800_000_950 })
  await env.tick()
  assert.deepEqual(order(pane), [1, 2, 3, 4, 10], 'a revision moves no card')
  api.add(decision(11, { blocks: 'everything' }))
  await env.tick()
  assert.deepEqual(order(pane), [1, 2, 3, 4, 10, 11], 'a later one goes last')

  await press(pane, 4, 'agree')
  await press(pane, 1, 'choose')
  assert.deepEqual(order(pane), [1, 2, 3, 4, 10, 11], 'while choosing')
  await press(pane, 1, 'cancel')
  await send(pane)
  await env.tick()
  assert.deepEqual(order(pane), [1, 2, 3, 10, 11], 'after an answer')
})

test('the Answered and Withdrawn groups keep the newest first', async () => {
  const answered = (n, at) => decision(n, { status: 'answered', answered_at: at, answer: { choice: 'A', followed_recommendation: true, note: null }, answer_seq: 9, lead_read: true })
  const withdrawn = (n, at) => decision(n, { status: 'withdrawn', withdrawn_at: at, withdraw_reason: 'Old' })
  const { pane } = await openDecisions([answered(1, 300), answered(2, 500), answered(3, 400), withdrawn(4, 200), withdrawn(5, 100), decision(6)])
  for (const [group, expected] of [
    ['answered', [2, 3, 1]],
    ['withdrawn', [4, 5]],
  ]) {
    const scope = `[data-decisions-group="${group}"]`
    if (!order(pane, scope).length) await click(pane.querySelector(`${scope} button`))
    assert.deepEqual(order(pane, scope), expected, group)
  }
})
