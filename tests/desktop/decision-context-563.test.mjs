// Asking the Lead for more context on one Decision. The request leaves alone and at once, the
// Decision stays open, and neither the staged answers nor their Send is touched by it, or touches it.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, cleanup, click, fakeBackend, makeCtx, settle, textOf } from './harness.mjs'
import { FIXTURE, decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const LEAD = 'lead-session'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const cardText = (pane, n) => textOf(card(pane, n))
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const has = (pane, n, name) => control(pane, n, name) !== null
const press = (pane, n, name) => click(control(pane, n, name))
const wish = (pane, n, value) => click(card(pane, n).querySelector(`input[value="${value}"]`))
const wishes = (pane, n) => [...card(pane, n).querySelectorAll('[data-decision-control="wish"]')].filter((el) => el.checked).map((el) => el.value)
const noteOf = (pane, n) => card(pane, n)?.querySelector('textarea')?.value ?? null
const state = (pane, n) => textOf(control(pane, n, 'context-state'))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const count = (pane) => textOf(pane.querySelector('[data-decisions-count]'))
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const focused = () => document.activeElement?.getAttribute('data-decision-control') ?? null
const items = (api) => api.sends.map((body) => body.items)
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
/** Open the form of Decision `n`, fill it and, unless `send` is false, send it. */
async function request(pane, n, { wants = ['today'], note, send = true } = {}) {
  await press(pane, n, 'context')
  for (const value of wants) await wish(pane, n, value)
  if (note !== undefined) await write(pane, n, note)
  if (send) await press(pane, n, 'context-send')
}
/** The same pane after a reload, or with `storage` false another Desktop on the same Swarm. */
async function reopen(env, { storage = true } = {}) {
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  if (storage) next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}

test('every open card offers the form; it needs a wish or a text, and says so in both languages', async () => {
  for (const [language, ask, title, choices, send] of [
    ['en', 'Ask for context', 'What do you need to decide?', ['I have a question', 'A simpler explanation', 'A picture of how it is today', 'A picture comparing the options', 'A video that shows it'], 'Send request about D1'],
    ['pt-BR', 'Pedir contexto', 'O que falta para você decidir?', ['Tenho uma dúvida', 'Uma explicação mais simples', 'Uma imagem de como é hoje', 'Uma imagem comparando as opções', 'Um vídeo mostrando'], 'Enviar pedido sobre a D1'],
  ]) {
    const { env, api, pane } = await openDecisions(range(3), { language })
    assert.deepEqual([1, 2, 3].map((n) => textOf(control(pane, n, 'context'))), [ask, ask, ask])
    await press(pane, 1, 'context')
    assert.equal(cardText(pane, 1).includes(title), true, cardText(pane, 1))
    assert.deepEqual([...card(pane, 1).querySelectorAll('label')].slice(0, 5).map(textOf), choices)
    const sendButton = () => control(pane, 1, 'context-send')
    assert.deepEqual([textOf(sendButton()), sendButton().disabled], [send, true])
    await write(pane, 1, ' \n ')
    assert.equal(sendButton().disabled, true, 'blanks are no text')
    await write(pane, 1, 'why?')
    assert.equal(sendButton().disabled, false)
    await write(pane, 1, '')
    await wish(pane, 1, 'explain')
    assert.equal(sendButton().disabled, false)
    await press(pane, 1, 'cancel')
    assert.equal(has(pane, 1, 'context-send'), false)
    assert.deepEqual(api.sends, [])
    await cleanup()
    env.unload()
  }
})

test('the request leaves alone and at once; the card stays open and says what was asked, also elsewhere', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  const note = `Two lines\nwith @impl-1 and #1 ${'x'.repeat(600)}`.padEnd(4000, 'x')
  await request(pane, 1, { wants: ['compare', 'explain'], note })
  assert.match(api.sends[0].batch, UUID)
  assert.deepEqual(items(api), [[{ n: 1, rev: 1, choice: 'context', wants: ['explain', 'compare'], note }]])
  const said = /You asked for context .*A simpler explanation · A picture comparing the options.*Two lines with @impl-1 and #1 x+/
  assert.match(state(pane, 1), said)
  assert.match(state(pane, 1), /The message was handed to the Lead chat\. The Lead has not read it yet\./)
  assert.deepEqual([has(pane, 1, 'agree'), has(pane, 1, 'choose'), has(pane, 1, 'context-send')], [true, true, false])
  assert.equal(status(pane), '', 'the bar says nothing about it')

  assert.deepEqual(env.fake.submits.map((s) => s.sessionId), [LEAD])
  assert.match(env.fake.submits[0].text, /more context on D1 .*a simpler explanation, a picture comparing the options, note.*Revise D1.*swarm_admin\(action="status"\)/)
  assert.doesNotMatch(env.fake.submits[0].text, /Two lines/)

  const again = await reopen(env)
  assert.match(state(again.pane, 1), said, 'after a reload')
  const other = await reopen(again.env, { storage: false })
  assert.match(state(other.pane, 1), said, 'on another Desktop')
  assert.match(state(other.pane, 1), /The Lead has not read it yet/)
  await press(other.pane, 1, 'agree')
  await click(bar(other.pane, 'send'))
  assert.deepEqual(items(api)[1], [{ n: 1, rev: 1, choice: 'A' }], 'it can still be answered')
})

