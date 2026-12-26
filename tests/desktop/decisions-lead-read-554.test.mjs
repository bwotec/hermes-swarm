// What the tab says about the message to the Lead. The host's `composer.submit` answers true for
// a chat that is still loading and drops the text, so the tab only claims what it knows: the answers are
// saved, the message was handed over, and (from `lead_read`) that the Lead read them.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, makeCtx, settle, textOf } from './harness.mjs'
import { decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const LEAD = 'lead-session'
const AGAIN = 'Send the message again'
const OPEN = 'Open the Lead chat'
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const buttonsOf = (pane) => [...pane.querySelectorAll('[data-decisions-status] button')].map(textOf)
const agree = (pane, n) => click(pane.querySelector(`[data-decision="${n}"] [data-decision-control="agree"]`))
const sessions = (list) => list.map((s) => s.sessionId)
const later = () => {
  const gate = {}
  gate.promise = new Promise((resolve, reject) => Object.assign(gate, { resolve, reject }))
  return gate
}
async function chosen(numbers, options) {
  const opened = await openDecisions([1, 2, 3].map((n) => decision(n)), options)
  for (const n of numbers) await agree(opened.pane, n)
  return opened
}
/** Settle `gate` as the host would, and let the pane see it. */
async function finish(settleGate) {
  await act(async () => settleGate())
  await settle()
}

test('a slow Lead chat gets the message only once the host says it is loaded', async () => {
  const { env, pane } = await chosen([1], { leadChat: false })
  const opening = later()
  env.fake.onOpenSession = (id) => {
    env.fake.composerSessions.add(id) // the composer shows at once, but the chat still loads
    env.fake.composerLoading.add(id)
    return opening.promise
  }
  await click(bar(pane, 'send'))
  assert.equal(env.fake.openedSessions[0].options?.awaitHydration, true)
  assert.equal(env.fake.openedSessions[0].options?.expectHistory, true)
  await env.advance(6000)
  assert.match(status(pane), /1 answer saved: D1\. Opening the Lead chat/)
  assert.equal(env.fake.submitAttempts.length, 1, 'nothing is offered to a chat that is loading')
  await finish(() => {
    env.fake.composerLoading.clear()
    opening.resolve()
  })
  assert.deepEqual(sessions(env.fake.submits), [LEAD])
  assert.match(status(pane), /handed to the Lead chat/)
  await env.advance(60_000)
  assert.equal(env.fake.submits.length, 1, 'and never again by itself')
})

test('a Lead chat that never finishes opening: the wait ends, and a late answer sends nothing', async () => {
  const { env, pane } = await chosen([1], { leadChat: false })
  const opening = later()
  env.fake.onOpenSession = () => opening.promise
  await click(bar(pane, 'send'))
  await env.advance(20_000)
  assert.match(status(pane), /Opening the Lead chat/, 'the host has 20 s to say so itself')
  await env.advance(10_000)
  assert.match(status(pane), /1 answer saved: D1\. The Lead reads them on its next turn/)
  assert.deepEqual(buttonsOf(pane), [OPEN])
  await finish(() => {
    env.fake.composerSessions.add(LEAD)
    opening.resolve()
  })
  await env.advance(30_000)
  assert.equal(env.fake.submits.length, 0)
})

test('a Lead chat that fails to open is not written to, even when it is on screen', async () => {
  const { env, pane } = await chosen([1], { leadChat: false })
  env.fake.onOpenSession = (id) => {
    env.fake.composerSessions.add(id)
    env.fake.composerLoading.add(id)
    throw new Error("Timed out loading default's session history.")
  }
  await click(bar(pane, 'send'))
  assert.match(status(pane), /1 answer saved: D1\. The Lead reads them on its next turn/)
  await env.advance(60_000)
  assert.equal(env.fake.submitAttempts.length, 1, 'only the first offer, before the chat was opened')
  assert.deepEqual(buttonsOf(pane), [OPEN])
})

test('a message lost by a visible chat that was loading: nothing claims it arrived, and one click sends it again', async () => {
  for (const [language, handed, twice, again] of [
    ['en', /^2 answers saved: D1, D2\. The message was handed to the Lead chat\. The Lead has not read them yet\./, /handed to the Lead chat 2 times/, AGAIN],
    ['pt-BR', /^2 respostas salvas: D1, D2\. A mensagem foi passada para o chat do Lead\. O Lead ainda não leu\./, /passada para o chat do Lead 2 vezes/, 'Mandar a mensagem de novo'],
  ]) {
    const { env, pane } = await chosen([1, 2], { language })
    env.fake.composerLoading.add(LEAD)
    await click(bar(pane, 'send'))
    assert.equal(env.fake.submits.length, 0)
    assert.match(status(pane), handed, language)
    assert.deepEqual(buttonsOf(pane), [again])
    env.fake.composerLoading.clear()
    await env.advance(60_000)
    assert.equal(env.fake.submitAttempts.length, 1, `${language}: never sent again by itself`)
    await click(button(pane, again))
    assert.deepEqual(sessions(env.fake.submits), [LEAD])
    assert.equal(env.fake.submits[0].text, env.fake.submitAttempts[0].text, `${language}: the same message`)
    assert.match(status(pane), twice, `${language}: the click shows`)
    assert.deepEqual(buttonsOf(pane), [again], `${language}: until the Lead reads`)
    assert.deepEqual([env.fake.openedSessions, env.fake.composerInserts], [[], []], `${language}: no draft and no other chat is touched`)
    await cleanup()
    env.unload()
  }
})

test('once the Lead read the answers the tab says so and the button goes', async () => {
  for (const [language, read] of [
    ['en', '2 answers saved: D1, D2. The Lead read them.'],
    ['pt-BR', '2 respostas salvas: D1, D2. O Lead leu.'],
  ]) {
    const { env, api, pane } = await chosen([1, 2], { language })
    await click(bar(pane, 'send'))
    await env.tick()
    assert.equal(buttonsOf(pane).length, 1, `${language}: a poll alone changes nothing`)
    api.leadReads()
    await env.tick()
    assert.equal(status(pane), read)
    assert.deepEqual(buttonsOf(pane), [])
    await agree(pane, 3)
    assert.equal(status(pane), '', `${language}: the next choice clears it`)
    await cleanup()
    env.unload()
  }
})

test('a Lead that reads while its chat is still opening gets no message', async () => {
  const { env, api, pane } = await chosen([1], { leadChat: false })
  const opening = later()
  env.fake.onOpenSession = () => opening.promise
  await click(bar(pane, 'send'))
  api.leadReads()
  await env.tick()
  assert.equal(status(pane), '1 answer saved: D1. The Lead read it.')
  await finish(() => {
    env.fake.composerSessions.add(LEAD)
    opening.resolve()
  })
  await env.advance(30_000)
  assert.equal(env.fake.submits.length, 0)
})

test('the button stays while the next choice is made and after a pane reload, until the Lead reads', async () => {
  const { env, api, pane } = await chosen([1])
  await click(bar(pane, 'send'))
  await agree(pane, 2)
  assert.deepEqual(buttonsOf(pane), [AGAIN])
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), fake: env.fake, backend: env.backend }
  next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  const again = await showDecisions(next)
  assert.equal(status(again), `1 answer saved: D1. The Lead has not read it yet. ${AGAIN}`)
  assert.equal(env.fake.submits.length, 1, 'a reload sends nothing')
  await click(button(again, AGAIN))
  assert.deepEqual(env.fake.submits.map((s) => s.text), [env.fake.submits[0].text, env.fake.submits[0].text])
  api.leadReads()
  await next.tick()
  assert.deepEqual(buttonsOf(again), [])
})

