// Refusing every option of a Decision. The operator asks the Lead for other options, which is a
// request like the ones for context, or discards the question, which is a final answer of its own Send.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, button, cleanup, click, makeCtx, settle, textOf } from './harness.mjs'
import { FIXTURE, decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = (pane, n, name) => click(control(pane, n, name))
const state = (pane, n) => textOf(control(pane, n, 'context-state'))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const count = (pane) => textOf(pane.querySelector('[data-decisions-count]'))
const tabText = (pane) => textOf(pane.querySelector('[data-tab="decisions"]'))
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const items = (api) => api.sends.map((body) => body.items)
const noteOf = (pane, n) => card(pane, n)?.querySelector('textarea')?.value ?? null
const radio = (pane, n, value) => card(pane, n).querySelector(`input[type="radio"][value="${value}"]`)
const marked = (pane, n) => [...card(pane, n).querySelectorAll('input:checked')].map((el) => el.value)
const sendButton = (pane, n) => control(pane, n, 'refuse-send')
const isOpen = (pane, n) => sendButton(pane, n) !== null
const focused = () => document.activeElement?.getAttribute('data-decision-control') ?? (document.activeElement?.hasAttribute('data-decisions-status') ? 'status' : null)
const rowOf = async (pane, group = 'answered') => {
  const head = pane.querySelector(`[data-decisions-group="${group}"] button`)
  if (head.getAttribute('aria-expanded') !== 'true') await click(head)
  return textOf(pane.querySelector(`[data-decisions-group="${group}"] li`))
}
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
/** Open the Refuse form of Decision `n`, mark `choice`, write `note` and, unless `send` is false, send it. */
async function refuse(pane, n, choice, { note, send = true } = {}) {
  await press(pane, n, 'refuse')
  await click(radio(pane, n, choice))
  if (note !== undefined) await write(pane, n, note)
  if (send) await press(pane, n, 'refuse-send')
}
/** Keep the last value the pane stored for its Decisions in `kept.value`. */
function watchStorage(env) {
  const kept = { value: null }
  const { set } = env.ctx.storage
  env.ctx.storage.set = (key, value) => {
    if (key.startsWith('decisions.')) kept.value = structuredClone(value)
    set(key, value)
  }
  return kept
}
const texts = (env) => env.fake.submits.map((s) => s.text)
/** Ask for the context `want` on Decision `n`. */
async function request(pane, n, want) {
  await press(pane, n, 'context')
  await click(card(pane, n).querySelector(`input[value="${want}"]`))
  await press(pane, n, 'context-send')
}
/** The same pane after a reload, or with `storage` another Desktop that has stored that. */
async function reopen(env, storage = env.ctx.storage) {
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  if (storage) next.ctx.storage = storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}

test('the late retry of a replaced request tells the Lead about the newer one, not about itself', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.loseNext = true
  await request(pane, 1, 'today')
  const other = await reopen(env, null)
  await request(other.pane, 1, 'video')
  const back = await reopen(other.env, env.ctx.storage)
  await press(back.pane, 1, 'context-send')
  assert.deepEqual(api.sends[2], api.sends[0])
  assert.match(state(back.pane, 1), /A video that shows it/)
  const newer = 'a picture of how it is today, a video that shows it' // it started from the wish of the first
  assert.deepEqual(texts(env).map((text) => /: (.*?)\. Revise/.exec(text)?.[1]), [newer, newer])
})

// == The form ===================================================================================