test('all four wishes go out in the shape of the shared fixture, and the card and the message name them', async () => {
  for (const [language, video] of [['en', 'A video that shows it'], ['pt-BR', 'Um vídeo mostrando']]) {
    const { env, api, pane } = await openDecisions(range(1), { language })
    const [item] = FIXTURE.context_request.items
    await request(pane, 1, { wants: ['video', 'today', 'explain', 'compare'], note: item.note })
    assert.deepEqual(Object.keys(api.sends[0]), Object.keys(FIXTURE.context_request))
    assert.deepEqual(api.sends[0].items, [item])
    assert.equal(state(pane, 1).includes(` · ${video}`), true, state(pane, 1))
    assert.equal(env.fake.submits[0].text.includes(video[0].toLowerCase() + video.slice(1)), true, env.fake.submits[0].text)
    await cleanup()
    env.unload()
  }
})

test('the state and the message to the Lead follow the pane language', async () => {
  const { env, api, pane } = await openDecisions(range(1), { language: 'pt-BR' })
  await request(pane, 1, { note: 'por quê?' })
  assert.match(state(pane, 1), /Você pediu contexto .*Uma imagem de como é hoje.*por quê\?.*A mensagem foi passada para o chat do Lead\. O Lead ainda não leu\./)
  assert.match(env.fake.submits[0].text, /Preciso de mais contexto na D1 .*uma imagem de como é hoje, nota.*Revise a D1/)
  api.revise(1)
  await env.tick()
  assert.match(cardText(pane, 1), /Atualizada depois do seu pedido/)
})

test('a revision ends the request: the card says it was updated, and takes an answer or a new request', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  await request(pane, 1, { note: 'why?' })
  api.revise(1, { summary: 'Clearer now' })
  await env.tick()
  assert.match(cardText(pane, 1), /Updated after your request.*Clearer now/)
  assert.doesNotMatch(cardText(pane, 1), /You asked for context|why\?/)
  await request(pane, 1, { wants: ['compare'] })
  assert.deepEqual(items(api)[1], [{ n: 1, rev: 2, choice: 'context', wants: ['compare'] }])
  assert.match(state(pane, 1), /You asked for context/)
  assert.doesNotMatch(cardText(pane, 1), /Updated after your request/)
})

test('a second request starts from the first and replaces it', async () => {
  const { api, pane } = await openDecisions(range(1))
  await request(pane, 1, { note: 'first' })
  await press(pane, 1, 'context')
  assert.deepEqual([wishes(pane, 1), noteOf(pane, 1)], [['today'], 'first'])
  await write(pane, 1, 'second')
  await press(pane, 1, 'context-send')
  assert.notEqual(api.sends[1].batch, api.sends[0].batch)
  assert.match(state(pane, 1), /second/)
})

