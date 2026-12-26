// A message to the Lead chat never interrupts a running turn. It goes as it is only when the host shows that chat in
// focus and idle; every other time it goes as `/queue <text>`, which the host runs as the next turn. A chat that the
// host shows in focus but has not loaded yet would drop it, so the message waits for the load.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, settle, textOf } from './harness.mjs'
import { decision, openDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const LEAD = 'lead-session'
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const press = (pane, n, name) => click(card(pane, n).querySelector(`[data-decision-control="${name}"]`))
const mark = (pane, n, value) => click(card(pane, n).querySelector(`input[value="${value}"]`))
const bar = (pane, name) => click(pane.querySelector(`[data-decisions-bar="${name}"]`))
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const texts = (list) => list.map(({ text }) => text)
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}

const answer = async (pane, n) => {
  await press(pane, n, 'agree')
  await bar(pane, 'send')
}
const ask = async (pane, n, wish, note) => {
  await press(pane, n, 'context')
  await mark(pane, n, wish)
  if (note) await write(pane, n, note)
  await press(pane, n, 'context-send')
}
const refuse = async (pane, n, choice) => {
  await press(pane, n, 'refuse')
  await mark(pane, n, choice)
  await press(pane, n, 'refuse-send')
}
const check = async (pane, n) => {
  await bar(pane, 'check')
  await press(pane, n, 'check-mark')
  await bar(pane, 'check-send')
}

/** Every kind of message, and what the Lead reads in it. */
const KINDS = [
  ['answers', (pane) => answer(pane, 1), /I answered 1 decision: D1 → A/],
  ['a question about a card', (pane) => ask(pane, 1, 'question', 'Which one is faster?'), /question.*D1/],
  ['a request for context', (pane) => ask(pane, 1, 'today'), /more context on D1/],
  ['Refuse, other options', (pane) => refuse(pane, 1, 'options'), /D1/],
  ['Refuse, discard', (pane) => refuse(pane, 1, 'discard'), /D1/],
  ['a check', (pane) => check(pane, 1), /Check whether .*: D1\./],
]

test('while a turn runs in the Lead chat, no message interrupts it; each one is the next turn, once', async () => {
  for (const [kind, send, said] of KINDS) {
    const { env, pane } = await openDecisions(range(2))
    env.fake.startTurn(LEAD)
    await send(pane)
    assert.deepEqual([env.fake.interruptions, env.fake.submits], [[], []], `${kind}: the turn goes on`)
    assert.equal(env.fake.queued.length, 1, `${kind}: it waits`)
    env.fake.endTurn(LEAD)
    assert.equal(env.fake.submits.length, 1, `${kind}: it starts the next turn`)
    assert.match(env.fake.submits[0].text, said)
    assert.doesNotMatch(env.fake.submits[0].text, /\/queue/, `${kind}: the Lead reads no command`)
    env.fake.endTurn(LEAD)
    await env.advance(60_000)
    assert.equal(env.fake.submits.length, 1, `${kind}: once`)
    await cleanup()
    env.unload()
  }
})

test('sending a message again waits for the turn too', async () => {
  for (const [kind, send, again] of [
    ['answers', (pane) => answer(pane, 1), '[data-decisions-tell]'],
    ['a request', (pane) => ask(pane, 1, 'today'), '[data-decision="1"] [data-decision-control="context-again"]'],
    ['a check', (pane) => check(pane, 1), '[data-decisions-tell="checks"]'],
  ]) {
    const { env, pane } = await openDecisions(range(2))
    await send(pane)
    env.fake.startTurn(LEAD)
    await click(pane.querySelector(again))
    assert.deepEqual([env.fake.interruptions, env.fake.queued.length], [[], 1], kind)
    env.fake.endTurn(LEAD)
    assert.equal(env.fake.submits.length, 2, kind)
    assert.equal(env.fake.submits[1].text, env.fake.submits[0].text, `${kind}: the same message`)
    await cleanup()
    env.unload()
  }
})

test('with the Lead chat in focus and idle, the message goes at once and as it is', async () => {
  for (const [kind, send] of KINDS) {
    const { env, pane } = await openDecisions(range(2))
    await send(pane)
    assert.equal(env.fake.submits.length, 1, kind)
    assert.deepEqual(env.fake.submitAttempts, env.fake.submits, `${kind}: no command in what the chat gets`)
    await cleanup()
    env.unload()
  }
})

