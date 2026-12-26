// A long text on a Decision: nothing the operator writes, pastes or dictates is ever cut without a word.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, makeCtx, setDocumentHidden, settle, textOf } from './harness.mjs'
import { decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const LONGEST = 4000
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = (pane, n, name) => click(control(pane, n, name))
const pick = (pane, n, value) => click(card(pane, n).querySelector(`input[value="${value}"]`))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const area = (pane, n) => card(pane, n).querySelector('textarea')
const used = (pane, n) => textOf(card(pane, n).querySelector('[data-decision-note="used"]'))
/** What a screen reader is told about the text: the live region, there also while it has nothing to say. */
const said = (pane, n) => textOf(card(pane, n).querySelector('[data-decision-note="said"][role="status"]'))
const items = (api) => api.sends.map((body) => body.items)
async function write(pane, n, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area(pane, n), value)
    area(pane, n).dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
async function reload(env) {
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}

/** The three forms of a card: how each opens, its button, and what it sends. */
const FORMS = {
  choose: {
    open: async (pane, n) => {
      await press(pane, n, 'choose')
      await pick(pane, n, 'other')
    },
    button: 'decide',
    send: async (pane, n) => {
      await press(pane, n, 'decide')
      await click(bar(pane, 'send'))
    },
    item: { choice: 'other' },
  },
  context: {
    open: async (pane, n) => {
      await press(pane, n, 'context')
      await pick(pane, n, 'question')
    },
    button: 'context-send',
    send: (pane, n) => press(pane, n, 'context-send'),
    item: { choice: 'context', wants: ['question'] },
  },
  refuse: {
    open: async (pane, n) => {
      await press(pane, n, 'refuse')
      await pick(pane, n, 'discard')
    },
    button: 'refuse-send',
    send: (pane, n) => press(pane, n, 'refuse-send'),
    item: { choice: 'discard' },
  },
}

test('each form takes 4,000 characters, keeps every one above that, and waits until the text fits', async () => {
  for (const [name, form] of Object.entries(FORMS)) {
    const { env, api, pane } = await openDecisions(range(2))
    await form.open(pane, 1)
    const button = () => control(pane, 1, form.button)
    const long = 'x'.repeat(LONGEST + 1234)
    await write(pane, 1, long)
    assert.equal(area(pane, 1).value.length, long.length, `${name}: the field keeps the whole text`)
    assert.equal(area(pane, 1).hasAttribute('maxlength'), false, `${name}: the browser must not cut it either`)
    assert.equal(button().disabled, true, name)
    assert.equal(area(pane, 1).getAttribute('aria-invalid'), 'true')
    assert.equal(used(pane, 1), '5,234 of 4,000 characters: 1,234 too many.')
    assert.equal(said(pane, 1), 'This text is too long to send. Nothing was cut: shorten it first.')
    const right = 'x'.repeat(LONGEST)
    await write(pane, 1, ` ${right}\n`)
    assert.deepEqual([button().disabled, used(pane, 1), said(pane, 1)], [false, '4,000 of 4,000 characters', ''], name)
    assert.equal(area(pane, 1).hasAttribute('aria-invalid'), false)
    await form.send(pane, 1)
    assert.deepEqual(items(api), [[{ n: 1, rev: 1, ...form.item, note: right }]], name)
    await cleanup()
    env.unload()
  }
})

test('the message is in both languages, and its live part stays the same at each key', async () => {
  for (const [language, count, sentence] of [
    ['en', '4,002 of 4,000 characters: 2 too many.', 'This text is too long to send. Nothing was cut: shorten it first.'],
    ['pt-BR', '4.002 de 4.000 caracteres: 2 a mais.', 'Este texto está longo demais para enviar. Nada foi cortado: encurte antes.'],
  ]) {
    const { env, pane } = await openDecisions(range(1), { language })
    await FORMS.context.open(pane, 1)
    assert.equal(said(pane, 1), '', 'the live region is there before it has something to say')
    const region = card(pane, 1).querySelector('[data-decision-note="said"]')
    const seen = []
    const watch = new window.MutationObserver(() => seen.push(textOf(region)))
    watch.observe(region, { childList: true, characterData: true, subtree: true })
    for (let length = LONGEST - 1; length <= LONGEST + 2; length += 1) await write(pane, 1, 'x'.repeat(length))
    watch.disconnect()
    assert.deepEqual(seen, [sentence], 'said once')
    assert.equal(used(pane, 1), count)
    assert.equal(region.contains(card(pane, 1).querySelector('[data-decision-note="used"]')), false, 'the number is not live')
    assert.equal(document.getElementById(area(pane, 1).getAttribute('aria-describedby')) === region, true)
    await cleanup()
    env.unload()
  }
})

test('one character too many, and characters are counted as the dashboard counts them', async () => {
  const { api, pane } = await openDecisions(range(1), { language: 'en' })
  await FORMS.choose.open(pane, 1)
  await write(pane, 1, '🐜'.repeat(LONGEST + 1))
  assert.equal(used(pane, 1), '4,001 of 4,000 characters: 1 too many.')
  await write(pane, 1, '🐜'.repeat(LONGEST))
  await FORMS.choose.send(pane, 1)
  assert.equal([...items(api)[0][0].note].length, LONGEST)
})

test('the number of characters shows only near the limit', async () => {
  const { pane } = await openDecisions(range(1))
  await FORMS.choose.open(pane, 1)
  const isShown = () => card(pane, 1).querySelector('[data-decision-note="used"]') !== null
  for (const [length, shown] of [[0, false], [3199, false], [3200, true]]) {
    await write(pane, 1, 'x'.repeat(length))
    assert.equal(isShown(), shown, String(length))
  }
})

test('an older dashboard keeps its limit of 500, and the form says so before Send', async () => {
  for (const [language, count, sentence] of [
    ['en', '620 of 500 characters: 120 too many.', 'This text is too long to send. Nothing was cut: shorten it first. The running Hermes dashboard is older than this pane and takes at most 500 characters.'],
    ['pt-BR', '620 de 500 caracteres: 120 a mais.', 'Este texto está longo demais para enviar. Nada foi cortado: encurte antes. O dashboard do Hermes em execução é mais antigo que este painel e aceita no máximo 500 caracteres.'],
  ]) {
    const { env, api, pane } = await openDecisions(range(1), { language, before: (_, served) => Object.assign(served, { noteMax: null }) })
    await FORMS.context.open(pane, 1)
    await write(pane, 1, 'x'.repeat(399))
    assert.equal(card(pane, 1).querySelector('[data-decision-note="used"]') === null, true)
    await write(pane, 1, 'x'.repeat(620))
    assert.deepEqual([used(pane, 1), said(pane, 1), control(pane, 1, 'context-send').disabled], [count, sentence, true])
    await write(pane, 1, 'x'.repeat(500))
    await press(pane, 1, 'context-send')
    assert.equal(items(api)[0][0].note.length, 500)
    await cleanup()
    env.unload()
  }
})

test('a text too long on one card holds back nothing of the others', async () => {
  const { api, pane } = await openDecisions(range(2))
  await press(pane, 2, 'agree')
  await FORMS.choose.open(pane, 1)
  await write(pane, 1, 'x'.repeat(LONGEST + 1))
  assert.equal(bar(pane, 'send').disabled, false)
  await click(bar(pane, 'send'))
  assert.deepEqual(items(api), [[{ n: 2, rev: 1, choice: 'A' }]])
  assert.equal(area(pane, 1).value.length, LONGEST + 1)
})

test('a marked note that the dashboard now running does not take holds Send, which names its card', async () => {
  for (const [language, held] of [
    ['en', 'Send waits: the note of D1 is too long. The running Hermes dashboard takes at most 500 characters. Press Change on the card to shorten it.'],
    ['pt-BR', 'O envio está esperando: a nota da D1 está longa demais. O dashboard do Hermes em execução aceita no máximo 500 caracteres. Use Alterar no cartão para encurtar.'],
  ]) {
    const { env, api, pane } = await openDecisions(range(2), { language })
    await FORMS.choose.open(pane, 1)
    await write(pane, 1, 'x'.repeat(900))
    await press(pane, 1, 'decide')
    await press(pane, 2, 'agree')
    assert.equal(bar(pane, 'send').disabled, false)
    api.noteMax = null
    const next = await reload(env)
    const line = () => next.pane.querySelector('[data-decisions-long]')
    assert.deepEqual([bar(next.pane, 'send').disabled, textOf(line())], [true, held])
    assert.equal(bar(next.pane, 'send').getAttribute('aria-describedby').split(' ').includes(line().id), true)
    await press(next.pane, 1, 'change')
    assert.equal(area(next.pane, 1).value.length, 900)
    await write(next.pane, 1, 'x'.repeat(500))
    await press(next.pane, 1, 'decide')
    assert.deepEqual([bar(next.pane, 'send').disabled, line() === null], [false, true])
    await click(bar(next.pane, 'send'))
    assert.deepEqual(items(api)[0].map(({ n, note }) => [n, note?.length]), [[1, 500], [2, undefined]])
    await cleanup()
    next.env.unload()
  }
})

test('long marked answers and open forms survive another tab, a hidden pane and a reload', async () => {
  const { env, pane, api } = await openDecisions(range(50))
  const text = (n) => `${n}:`.padEnd(LONGEST, 'é')
  for (let n = 1; n <= 48; n += 1) {
    await FORMS.choose.open(pane, n)
    await write(pane, n, text(n))
    await press(pane, n, 'decide')
  }
  await FORMS.choose.open(pane, 49)
  await write(pane, 49, `${text(49)} and more`)
  await FORMS.context.open(pane, 50)
  await write(pane, 50, `${text(50)} and more`)
  const holds = (shown, when) => {
    assert.equal(shown.querySelectorAll('[data-decision][data-staged="other"]').length, 48, when)
    assert.deepEqual([49, 50].map((n) => area(shown, n).value), [49, 50].map((n) => `${text(n)} and more`), when)
    assert.deepEqual([control(shown, 49, 'decide').disabled, control(shown, 50, 'context-send').disabled], [true, true], when)
  }
  await click(pane.querySelector('[data-tab="board"]'))
  await click(pane.querySelector('[data-tab="decisions"]'))
  holds(pane, 'after another tab')
  for (const isHidden of [true, false]) {
    await setDocumentHidden(isHidden)
    await settle()
  }
  await env.tick()
  holds(pane, 'after a hidden window')
  const next = await reload(env)
  holds(next.pane, 'after a reload')
  await click(bar(next.pane, 'send'))
  assert.deepEqual(items(api)[0].map(({ note }) => note), Array.from({ length: 48 }, (_, i) => text(i + 1)))
})