test('every open card offers Refuse; its form has two choices, none marked, and a button that names the marked one', async () => {
  for (const [language, buttons, title, choices, label, none, options, discard, cancel] of [
    [
      'en',
      ['Agree: A', 'Choose…', 'Ask for context', 'Refuse…', 'More'],
      'What to do with this question?',
      ['I want other options The question stays open, and the Lead rewrites the options.', 'Discard the question It ends without any option chosen.'],
      'In your own words (optional)',
      'Refuse D1',
      'Ask for other options for D1',
      'Discard D1',
      'Cancel',
    ],
    [
      'pt-BR',
      ['Concordo: A', 'Escolher…', 'Pedir contexto', 'Recusar…', 'Mais'],
      'O que fazer com esta pergunta?',
      ['Quero outras opções A pergunta continua aberta, e o Lead refaz as opções.', 'Descartar a pergunta Ela é encerrada sem escolher nenhuma opção.'],
      'Com suas palavras (opcional)',
      'Recusar a D1',
      'Pedir outras opções para a D1',
      'Descartar a D1',
      'Cancelar',
    ],
  ]) {
    const { env, api, pane } = await openDecisions(range(3), { language })
    for (const n of [1, 2, 3]) assert.deepEqual([...card(pane, n).querySelectorAll('button')].map(textOf), buttons)
    await press(pane, 1, 'refuse')
    const group = card(pane, 1).querySelector('[role="radiogroup"]')
    assert.equal(textOf(document.getElementById(group.getAttribute('aria-labelledby'))), title)
    assert.deepEqual([...group.querySelectorAll('label')].map(textOf), choices)
    assert.deepEqual([marked(pane, 1), textOf(sendButton(pane, 1)), sendButton(pane, 1).disabled], [[], none, true])
    assert.equal(textOf(card(pane, 1)).includes(label), true)
    await write(pane, 1, 'why')
    assert.equal(sendButton(pane, 1).disabled, true, 'a text marks nothing')
    for (const [value, said] of [['options', options], ['discard', discard]]) {
      await click(radio(pane, 1, value))
      assert.deepEqual([marked(pane, 1), textOf(sendButton(pane, 1)), sendButton(pane, 1).disabled, noteOf(pane, 1)], [[value], said, false, 'why'])
    }
    assert.deepEqual([...card(pane, 1).querySelectorAll('button')].map(textOf), [discard, cancel, buttons[4]])
    await press(pane, 1, 'cancel')
    assert.deepEqual([isOpen(pane, 1), api.sends], [false, []])
    await cleanup()
    env.unload()
  }
})

test('a card folded by a staged answer shows no Refuse, and Select all leaves a card with the form open alone', async () => {
  const { pane } = await openDecisions(range(3))
  await press(pane, 1, 'agree')
  assert.equal(control(pane, 1, 'refuse'), null)
  await refuse(pane, 2, 'discard', { send: false })
  await click(bar(pane, 'all'))
  assert.deepEqual([staged(pane), isOpen(pane, 2)], [['1:A', '3:A'], true])
})

test('the keyboard focus: into the form, back on Cancel, to the state of a request, to the line about a discard', async () => {
  const { pane } = await openDecisions(range(3))
  await press(pane, 1, 'refuse')
  assert.deepEqual([focused(), document.activeElement.value], ['refusal', 'options'])
  await press(pane, 1, 'cancel')
  assert.equal(focused(), 'refuse')
  await refuse(pane, 1, 'options')
  assert.equal(focused(), 'context-state')
  await refuse(pane, 2, 'discard')
  assert.equal(focused(), 'status')
})

test('the form with its mark and text survives a poll, another tab and a reload', async () => {
  const { env, pane } = await openDecisions(range(2))
  await refuse(pane, 1, 'discard', { note: 'half written', send: false })
  await press(pane, 2, 'refuse')
  await click(pane.querySelector('[data-tab="overview"]'))
  await env.tick()
  await click(pane.querySelector('[data-tab="decisions"]'))
  assert.deepEqual([marked(pane, 1), noteOf(pane, 1), marked(pane, 2)], [['discard'], 'half written', []])
  const next = await reopen(env)
  assert.deepEqual([marked(next.pane, 1), noteOf(next.pane, 1), isOpen(next.pane, 2), marked(next.pane, 2)], [['discard'], 'half written', true, []])
})

// == Other options ==============================================================================