test('a chat that is not in focus, or a host that does not tell, gets the message as a queued one', async () => {
  const cases = {
    'another chat in focus': (fake) => fake.focusChat('someone-else'),
    'no chat in focus': (fake) => fake.focusChat(null),
    'the Lead chat was continued under another id': (fake) => fake.focusChat('lead-session-continued'),
    'no focusedStoredSessionId': (_, state) => { delete state.focusedStoredSessionId },
    'no focusedSessionId': (_, state) => { delete state.focusedSessionId },
    'no busyBySession': (_, state) => { delete state.busyBySession },
  }
  for (const [name, change] of Object.entries(cases)) {
    const { env, pane } = await openDecisions(range(2))
    const { host } = await import('./fake-sdk.mjs')
    change(env.fake, host.state)
    env.fake.turns.add(LEAD) // and in truth a turn runs there
    await answer(pane, 1)
    assert.deepEqual([env.fake.interruptions, env.fake.queued.length], [[], 1], name)
    env.fake.endTurn(LEAD)
    assert.match(env.fake.submits[0].text, /^I answered 1 decision: D1 → A/, name)
    await cleanup()
    env.unload()
    env.fake.reset()
  }
})

test('two messages sent during one turn both arrive, in order', async () => {
  const { env, pane } = await openDecisions(range(3))
  env.fake.startTurn(LEAD)
  await ask(pane, 1, 'question', 'Which one is faster?')
  await answer(pane, 2)
  assert.deepEqual([env.fake.interruptions, env.fake.queued.length], [[], 2])
  env.fake.endTurn(LEAD)
  env.fake.endTurn(LEAD)
  assert.deepEqual(texts(env.fake.submits).map((text) => text.match(/D\d/)[0]), ['D1', 'D2'])
})

/** The Lead chat is closed. It opens with its composer on screen while the host still loads it. */
async function opening(options) {
  const opened = await openDecisions(range(2), { ...options, leadChat: false })
  const { fake } = opened.env
  fake.onOpenSession = (id) => {
    fake.composerSessions.add(id)
    fake.composerLoading.add(id)
  }
  const loaded = () => {
    fake.composerLoading.clear()
    fake.focusChat(LEAD)
  }
  return { ...opened, fake, loaded }
}

test('a closed Lead chat: the message waits until the host has loaded it, then follows the same rule', async () => {
  for (const isBusy of [true, false]) {
    const { env, pane, fake, loaded } = await opening()
    if (isBusy) fake.turns.add(LEAD)
    await answer(pane, 1)
    assert.deepEqual(fake.openedSessions.map((s) => s.sessionId), [LEAD])
    await env.advance(3000)
    assert.equal(fake.submitAttempts.length, 1, 'nothing is offered to a chat that drops it')
    assert.match(status(pane), /^1 answer saved: D1\. Opening the Lead chat/, 'and the pane does not say that it was handed over')
    loaded()
    await env.advance(1000)
    assert.match(status(pane), /handed to the Lead chat/)
    assert.deepEqual([fake.interruptions, fake.queued.length, fake.submits.length], [[], isBusy ? 1 : 0, isBusy ? 0 : 1])
    if (isBusy) fake.endTurn(LEAD)
    else assert.equal(fake.submitAttempts.at(-1).text, fake.submits[0].text, 'an idle chat gets it as it is')
    await env.advance(60_000)
    assert.equal(fake.submits.length, 1, 'once')
    assert.match(fake.submits[0].text, /^I answered 1 decision: D1 → A/)
    await cleanup()
    env.unload()
  }
})

test('a second Send while the Lead chat loads: one message, with both answers, once the chat is loaded', async () => {
  for (const isBusy of [true, false]) {
    const { env, pane, fake, loaded } = await opening()
    if (isBusy) fake.turns.add(LEAD)
    await answer(pane, 1)
    await env.advance(2000)
    await answer(pane, 2)
    assert.match(status(pane), /^2 answers saved: D1, D2\. Opening the Lead chat/, 'nothing is handed over yet')
    await env.advance(1000)
    loaded()
    await env.advance(1000)
    assert.match(status(pane), /handed to the Lead chat\./)
    if (isBusy) fake.endTurn(LEAD)
    await env.advance(60_000)
    assert.equal(fake.submits.length, 1, 'once')
    assert.match(fake.submits[0].text, /^I answered 2 decisions: D1 → A, D2 → A/)
    assert.equal(fake.openedSessions.length, 1, 'a chat that is loading is not opened again')
    await cleanup()
    env.unload()
  }
})

test('a question and answers sent while the Lead chat loads both arrive', async () => {
  const { env, pane, fake, loaded } = await opening()
  fake.turns.add(LEAD)
  await ask(pane, 1, 'question', 'Which one is faster?')
  await env.advance(1000)
  await answer(pane, 2)
  await env.advance(1000)
  assert.deepEqual([fake.submitAttempts.length, fake.queued.length], [1, 0], 'nothing is offered to a chat that drops it')
  loaded()
  await env.advance(1000)
  assert.deepEqual([fake.interruptions, fake.queued.length], [[], 2])
  fake.endTurn(LEAD)
  fake.endTurn(LEAD)
  await env.advance(60_000)
  assert.deepEqual(texts(fake.submits).map((text) => text.match(/D\d/)[0]).sort(), ['D1', 'D2'])
})