test('a request leaves staged answers, open Choose forms and their notes as they were', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  let stored = null
  const { set } = env.ctx.storage
  env.ctx.storage.set = (key, value) => {
    if (key.startsWith('decisions.')) stored = structuredClone(value)
    set(key, value)
  }
  await press(pane, 1, 'agree')
  await press(pane, 2, 'choose')
  await click(card(pane, 2).querySelector('input[value="B"]'))
  await write(pane, 2, 'half written')
  const before = stored
  await request(pane, 3, { note: 'why?' })
  assert.deepEqual(items(api).map((list) => list.map(({ n }) => n)), [[3]])
  assert.deepEqual(stored, before)
  assert.deepEqual([staged(pane), noteOf(pane, 2), count(pane), bar(pane, 'undo').disabled], [['1:A'], 'half written', '1 of 4 chosen', false])

  await click(bar(pane, 'all'))
  assert.deepEqual(staged(pane), ['1:A', '4:A'], 'neither the open form nor the Decision that waits for context')
  await press(pane, 4, 'change')
  await press(pane, 4, 'clear')
  await request(pane, 4, { send: false })
  await click(bar(pane, 'all'))
  assert.deepEqual(staged(pane), ['1:A'], 'nor the one whose request is being written')
  await click(bar(pane, 'send'))
  assert.deepEqual(items(api)[1], [{ n: 1, rev: 1, choice: 'A' }])
  assert.deepEqual([wishes(pane, 4), noteOf(pane, 2)], [['today'], 'half written'])
  assert.match(state(pane, 3), /You asked for context/)
})

test('an unconfirmed Send of answers and an unconfirmed request keep their own key and their own retry', async () => {
  const { api, pane } = await openDecisions(range(2))
  await press(pane, 1, 'agree')
  api.loseNext = true
  await click(bar(pane, 'send'))
  api.loseNext = true
  await request(pane, 2)
  assert.equal(textOf(bar(pane, 'send')), 'Try again')
  assert.match(state(pane, 2), /did not confirm your request/)
  await press(pane, 2, 'context-send')
  assert.match(state(pane, 2), /You asked for context/)
  assert.equal(textOf(bar(pane, 'send')), 'Try again', 'the answers still wait for their own')
  await click(bar(pane, 'send'))
  const [answers, asked, askedAgain, answersAgain] = api.sends
  assert.deepEqual([askedAgain, answersAgain], [asked, answers])
  assert.notEqual(asked.batch, answers.batch)
})

test('a double click sends one request, and the form is locked meanwhile', async () => {
  const { api, pane } = await openDecisions(range(1))
  await request(pane, 1, { send: false })
  api.holdNext = true
  const button = control(pane, 1, 'context-send')
  await act(async () => {
    for (let i = 0; i < 2; i += 1) button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await settle()
  assert.equal(api.sends.length, 1)
  assert.match(state(pane, 1), /Sending your request/)
  assert.deepEqual([...card(pane, 1).querySelectorAll('input, textarea, [data-decision-control="cancel"]')].map((el) => el.disabled), [true, true, true, true, true, true, true])
  await act(async () => api.release())
  await settle()
  assert.match(state(pane, 1), /You asked for context/)
})

test('a lost response: the request survives a reload, goes out again with the same key and is recorded once', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.loseNext = true
  await request(pane, 1, { note: 'why?' })
  assert.match(state(pane, 1), /did not confirm your request.*records nothing twice/)
  assert.equal(env.fake.submits.length, 0)
  const next = await reopen(env)
  assert.deepEqual([wishes(next.pane, 1), noteOf(next.pane, 1), textOf(control(next.pane, 1, 'context-send'))], [['today'], 'why?', 'Try again: D1'])
  await press(next.pane, 1, 'context-send')
  assert.deepEqual(api.sends[1], api.sends[0])
  assert.equal(env.backend.swarm('sw1').posts.filter((post) => post.text === '[context]').length, 1)
  assert.match(state(next.pane, 1), /You asked for context/)
  assert.equal(env.fake.submits.length, 1)
})

test('the retry of a request the Lead already answered tells nobody again', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.loseNext = true
  await request(pane, 1)
  api.revise(1)
  await env.tick()
  await press(pane, 1, 'context-send')
  assert.match(cardText(pane, 1), /Updated after your request/)
  assert.deepEqual([env.fake.submits, has(pane, 1, 'context-send')], [[], false])
})