test('other options leaves at once as a request; the card stays open and says so until the revision', async () => {
  for (const [language, asked, message, updated] of [
    ['en', /^You asked for other options .*No room\. The message was handed to the Lead chat\. The Lead has not read it yet\./, /^None of the options of D1 fits \(note\)\. Revise D1 with new options, not only a new explanation; .*swarm_admin\(action="status"\)\.$/, /Updated after your request/],
    ['pt-BR', /^Você pediu outras opções .*No room\. A mensagem foi passada para o chat do Lead\. O Lead ainda não leu\./, /^Nenhuma das opções da D1 serve \(nota\)\. Revise a D1 com opções novas, não só com outra explicação; .*swarm_admin\(action="status"\)\.$/, /Atualizada depois do seu pedido/],
  ]) {
    const { env, api, pane } = await openDecisions(range(2), { language })
    await refuse(pane, 1, 'options', { note: ' No room. ' })
    assert.match(api.sends[0].batch, UUID)
    assert.deepEqual(items(api), [[{ n: 1, rev: 1, choice: 'context', wants: ['options'], note: 'No room.' }]])
    assert.match(state(pane, 1), asked)
    assert.doesNotMatch(state(pane, 1), /decisions\./, 'the title says it once, in words')
    assert.match(tabText(pane), / 1$/, 'only D2 waits for the operator')
    assert.deepEqual([texts(env).length, message.test(texts(env)[0]), texts(env)[0].includes('No room')], [1, true, false], texts(env)[0])
    assert.deepEqual([control(pane, 1, 'agree') !== null, status(pane)], [true, ''])
    const other = await reopen(env, null)
    assert.match(state(other.pane, 1), language === 'en' ? /^You asked for other options/ : /^Você pediu outras opções/)
    await press(other.pane, 1, 'context-again')
    assert.match(texts(env)[1], message)
    api.revise(1)
    await other.env.tick()
    assert.match(textOf(card(other.pane, 1)), updated)
    await cleanup()
    other.env.unload()
  }
})

test('Ask for context never offers or repeats other options, and each form starts from its own last request', async () => {
  const { api, pane } = await openDecisions(range(1))
  await refuse(pane, 1, 'options', { note: 'No room' })
  await press(pane, 1, 'context')
  assert.deepEqual([...card(pane, 1).querySelectorAll('input')].map((el) => el.value), ['question', 'explain', 'today', 'compare', 'video'])
  assert.deepEqual([marked(pane, 1), noteOf(pane, 1), control(pane, 1, 'context-send').disabled], [[], '', true])
  await press(pane, 1, 'cancel')
  await press(pane, 1, 'refuse')
  assert.deepEqual([marked(pane, 1), noteOf(pane, 1)], [[], 'No room'])
  await press(pane, 1, 'cancel')
  await request(pane, 1, 'today')
  assert.deepEqual(items(api)[1], [{ n: 1, rev: 1, choice: 'context', wants: ['today'] }])
  assert.match(state(pane, 1), /^You asked for context .*A picture of how it is today/)
  await press(pane, 1, 'refuse')
  assert.equal(noteOf(pane, 1), '')
})

test('the late retry of a replaced request for other options tells the Lead what the card now asks', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.loseNext = true
  await refuse(pane, 1, 'options')
  const other = await reopen(env, null)
  await request(other.pane, 1, 'video')
  const back = await reopen(other.env, env.ctx.storage)
  await press(back.pane, 1, 'refuse-send')
  assert.match(state(back.pane, 1), /^You asked for context .*A video that shows it/)
  for (const text of texts(env)) assert.match(text, /more context on D1 .*: a video that shows it\./)
  assert.equal(texts(env).length, 2)
})

// == Discard ====================================================================================

test('a discard leaves at once and alone, and stands in the Answered group as discarded', async () => {
  for (const [language, line, message, row] of [
    ['en', /^1 answer saved: D1 \(discarded\)\. The message was handed to the Lead chat\. /, /^I answered 1 decision: D1 discarded \(note\)\. /, /^D1 Question 1 ?Discarded ?The screen is going away\. ?Sent .* · Waiting for the Lead ?More$/],
    ['pt-BR', /^1 resposta salva: D1 \(descartada\)\. A mensagem foi passada para o chat do Lead\. /, /^Respondi 1 decisão: D1 descartada \(nota\)\. /, /^D1 Question 1 ?Descartada ?The screen is going away\. ?Enviada .* · Esperando o Lead ?Mais$/],
  ]) {
    const { env, api, pane } = await openDecisions(range(2), { language })
    const [item] = FIXTURE.discard_request.items
    await refuse(pane, 1, 'discard', { note: ` ${item.note}\n` })
    assert.match(api.sends[0].batch, UUID)
    assert.deepEqual(api.sends[0].items, [item])
    assert.match(status(pane), line)
    assert.deepEqual([texts(env).length, message.test(texts(env)[0]), texts(env)[0].includes('screen')], [1, true, false], texts(env)[0])
    assert.match(await rowOf(pane), row)
    assert.match(tabText(pane), / 1$/)
    assert.match(count(pane), /^0 .* 1 /)
    await env.tick()
    assert.match(await rowOf(pane), row, 'the same after a poll')
    await cleanup()
    env.unload()
  }
})