test('a Lead chat that loads slowly still gets the message, once', async () => {
  for (const ms of [8000, 20_000]) {
    const { env, pane, fake, loaded } = await opening()
    fake.turns.add(LEAD)
    await answer(pane, 1)
    await env.advance(ms)
    assert.equal(fake.submitAttempts.length, 1, `${ms}: nothing is offered to a chat that drops it`)
    assert.match(status(pane), /Opening the Lead chat/, `${ms}`)
    loaded()
    await env.advance(1000)
    assert.match(status(pane), /handed to the Lead chat\./, `${ms}`)
    fake.endTurn(LEAD)
    await env.advance(60_000)
    assert.equal(fake.submits.length, 1, `${ms}: once`)
    await cleanup()
    env.unload()
  }
})

test('a Lead chat that never loads: 25 seconds after the Send the pane says that the Lead reads it on its next turn', async () => {
  const { env, pane, fake, loaded } = await opening()
  await answer(pane, 1)
  await env.advance(24_000)
  assert.match(status(pane), /Opening the Lead chat/)
  await env.advance(1500)
  assert.match(status(pane), /^1 answer saved: D1\. The Lead reads them on its next turn/)
  loaded()
  await env.advance(60_000)
  assert.deepEqual([fake.submitAttempts.length, fake.submits.length], [1, 0], 'nothing was offered, and nothing comes later')
})

test('a Lead chat already on screen that still loads: the message waits for it too', async () => {
  for (const isBusy of [true, false]) {
    const { env, pane } = await openDecisions(range(2))
    const { fake } = env
    if (isBusy) fake.turns.add(LEAD)
    fake.composerLoading.add(LEAD)
    fake.focusChat(LEAD, { loading: true })
    await answer(pane, 1)
    await env.advance(2000)
    assert.deepEqual(fake.submitAttempts, [], 'nothing is offered to a chat that drops it')
    assert.match(status(pane), /Opening the Lead chat/)
    fake.composerLoading.clear()
    fake.focusChat(LEAD)
    await env.advance(1000)
    assert.match(status(pane), /handed to the Lead chat\./)
    if (isBusy) fake.endTurn(LEAD)
    await env.advance(60_000)
    assert.deepEqual([fake.interruptions, fake.submits.length], [[], 1], 'once')
    assert.deepEqual(fake.openedSessions, [], 'and its load is not started again')
    await cleanup()
    env.unload()
  }
})

test('a Lead chat that comes into focus just before the last offer, and still loads, gets no blind offer', async () => {
  const { env, pane, fake, loaded } = await opening()
  await answer(pane, 1)
  fake.focusChat('someone-else')
  await env.advance(7600) // the next look, at 8000, is the last offer
  fake.focusChat(LEAD, { loading: true })
  await env.advance(1600)
  assert.equal(fake.submitAttempts.length, 1, 'nothing is offered to a chat that drops it')
  loaded()
  await env.advance(1000)
  assert.equal(fake.submits.length, 1)
})

test('a host that never tells that the chat is loaded gets one last offer, as a queued message', async () => {
  const { env, pane, fake } = await opening()
  const { host } = await import('./fake-sdk.mjs')
  delete host.state.busyBySession
  await answer(pane, 1)
  fake.composerLoading.clear() // the composer takes text now, but the host has no field that tells
  await env.advance(60_000)
  assert.equal(fake.submits.length, 1)
  assert.match(fake.submitAttempts.at(-1).text, /^\/queue I answered 1 decision/)
})

test('while the message waits, the pane says that it was handed over and not that the Lead has it', async () => {
  for (const [language, said] of [
    ['en', /^1 answer saved: D1\. The message was handed to the Lead chat\. The Lead has not read it yet\./],
    ['pt-BR', /^1 resposta salva: D1\. A mensagem foi passada para o chat do Lead\. O Lead ainda não leu\./],
  ]) {
    const { env, pane } = await openDecisions(range(2), { language })
    env.fake.startTurn(LEAD)
    await answer(pane, 1)
    assert.equal(env.fake.queued.length, 1)
    assert.match(status(pane), said)
    await cleanup()
    env.unload()
  }
})

test('the text of the operator is never in the message, also when it looks like a command', async () => {
  const { env, pane } = await openDecisions(range(2))
  env.fake.startTurn(LEAD)
  await ask(pane, 1, 'question', '/stop\n/new now')
  env.fake.endTurn(LEAD)
  assert.equal(env.fake.submits.length, 1)
  assert.doesNotMatch(env.fake.submits[0].text, /\/stop|\/new/)
  assert.deepEqual(env.fake.composerInserts, [], 'and the draft of the operator is not touched')
})