test('a revision that lands before the request does: nothing is recorded, the card says why and keeps the text', async () => {
  for (const seenByPoll of [false, true]) {
    const { env, api, pane } = await openDecisions(range(1))
    await request(pane, 1, { note: 'why?', send: false })
    if (seenByPoll) {
      api.revise(1, { summary: 'Clearer now' })
      await env.tick()
    } else {
      api.onSend = () => {
        api.onSend = null
        api.revise(1, { summary: 'Clearer now' })
      }
      await press(pane, 1, 'context-send')
      assert.deepEqual(env.fake.submits, [])
    }
    assert.match(cardText(pane, 1), /Clearer now.*The Lead revised this Decision before your request was sent/)
    assert.deepEqual([wishes(pane, 1), noteOf(pane, 1)], [['today'], 'why?'])
    await press(pane, 1, 'context-send')
    assert.deepEqual(items(api).at(-1), [{ n: 1, rev: 2, choice: 'context', wants: ['today'], note: 'why?' }])
    assert.match(state(pane, 1), /You asked for context/)
    assert.doesNotMatch(cardText(pane, 1), /before your request was sent/)
    await cleanup()
    env.unload()
  }
})

test('a Decision answered or withdrawn meanwhile takes no request, and the tab says why', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  api.onSend = () => {
    api.onSend = null
    api.withdraw(1)
  }
  await request(pane, 1)
  assert.match(status(pane), /D1 was withdrawn, so your request for context was not used\./)
  await request(pane, 2, { send: false })
  api.patch(2, { status: 'answered', answer: { choice: 'B', followed_recommendation: false, note: null } })
  await env.tick()
  assert.match(status(pane), /D2 was already answered, so your request for context was not used\./)
  assert.deepEqual(env.fake.submits, [])
})

test('an older backend and a closed Swarm say that nothing was sent, and the form stays', async () => {
  const { api, pane } = await openDecisions(range(1))
  await request(pane, 1, { note: 'why?', send: false })
  for (const code of [400, 404, 405]) {
    api.refuse = [code, 'refused']
    await press(pane, 1, 'context-send')
    assert.match(state(pane, 1), /Nothing was sent: the running Hermes dashboard is older than this pane.*Restart the dashboard/, String(code))
    assert.deepEqual([noteOf(pane, 1), textOf(control(pane, 1, 'context-send'))], ['why?', 'Send request about D1'])
  }
  api.refuse = [409, 'conflict']
  await press(pane, 1, 'context-send')
  assert.match(state(pane, 1), /Nothing was sent: this Swarm is no longer active/)
})

test('a request form that is open survives a reload, a poll and a visit to another tab', async () => {
  const { env, pane } = await openDecisions(range(2))
  await request(pane, 1, { wants: ['compare'], note: 'half written', send: false })
  await click(pane.querySelector('[data-tab="overview"]'))
  await env.tick()
  await click(pane.querySelector('[data-tab="decisions"]'))
  assert.deepEqual([wishes(pane, 1), noteOf(pane, 1)], [['compare'], 'half written'])
  const next = await reopen(env)
  assert.deepEqual([wishes(next.pane, 1), noteOf(next.pane, 1), has(next.pane, 2, 'context-send')], [['compare'], 'half written', false])
})

test('the message to the Lead: opened, not delivered, sent again, then read', async () => {
  const { env, api, pane } = await openDecisions(range(1), { leadChat: false })
  env.fake.onOpenSession = () => new Promise(() => {})
  await request(pane, 1)
  assert.match(state(pane, 1), /Opening the Lead chat/)
  assert.equal(env.fake.openedSessions[0].options?.awaitHydration, true)
  await env.advance(30_000)
  assert.match(state(pane, 1), /The Lead reads it on its next turn\. Open the Lead chat/)
  env.fake.composerSessions.add(LEAD)
  await press(pane, 1, 'context-again')
  assert.match(state(pane, 1), /handed to the Lead chat\. The Lead has not read it yet\. Send the message again/)
  await press(pane, 1, 'context-again')
  assert.match(state(pane, 1), /handed to the Lead chat 2 times/)
  assert.equal(env.fake.submits.length, 2)
  api.leadReads()
  await env.tick()
  assert.match(state(pane, 1), /The Lead read it\.$/)
  assert.equal(has(pane, 1, 'context-again'), false)
})