test('the text of a discard is optional', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  await refuse(pane, 1, 'discard', { note: ' \n ' })
  assert.deepEqual(items(api), [[{ n: 1, rev: 1, choice: 'discard' }]])
  assert.match(texts(env)[0], /^I answered 1 decision: D1 discarded\. /)
})

test('discards and answers the Lead has not read share the line and every message, and each leaves when read', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  await press(pane, 2, 'agree')
  await click(bar(pane, 'send'))
  await refuse(pane, 1, 'discard')
  assert.match(status(pane), /^2 answers saved: D1 \(discarded\), D2\. The message was handed to the Lead chat\. The Lead has not read them yet\./)
  assert.match(texts(env)[1], /^I answered 2 decisions: D1 discarded, D2 → A\. /)
  await press(pane, 3, 'agree')
  await click(bar(pane, 'send'))
  assert.match(texts(env)[2], /^I answered 3 decisions: D1 discarded, D2 → A, D3 → A\. /)
  const next = await reopen(env)
  assert.match(status(next.pane), /^3 answers saved: D1 \(discarded\), D2, D3\. The Lead has not read them yet\./)
  api.patch(2, { lead_read: true })
  await next.env.tick()
  await click(button(next.pane, 'Send the message again'))
  assert.match(texts(env)[3], /^I answered 2 decisions: D1 discarded, D3 → A\. /)
  api.leadReads()
  await act(async () => {
    for (const timer of next.env.liveIntervals().filter((t) => t.ms !== 250)) await timer.fn()
  })
  await settle()
  assert.equal(status(next.pane), '2 answers saved: D1 (discarded), D3. The Lead read them.')
  await next.env.advance(10_000)
  assert.equal(status(next.pane), '')
})

test('neither refusal touches staged answers, open forms, Undo or an unconfirmed Send', async () => {
  const { env, api, pane } = await openDecisions(range(6))
  const kept = watchStorage(env)
  await press(pane, 1, 'agree')
  await press(pane, 2, 'choose')
  await write(pane, 2, 'half written')
  await request(pane, 3, 'today')
  await press(pane, 3, 'context')
  const before = kept.value
  await refuse(pane, 4, 'options')
  assert.deepEqual(kept.value, before)
  await refuse(pane, 5, 'discard')
  assert.deepEqual(kept.value, { ...before, sent: [{ n: 5, rev: 1, choice: 'discard' }] })
  assert.deepEqual([staged(pane), count(pane), bar(pane, 'undo').disabled, noteOf(pane, 2)], [['1:A'], '1 of 5 chosen', false, 'half written'])

  api.loseNext = true
  await click(bar(pane, 'send'))
  const lost = kept.value
  await refuse(pane, 6, 'discard')
  assert.deepEqual([kept.value.pending, kept.value.picks], [lost.pending, lost.picks])
  assert.match(status(pane), /^The dashboard did not confirm the last Send\..* 2 answers saved: D5 \(discarded\), D6 \(discarded\)\./)
  await click(bar(pane, 'send'))
  assert.deepEqual(api.sends.at(-1), api.sends.at(-3), 'the answers go out again with their own key')
  assert.equal(new Set(api.sends.map((send) => send.batch)).size, api.sends.length - 1)
  assert.match(texts(env).at(-1), /^I answered 3 decisions: D1 → A, D5 discarded, D6 discarded\. /)
})

test('Undo does not bring a discarded Decision back', async () => {
  const { pane } = await openDecisions(range(2))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  await press(pane, 1, 'clear')
  await refuse(pane, 1, 'discard')
  assert.equal(bar(pane, 'undo').disabled, true)
  assert.match(await rowOf(pane), /Discarded/)
})

