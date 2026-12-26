// A text written on one Decision is stored on that Decision, and every open form says which one it is. The numbers
// here share a digit on purpose: D4 beside D44, and D1 beside D10 to D19.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, makeCtx, select, settle, textOf } from './harness.mjs'
import { decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const LANGUAGES = ['en', 'pt-BR']
const TITLE = 'Tell a Member in the middle of its work that somebody called it on the Board? '.repeat(2).trim().slice(0, 120)
const pair = () => [decision(4), decision(44, { title: TITLE })]
const card = (pane, n) => pane.querySelector(`[data-decisions-open-list] > [data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = (pane, n, name) => click(control(pane, n, name))
const input = (pane, n, value) => card(pane, n).querySelector(`input[value="${value}"]`)
const marked = (pane, n) => [...card(pane, n).querySelectorAll('input:checked')].map((el) => el.value)
const area = (pane, n) => card(pane, n)?.querySelector('textarea') ?? null
const noteOf = (pane, n) => area(pane, n)?.value ?? null
const fieldName = (pane, n) => textOf(area(pane, n).closest('label'))
const nameOf = (el) => el.getAttribute('aria-label') ?? textOf(el)
const items = (api) => api.sends.map((body) => body.items)
const focused = () => {
  const el = document.activeElement
  const n = el?.closest('[data-decision]')?.getAttribute('data-decision')
  return `D${n} ${el?.tagName === 'TEXTAREA' ? 'text' : el?.getAttribute('data-decision-control')}`
}
async function write(pane, n, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area(pane, n), value)
    area(pane, n).dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
/** Another window on the storage of `env`, or after `cleanup` the same one after a reload. */
async function another(env) {
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}
const done = async (env) => {
  await cleanup()
  env.unload()
}

// == The way to ask while the options are on screen ==============================================

test('the open Choose form keeps Ask for context, whatever is marked, so no other card has the only one', async () => {
  for (const [language, label] of [['en', 'Ask for context'], ['pt-BR', 'Pedir contexto']]) {
    const { env, pane } = await openDecisions(pair(), { language })
    await press(pane, 44, 'choose')
    const asks = () => [...pane.querySelectorAll('[data-decision-control="context"]')].map((el) => [el.closest('[data-decision]').getAttribute('data-decision'), textOf(el)])
    for (const choice of ['A', 'B', 'other']) {
      await click(input(pane, 44, choice))
      assert.deepEqual(asks(), [['4', label], ['44', label]], `${language} ${choice}`)
    }
    await done(env)
  }
})

test('Ask for context moves the text of the Choose form, sends nothing by itself, and Cancel brings the form back', async () => {
  const { env, api, pane } = await openDecisions(pair())
  await press(pane, 44, 'choose')
  await click(input(pane, 44, 'B'))
  await write(pane, 44, 'Why off by default?')
  await press(pane, 44, 'context')
  assert.deepEqual([marked(pane, 44), noteOf(pane, 44), focused()], [['question'], 'Why off by default?', 'D44 text'])
  await press(pane, 44, 'cancel')
  assert.deepEqual([marked(pane, 44), noteOf(pane, 44), focused()], [['B'], 'Why off by default?', 'D44 context'])
  assert.deepEqual([items(api), noteOf(pane, 4)], [[], null])

  await press(pane, 44, 'context')
  await press(pane, 44, 'context-send')
  assert.deepEqual(items(api), [[{ n: 44, rev: 1, choice: 'context', wants: ['question'], note: 'Why off by default?' }]])
  assert.deepEqual([control(pane, 44, 'decide') === null, control(pane, 44, 'agree') === null], [true, false], 'the recorded question closes the Choose form')
  await env.tick()
  assert.deepEqual(api.items.map((d) => [d.n, d.context?.note ?? null]), [[4, null], [44, 'Why off by default?']])
})

test('without a text the form opens as on the closed card, on the first wish or with the last request', async () => {
  const { api, pane } = await openDecisions([decision(4), decision(44, { context: { rev: 1, seq: 9, asked_at: 1, wants: ['today'], note: 'Before and after', lead_read: true } })])
  for (const n of [4, 44]) {
    await press(pane, n, 'context')
    const closed = [marked(pane, n), noteOf(pane, n), focused()]
    await press(pane, n, 'cancel')
    await press(pane, n, 'choose')
    await press(pane, n, 'context')
    assert.deepEqual([marked(pane, n), noteOf(pane, n), focused()], closed, `D${n}`)
  }
  await press(pane, 44, 'cancel')
  await write(pane, 44, 'And the cost?')
  await press(pane, 44, 'context')
  assert.deepEqual([marked(pane, 44), noteOf(pane, 44)], [['question', 'today'], 'And the cost?'], 'the new text replaces the old one')
  assert.deepEqual(items(api), [])
})

test('the second click on Ask for context sends nothing: the button that sends may lie under the pointer', async () => {
  const { api, pane } = await openDecisions(pair())
  await press(pane, 44, 'choose')
  await write(pane, 44, 'why?')
  const mouse = async (el, detail) => {
    for (const name of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      await act(async () => { el.dispatchEvent(new window.MouseEvent(name, { bubbles: true, cancelable: true, button: 0, detail })) })
      await settle()
    }
  }
  await mouse(control(pane, 44, 'context'), 1)
  await mouse(control(pane, 44, 'context-send'), 2)
  assert.deepEqual([items(api), noteOf(pane, 44)], [[], 'why?'])
  await mouse(control(pane, 44, 'context-send'), 1)
  assert.deepEqual(items(api).flat().map(({ n }) => n), [44])
})

// == The name of the Decision on its forms =======================================================

const FORMS = {
  context: { send: 'context-send', en: ['Send request about D44'], 'pt-BR': ['Enviar pedido sobre a D44'] },
  refuse: {
    send: 'refuse-send',
    en: ['Refuse D44', ['options', 'Ask for other options for D44'], ['discard', 'Discard D44']],
    'pt-BR': ['Recusar a D44', ['options', 'Pedir outras opções para a D44'], ['discard', 'Descartar a D44']],
  },
  choose: {
    send: 'decide',
    en: ['Decide D44: A', ['B', 'Decide D44: B'], ['other', 'Decide D44: Other']],
    'pt-BR': ['Decidir D44: A', ['B', 'Decidir D44: B'], ['other', 'Decidir D44: Outra']],
  },
}

test('each form names its Decision beside the text field, in the name of the field too, and on the button that sends', async () => {
  for (const language of LANGUAGES) for (const [opener, form] of Object.entries(FORMS)) {
    const { env, pane } = await openDecisions(pair(), { language })
    await press(pane, 4, opener)
    await press(pane, 44, opener)
    assert.equal(fieldName(pane, 44).startsWith(`D44 · ${TITLE} `), true, `${language} ${opener}: ${fieldName(pane, 44)}`)
    assert.equal(fieldName(pane, 4).startsWith('D4 · Question 4 '), true, fieldName(pane, 4))
    const [first, ...others] = form[language]
    const send = () => control(pane, 44, form.send)
    assert.deepEqual([textOf(send()), nameOf(send())], [first, first])
    for (const [value, text] of others) {
      await click(input(pane, 44, value))
      assert.deepEqual([textOf(send()), nameOf(send())], [text, text])
    }
    await done(env)
  }
})

test('a retry names its Decision too, and so does Decide with nothing chosen', async () => {
  for (const [language, retry, none] of [['en', 'Try again: D44', 'Decide D44'], ['pt-BR', 'Tentar de novo: D44', 'Decidir D44']]) {
    const { env, api, pane } = await openDecisions(pair(), { language })
    for (const [opener, send, value] of [['context', 'context-send', 'today'], ['refuse', 'refuse-send', 'options']]) {
      await press(pane, 44, opener)
      if (!input(pane, 44, value).checked) await click(input(pane, 44, value))
      api.loseNext = true
      await press(pane, 44, send)
      assert.equal(textOf(control(pane, 44, send)), retry)
      await press(pane, 44, send)
    }
    await press(pane, 44, 'choose')
    api.revise(44)
    await env.tick()
    assert.equal(textOf(control(pane, 44, 'decide')), none)
    await done(env)
  }
})

test('every button that opens a form has the id and its visible words in its accessible name', async () => {
  for (const language of LANGUAGES) {
    const { env, pane } = await openDecisions(pair(), { language })
    const check = (n, name) => {
      const el = control(pane, n, name)
      const [text, full] = [textOf(el), nameOf(el)]
      assert.equal(new RegExp(`\\bD${n}\\b`).test(full) && full.startsWith(text), true, `${language} ${name}: "${text}" is named "${full}"`)
    }
    for (const n of [4, 44]) {
      for (const name of ['choose', 'context', 'refuse']) check(n, name)
      await press(pane, n, 'choose')
      await click(input(pane, n, 'other'))
      for (const name of ['context', 'question']) check(n, name)
    }
    await done(env)
  }
})

// == No form and no text ever moves ==============================================================

const TEENS = [1, 4, ...Array.from({ length: 10 }, (_, i) => 10 + i), 44]
const OPENERS = ['context', 'refuse', 'choose']
/** Open one form per card, each with a text that carries its number. */
async function fill(pane, numbers) {
  for (const [i, n] of numbers.entries()) {
    await press(pane, n, OPENERS[i % 3])
    await write(pane, n, `text of D${n}.`)
  }
}
const KINDS = { context: 'context-send', refuse: 'refuse-send', choose: 'decide' }
const kept = (pane, numbers) => numbers.map((n) => [n, OPENERS.find((name) => control(pane, n, KINDS[name])) ?? null, noteOf(pane, n)])
const wanted = (numbers) => numbers.map((n) => [n, OPENERS[TEENS.indexOf(n) % 3], `text of D${n}.`])

test('a new list, an order, a filter, a revision, an answer elsewhere, a reload and a second window leave each text on its card', async () => {
  const { env, api, pane } = await openDecisions(TEENS.map((n) => decision(n)))
  await fill(pane, TEENS)
  const all = (at, numbers, why) => assert.deepEqual(kept(at, numbers), wanted(numbers), why)
  all(pane, TEENS, 'as written')
  api.add(decision(45))
  await env.tick()
  all(pane, TEENS, 'a new Decision')
  const filter = (name) => pane.querySelector(`[data-decisions-filter="${name}"]`)
  for (const order of ['newest', 'updated', 'number']) {
    await select(filter('order'), order)
    all(pane, TEENS, order)
  }
  api.revise(4, { summary: 'Another text.' })
  api.revise(10)
  await env.tick()
  all(pane, TEENS, 'two revisions')
  await select(filter('situation'), 'updated')
  assert.deepEqual([...pane.querySelectorAll('[data-decisions-open-list] > [data-decision]')].map((el) => Number(el.getAttribute('data-decision'))), [4, 10])
  all(pane, [4, 10], 'filtered')
  await select(filter('situation'), 'all')
  all(pane, TEENS, 'and back')
  api.patch(1, { status: 'answered', answer: { choice: 'A', followed_recommendation: true, note: null } })
  await env.tick()
  const left = TEENS.filter((n) => n !== 1)
  all(pane, left, 'D1 was answered in another place')
  const second = await another(env)
  all(second.pane, left, 'a second window')
  await cleanup()
  env.unload()
  second.env.unload()
  const again = await another(env)
  all(again.pane, left, 'a reload')
  assert.deepEqual(api.sends, [])
})

test('each request goes out for the card whose button sent it, in any order', async () => {
  const { env, api, pane } = await openDecisions(TEENS.map((n) => decision(n)))
  const order = [44, 4, 10, 1, 19, 11]
  for (const n of order) {
    await press(pane, n, 'context')
    await write(pane, n, `text of D${n}.`)
  }
  for (const n of order) {
    await press(pane, n, 'context-send')
    assert.deepEqual(items(api).at(-1), [{ n, rev: 1, choice: 'context', wants: [], note: `text of D${n}.` }])
  }
  await env.tick()
  assert.deepEqual(api.items.filter((d) => d.context).map((d) => [d.n, d.context.note]), [...order].sort((a, b) => a - b).map((n) => [n, `text of D${n}.`]))
})

test('Cancel on one card and a question from Other on the next one leave the other form as it is', async () => {
  const { api, pane } = await openDecisions(pair())
  await press(pane, 4, 'context')
  await write(pane, 4, 'about 4')
  await press(pane, 44, 'choose')
  await click(input(pane, 44, 'other'))
  await write(pane, 44, 'about 44')
  await press(pane, 44, 'question')
  assert.deepEqual([noteOf(pane, 4), noteOf(pane, 44), focused()], ['about 4', 'about 44', 'D44 text'])
  await press(pane, 4, 'cancel')
  assert.deepEqual([noteOf(pane, 4), noteOf(pane, 44), focused()], [null, 'about 44', 'D4 context'])
  await press(pane, 44, 'context-send')
  assert.deepEqual(items(api), [[{ n: 44, rev: 1, choice: 'context', wants: ['question'], note: 'about 44' }]])
})