test('a closed Swarm offers no message to its Lead', async () => {
  const { env, api, pane } = await chosen([1])
  await click(bar(pane, 'send'))
  assert.deepEqual(buttonsOf(pane), [AGAIN])
  api.withdraw(2, 'Swarm closed')
  api.withdraw(3, 'Swarm closed')
  env.backend.swarm('sw1').state = 'closed'
  await env.tick()
  assert.deepEqual(buttonsOf(pane), [])
})

for (const [what, leave] of [
  ['profile', (fake, away) => fake.profile.set(away ? 'work' : 'default')],
  ['connection', (fake, away) => fake.connectionId.set(away ? 'remote-1' : null)],
]) {
  test(`leaving the ${what} stops the message at once, and coming back does not deliver it`, async () => {
    for (const opened of [true, false]) {
      const { env, pane } = await chosen([1], { leadChat: false })
      const opening = later()
      if (!opened) env.fake.onOpenSession = () => opening.promise
      await click(bar(pane, 'send'))
      const waiting = () => env.liveTimeouts().filter((timer) => timer.ms >= 500).length
      assert.equal(waiting(), 1)
      await act(async () => leave(env.fake, true))
      assert.equal(waiting(), 0, 'no timer is left for it')
      await act(async () => leave(env.fake, false))
      env.fake.composerSessions.add(LEAD)
      await finish(() => opening.resolve())
      await env.advance(60_000)
      assert.equal(env.fake.submits.length, 0, `chat ${opened ? 'opened' : 'opening'}`)

      await env.tick()
      await env.tick()
      await click(pane.querySelector('[data-tab="decisions"]'))
      assert.match(status(pane), /^1 answer saved: D1\. The Lead reads them on its next turn/)
      await click(button(pane, OPEN))
      assert.deepEqual(sessions(env.fake.submits), [LEAD], 'the button still sends it')
      await cleanup()
      env.unload()
    }
  })
}