test('a double click sends one discard, and the form is locked meanwhile', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  await refuse(pane, 1, 'discard', { send: false })
  api.holdNext = true
  const target = sendButton(pane, 1)
  await act(async () => {
    for (let i = 0; i < 2; i += 1) target.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await settle()
  assert.equal(api.sends.length, 1)
  assert.deepEqual([...card(pane, 1).querySelectorAll('input, textarea, [data-decision-control="cancel"], [data-decision-control="refuse-send"]')].map((el) => el.disabled), [true, true, true, true, true])
  await env.tick() // the list already says discarded while the answer is on its way
  await act(async () => api.release())
  await settle()
  assert.match(status(pane), /^1 answer saved: D1 \(discarded\)\./)
  assert.equal(texts(env).length, 1)
})

// == Lost, late and refused ======================================================================

test('a lost response: Try again, also after a reload, uses the same key and records it once', async () => {
  for (const reload of [false, true]) {
    const { env, api, pane } = await openDecisions(range(1))
    const [answered] = [api.items[0]]
    api.loseNext = true
    await refuse(pane, 1, 'discard', { note: 'why' })
    assert.match(state(pane, 1), /did not confirm your request.*records nothing twice/)
    assert.deepEqual([textOf(sendButton(pane, 1)), marked(pane, 1), radio(pane, 1, 'options').disabled], ['Try again: D1', ['discard'], true])
    const at = { env, pane }
    if (reload) {
      const { status: was, answer } = answered // the reload finds a list from before the discard
      Object.assign(answered, { status: 'open', answer: null })
      Object.assign(at, await reopen(env))
      Object.assign(answered, { status: was, answer })
      assert.deepEqual([textOf(sendButton(at.pane, 1)), noteOf(at.pane, 1)], ['Try again: D1', 'why'])
    }
    await press(at.pane, 1, 'refuse-send')
    assert.deepEqual(api.sends[1], api.sends[0])
    assert.equal(env.backend.swarm('sw1').posts.filter((post) => post.text === '[answer]').length, 1)
    assert.match(status(at.pane), /^1 answer saved: D1 \(discarded\)\. The message was handed/)
    assert.equal(texts(env).length, 1)
    await cleanup()
    at.env.unload()
  }
})

test('a lost response that the next list shows as recorded: it counts as saved, and the Lead is told once', async () => {
  for (const [name, recorded] of [
    ['a poll', async ({ env, pane }) => { await env.tick(); return { env, pane } }],
    ['a reload', ({ env }) => reopen(env)],
  ]) {
    const { env, api, pane } = await openDecisions(range(2))
    api.loseNext = true
    await refuse(pane, 1, 'discard', { note: 'why' })
    const at = await recorded({ env, pane })
    assert.match(status(at.pane), /^1 answer saved: D1 \(discarded\)\. The message was handed to the Lead chat\. The Lead has not read it yet\. Send the message again$/, name)
    await at.env.tick()
    assert.deepEqual([texts(env).length, api.sends.length], [1, 1])
    assert.match(await rowOf(at.pane), /Discarded ?why/)
    await cleanup()
    at.env.unload()
  }
})

test('a list that arrives while a discard whose answer gets lost is on its way settles it too', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await refuse(pane, 1, 'discard', { send: false })
  const { handle } = env.backend
  let lose = null
  env.backend.handle = (path, opts) => {
    const answer = handle(path, opts)
    return opts?.method === 'POST' ? new Promise((_, reject) => { lose = () => reject(new Error('Timed out')) }) : answer
  }
  await press(pane, 1, 'refuse-send')
  await env.tick()
  await act(async () => lose())
  await settle()
  assert.match(status(pane), /^1 answer saved: D1 \(discarded\)\./)
  assert.deepEqual([texts(env).length, api.sends.length], [1, 1])
})

test('an unconfirmed discard on a Decision that somebody else ended says that it was not used', async () => {
  for (const [note, other] of [[undefined, { choice: 'B', note: null }], ['mine', { choice: 'discard', note: 'theirs' }]]) {
    const { env, api, pane } = await openDecisions(range(2))
    await refuse(pane, 1, 'discard', { note, send: false })
    const { handle } = env.backend
    env.backend.handle = (path, opts) => {
      if (opts?.method === 'POST') throw new Error('Timed out')
      return handle(path, opts)
    }
    await press(pane, 1, 'refuse-send')
    api.patch(1, { status: 'answered', answer: { followed_recommendation: false, ...other }, answer_seq: 7 })
    await env.tick()
    assert.equal(status(pane), 'D1 was already answered, so your refusal was not used.')
    assert.deepEqual(texts(env), [])
    await cleanup()
    env.unload()
  }
})