test('a profile switch stops the message, and the request waits in its own profile', async () => {
  const { env, api, pane } = await openDecisions(range(1), { leadChat: false })
  await request(pane, 1, { send: false })
  api.holdNext = true
  await press(pane, 1, 'context-send')
  env.backend.handle = fakeBackend().handle
  await act(async () => env.fake.profile.set('work'))
  await act(async () => api.release())
  await settle()
  await env.advance(30_000)
  assert.deepEqual([env.fake.submitAttempts, env.fake.openedSessions], [[], []])
})

test('leaving the profile while the Lead chat opens stops the message too', async () => {
  const { env, pane } = await openDecisions(range(1), { leadChat: false })
  let opened = null
  env.fake.onOpenSession = () => new Promise((resolve) => { opened = resolve })
  await request(pane, 1)
  await act(async () => env.fake.profile.set('work'))
  await act(async () => env.fake.profile.set('default'))
  env.fake.composerSessions.add(LEAD)
  await act(async () => opened())
  await settle()
  await env.advance(30_000)
  assert.equal(env.fake.submits.length, 0, 'not even after coming back')
})

test('the focus follows the request: into the form, back on Cancel, and to the state after sending', async () => {
  const { pane } = await openDecisions(range(1))
  await press(pane, 1, 'context')
  assert.equal(focused(), 'wish')
  await press(pane, 1, 'cancel')
  assert.equal(focused(), 'context')
  await request(pane, 1)
  assert.equal(focused(), 'context-state')
})

test('a choice put back by Undo is what the card shows and sends; the request text is kept', async () => {
  const { api, pane } = await openDecisions(range(1))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  await press(pane, 1, 'clear')
  await request(pane, 1, { note: 'why?', send: false })
  await click(bar(pane, 'undo'))
  assert.deepEqual([staged(pane), has(pane, 1, 'context-send')], [['1:A'], false])
  await press(pane, 1, 'change')
  await press(pane, 1, 'clear')
  assert.equal(noteOf(pane, 1), 'why?')
  assert.deepEqual(api.sends, [])
})

test('the tab counts only what waits for the operator, and a card that waits for context stays in the list', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  const tab = () => textOf(pane.querySelector('[data-tab="decisions"]'))
  await request(pane, 1)
  assert.equal(tab(), 'Decisions 1')
  await env.tick()
  assert.equal(tab(), 'Decisions 1', 'the same after a poll')
  await request(pane, 2)
  assert.equal(tab(), 'Decisions')
  assert.equal(pane.querySelectorAll('[data-decisions-empty]').length, 0)
  assert.deepEqual([1, 2].map((n) => [/You asked for context/.test(state(pane, n)), has(pane, n, 'agree')]), [[true, true], [true, true]])
  api.revise(1)
  await env.tick()
  assert.equal(tab(), 'Decisions 1')
})

test('50 open Decisions: one request is one item, and Select all takes the other 49', async () => {
  const { api, pane } = await openDecisions(range(50))
  await request(pane, 27)
  assert.deepEqual(items(api).map((list) => list.length), [1])
  await click(bar(pane, 'all'))
  assert.equal(count(pane), '49 of 50 chosen')
  assert.match(state(pane, 27), /You asked for context/)
})

test('every string of the request exists in both languages', () => {
  const keys = (language) => Object.keys(MESSAGES[language]).filter((key) => key.startsWith('decisions.context'))
  assert.equal(keys('en').length > 20, true, `${keys('en').length} keys`)
  assert.deepEqual(keys('pt-BR'), keys('en'))
})