test('a Swarm that closed after a lost discard shows what was recorded and asks for nothing', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  api.loseNext = true
  await refuse(pane, 1, 'discard')
  env.backend.swarm('sw1').state = 'closed'
  api.withdraw(2, 'Swarm closed')
  await env.tick()
  assert.deepEqual([status(pane), texts(env)], ['', []])
  assert.match(await rowOf(pane), /Discarded/)
})

test('a Decision answered or withdrawn meanwhile takes no refusal, and the tab says why in both languages', async () => {
  for (const [language, withdrawn, answered] of [
    ['en', 'D1 was withdrawn, so your refusal was not used.', 'D2 was already answered, so your refusal was not used.'],
    ['pt-BR', 'D1 foi retirada, então sua recusa não foi usada.', 'D2 já tinha resposta, então sua recusa não foi usada.'],
  ]) {
    const { env, api, pane } = await openDecisions(range(3), { language })
    for (const [n, choice, change, said] of [
      [1, 'discard', () => api.withdraw(1), withdrawn],
      [2, 'options', () => api.patch(2, { status: 'answered', answer: { choice: 'discard', followed_recommendation: false, note: null } }), answered],
    ]) {
      api.onSend = () => {
        api.onSend = null
        change()
      }
      await refuse(pane, n, choice)
      assert.equal(status(pane).endsWith(said), true, status(pane))
    }
    assert.deepEqual(texts(env), [])
    await cleanup()
    env.unload()
  }
})

test('two panes: the second to discard learns that the first one did', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await refuse(pane, 1, 'discard', { note: 'half written', send: false })
  const other = await reopen(env, null)
  await refuse(other.pane, 1, 'discard')
  const back = await reopen(other.env, env.ctx.storage)
  assert.equal(status(back.pane), 'D1 was already answered, so your refusal was not used.')
  assert.equal(api.sends.length, 1)
})

test('a revision while the form is open, or just before the Send lands, clears the mark and keeps the text', async () => {
  for (const choice of ['options', 'discard']) for (const seenByPoll of [true, false]) {
    const { env, api, pane } = await openDecisions(range(1))
    await refuse(pane, 1, choice, { note: 'why', send: false })
    if (seenByPoll) {
      api.revise(1, { summary: 'Clearer now' })
      await env.tick()
    } else {
      api.onSend = () => {
        api.onSend = null
        api.revise(1, { summary: 'Clearer now' })
      }
      await press(pane, 1, 'refuse-send')
    }
    assert.match(textOf(card(pane, 1)), /Clearer now.*The Lead revised this Decision before your request was sent/)
    assert.deepEqual([marked(pane, 1), noteOf(pane, 1), sendButton(pane, 1).disabled, texts(env)], [[], 'why', true, []])
    await click(radio(pane, 1, choice))
    await press(pane, 1, 'refuse-send')
    assert.deepEqual([items(api).at(-1)[0].rev, items(api).at(-1)[0].note], [2, 'why'])
    assert.equal(texts(env).length, 1)
    await cleanup()
    env.unload()
  }
})

test('an older backend and a closed Swarm say that nothing was sent, and the form stays', async () => {
  for (const choice of ['options', 'discard']) {
    const { env, api, pane } = await openDecisions(range(1))
    await refuse(pane, 1, choice, { note: 'why', send: false })
    for (const code of [400, 404, 405]) {
      api.refuse = [code, 'refused']
      await press(pane, 1, 'refuse-send')
      assert.match(state(pane, 1), /Nothing was sent: the running Hermes dashboard is older than this pane.*Restart the dashboard/, String(code))
      assert.deepEqual([marked(pane, 1), noteOf(pane, 1), sendButton(pane, 1).disabled], [[choice], 'why', false])
    }
    api.refuse = [409, 'conflict']
    await press(pane, 1, 'refuse-send')
    assert.match(state(pane, 1), /Nothing was sent: this Swarm is no longer active/)
    assert.deepEqual(texts(env), [])
    await cleanup()
    env.unload()
  }
})

test('every string of the refusal exists in both languages', () => {
  const keys = (language) => Object.keys(MESSAGES[language]).filter((key) => /^decisions\.(refuse|discarded)/.test(key))
  assert.equal(keys('en').length > 12, true, `${keys('en').length} keys`)
  assert.deepEqual(keys('pt-BR'), keys('en'))
})
