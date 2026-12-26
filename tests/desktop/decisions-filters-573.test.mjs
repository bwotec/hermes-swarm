// Subjects, order, search and filters over the open Decisions. They are only a view: nothing here may
// change what is chosen, counted or sent. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, makeCtx, member, mount, openPane, select, settle, setup, textOf, type } from './harness.mjs'
import { decision, lostAnswer, openDecisions, serveDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = (pane, n, name) => click(control(pane, n, name))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const filter = (pane, name) => pane.querySelector(`[data-decisions-filter="${name}"]`)
const has = (pane, name) => filter(pane, name) !== null
const order = (pane) => [...pane.querySelectorAll('[data-decisions-open-list] > [data-decision]')].map((el) => Number(el.getAttribute('data-decision')))
const subjects = (pane) => [...pane.querySelectorAll('[data-decisions-subject]')].map((el) => `${textOf(el)}${el.getAttribute('aria-pressed') === 'true' ? '*' : ''}`)
const subject = (pane, name) => [...pane.querySelectorAll('[data-decisions-subject]')].find((el) => textOf(el).replace(/ \d+$/, '') === name)
const count = (pane) => textOf(pane.querySelector('[data-decisions-count]'))
const hidden = (pane) => textOf(pane.querySelector('[data-decisions-hidden]')).replaceAll('\u2060', '')
const tabText = (pane) => textOf(pane.querySelector('[data-tab="decisions"]'))
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const noteOf = (pane, n) => card(pane, n)?.querySelector('textarea')?.value ?? null
const checked = (pane, n) => [...card(pane, n).querySelectorAll('input:checked')].map((el) => el.value)
const search = (pane, text) => type(filter(pane, 'search'), text)
const situation = async (pane, value) => { await select(filter(pane, 'situation'), value); await settle() }
const sort = async (pane, value) => { await select(filter(pane, 'order'), value); await settle() }
const focusedCard = () => document.activeElement?.getAttribute('data-decision') ?? null
/** Press a control by keyboard: it has the focus first. */
const pressFocused = async (pane, n, name) => {
  control(pane, n, name).focus()
  await press(pane, n, name)
}
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
const pointer = async (el, name) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent(name, { bubbles: true, button: 0, relatedTarget: document.body })) })
  await settle()
}
/** A fresh plugin instance on the same backend: a reload, or with its own `storage` another Desktop. */
async function reopen(env, storage = env.ctx.storage) {
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  next.ctx.storage = storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}
/** The last value stored for the Decisions, in `kept.value`. */
function watchStorage(env) {
  const kept = { value: null }
  const { set, remove } = env.ctx.storage
  env.ctx.storage.set = (key, value) => {
    if (key.startsWith('decisions.')) kept.value = structuredClone(value)
    set(key, value)
  }
  env.ctx.storage.remove = (key) => {
    if (key.startsWith('decisions.')) kept.value = null
    remove?.(key)
  }
  return kept
}
const five = () => [
  decision(1, { subject: 'Tests', title: 'Keep the cache?', summary: 'It saves 20 seconds.' }),
  decision(2, { subject: 'tests', blocks: 'D4\nissue 9' }),
  decision(3, { title: 'Ação rápida?', blocks: 'the release' }),
  decision(4, { subject: 'Board', rev: 2, updated_at: 1_800_000_400 }),
  decision(5, { subject: 'Release', summary: 'Publish the GUIDE' }),
]

// == Subjects ===================================================================================

test('one button per subject with its open cards, case ignored, plus All and No subject; several can be on', async () => {
  for (const [language, all, none] of [['en', 'All', 'No subject'], ['pt-BR', 'Todos', 'Sem assunto']]) {
    const { env, pane } = await openDecisions(five(), { language })
    const plain = [`${all} 5`, 'Board 1', 'Release 1', 'Tests 2', `${none} 1`]
    assert.deepEqual(subjects(pane), [`${plain[0]}*`, ...plain.slice(1)])
    await click(subject(pane, 'Tests'))
    assert.deepEqual([order(pane), subjects(pane)], [[1, 2], [...plain.slice(0, 3), 'Tests 2*', plain[4]]])
    await click(subject(pane, none))
    assert.deepEqual(order(pane), [1, 2, 3], `${language}: both`)
    await click(subject(pane, 'Tests'))
    assert.deepEqual(order(pane), [3])
    await click(subject(pane, all))
    assert.deepEqual([order(pane), subjects(pane)[0]], [[1, 2, 3, 4, 5], `${all} 5*`])
    assert.equal(subject(pane, all).closest('[role="group"]').getAttribute('aria-label'), language === 'en' ? 'Subjects' : 'Assuntos')
    await cleanup()
    env.unload()
  }
})

test('the card shows its subject and what it unblocks on a line below the title; without them, no line', async () => {
  for (const [language, two, one, items] of [
    ['en', 'Unblocks 2', 'Unblocks 1', 'Blocks: D4 · issue 9'],
    ['pt-BR', 'Destrava 2', 'Destrava 1', 'Bloqueia: D4 · issue 9'],
  ]) {
    const { env, pane } = await openDecisions([...five(), decision(6)], { language })
    const tags = (n) => textOf(card(pane, n).querySelector('[data-decision-tags]'))
    assert.deepEqual([1, 2, 3, 6].map(tags), ['Tests', `tests ${two}`, one, ''])
    assert.equal(textOf(card(pane, 2)).includes(items), true, textOf(card(pane, 2)))
    assert.match(textOf(card(pane, 2)), /^D2 Question 2 .*tests/, 'the title keeps its line')
    assert.equal(/Unblocks|Destrava|Blocks|Bloqueia/.test(textOf(card(pane, 6))), false)
    await cleanup()
    env.unload()
  }
})

test('a subject is shown as text, whatever it holds', async () => {
  const odd = ['Ação "x" @all #1', '<b>bold</b> {n}', '🐜🐜 emoji', 'דחוף מאוד']
  const { pane } = await openDecisions(odd.map((name, i) => decision(i + 1, { subject: name })))
  for (const [i, name] of odd.entries()) {
    await click(subject(pane, 'All'))
    await click(subject(pane, name))
    assert.deepEqual(order(pane), [i + 1], name)
    assert.equal(textOf(card(pane, i + 1).querySelector('[data-decision-tags]')), name)
  }
})

test('no subject on any card shows no subject row; fewer than two open cards, or a closed Swarm, no new control', async () => {
  const { env, api, pane } = await openDecisions([decision(1), decision(2)])
  assert.deepEqual([subjects(pane), has(pane, 'search'), has(pane, 'situation'), has(pane, 'order')], [[], true, true, true])
  api.patch(1, { subject: 'Tests' })
  await env.tick()
  await click(subject(pane, 'Tests'))
  await search(pane, 'question')
  assert.deepEqual(order(pane), [1])
  api.withdraw(1)
  await env.tick()
  assert.deepEqual([subjects(pane), has(pane, 'search'), order(pane)], [[], false, [2]], 'a lone card is never hidden')
  assert.equal(count(pane), '0 of 1 chosen')
  await cleanup()
  env.unload()
  const closed = await openDecisions(five(), { state: 'closed' })
  assert.deepEqual([subjects(closed.pane), has(closed.pane, 'search'), order(closed.pane)], [[], false, [1, 2, 3, 4, 5]])
})

// == Order ======================================================================================

test('each order, with equal cards by number, in both languages', async () => {
  const at = (n) => ({ created_at: 1_800_000_000 + n })
  const cards = [
    decision(1, { ...at(9), subject: 'Zoom', updated_at: 5 }),
    decision(2, { ...at(1), blocks: 'one thing', updated_at: 9 }),
    decision(3, { ...at(9), subject: 'ação', updated_at: 5, blocks: 'a\n\n b \nc' }),
    decision(4, { ...at(5), subject: 'Zoom', updated_at: 7 }),
    decision(5, { ...at(5), blocks: 'x', updated_at: 7 }),
  ]
  const expected = { number: [1, 2, 3, 4, 5], unblocks: [3, 2, 5, 1, 4], newest: [1, 3, 4, 5, 2], updated: [2, 4, 5, 1, 3], subject: [3, 1, 4, 2, 5] }
  for (const [language, label, names] of [
    ['en', 'Order', ['Number', 'Unblocks most', 'Newest', 'Recently updated', 'Subject']],
    ['pt-BR', 'Ordem', ['Número', 'Destrava mais', 'Mais novas', 'Atualizadas há pouco', 'Assunto']],
  ]) {
    const { env, pane } = await openDecisions(cards, { language })
    assert.equal(filter(pane, 'order').getAttribute('aria-label'), label)
    assert.deepEqual([...filter(pane, 'order').options].map((o) => o.text), names)
    assert.equal(filter(pane, 'order').value, 'number')
    for (const [value, numbers] of Object.entries(expected)) {
      await sort(pane, value)
      assert.deepEqual(order(pane), numbers, value)
    }
    assert.equal(has(pane, 'clear'), false, 'an order is no filter')
    await cleanup()
    env.unload()
  }
})

// == Filters ====================================================================================

test('the search reads the number, the title, the summary and the subject, without case or accents, and asks nothing', async () => {
  const { env, pane } = await openDecisions(five())
  const before = env.calls.length
  for (const [text, numbers] of [['d4', [4]], ['cache', [1]], ['ACAO RAPIDA', [3]], ['guide', [5]], ['tests', [1, 2]], ['seconds tests', [1]], ['  ', [1, 2, 3, 4, 5]], ['(', []]]) {
    await search(pane, text)
    assert.deepEqual(order(pane), numbers, text)
  }
  assert.equal(env.calls.length, before)
})

test('each situation shows its cards', async () => {
  const { pane } = await openDecisions([...five(), decision(6, { context: { rev: 1, seq: 9, asked_at: 1, wants: ['today'], note: null, lead_read: true } })])
  await press(pane, 1, 'agree')
  for (const [value, numbers] of [['unmarked', [2, 3, 4, 5, 6]], ['marked', [1]], ['updated', [4]], ['waiting', [6]], ['all', [1, 2, 3, 4, 5, 6]]]) {
    await situation(pane, value)
    assert.deepEqual(order(pane), numbers, value)
  }
})

test('subject, situation and search combine; the bar says how many are shown, and one button clears them all', async () => {
  for (const [language, label, said, clear, nothing, options] of [
    ['en', 'Situation', '1 of 5 chosen · showing 1', 'Clear filters', /No open Decision matches these filters\./, ['all', 'not chosen', 'chosen', 'updated', 'waiting for the Lead']],
    ['pt-BR', 'Situação', '1 de 5 marcadas · mostrando 1', 'Limpar filtros', /Nenhuma decisão aberta combina com estes filtros\./, ['todas', 'não marcadas', 'marcadas', 'atualizadas', 'esperando o Lead']],
  ]) {
    const { env, pane } = await openDecisions(five(), { language })
    assert.equal(filter(pane, 'situation').getAttribute('aria-label'), label)
    assert.deepEqual([...filter(pane, 'situation').options].map((o) => o.text), options)
    await press(pane, 1, 'agree')
    await sort(pane, 'newest')
    await click(subject(pane, 'Tests'))
    assert.deepEqual(order(pane), [2, 1])
    await search(pane, 'question')
    await situation(pane, 'unmarked')
    assert.deepEqual([order(pane), count(pane)], [[2], said])
    await search(pane, 'nothing like this')
    assert.deepEqual(order(pane), [])
    assert.match(textOf(pane.querySelector('[data-decisions-no-match]')), nothing)
    assert.deepEqual([textOf(filter(pane, 'clear')), textOf(filter(pane, 'clear-empty'))], [clear, clear])
    await click(filter(pane, 'clear-empty'))
    assert.deepEqual([order(pane), has(pane, 'clear'), filter(pane, 'search').value, filter(pane, 'situation').value], [[5, 4, 3, 2, 1], false, '', 'all'])
    assert.equal(document.activeElement === filter(pane, 'search'), true, 'the focus is not lost with the button')
    assert.equal(filter(pane, 'order').value, 'newest', 'the order is no filter')
    await cleanup()
    env.unload()
  }
})

test('no filter changes a count: not in the tab, nor in the chip, nor in the list of Swarms', async () => {
  const { env, pane } = await openDecisions(five())
  const counts = async () => {
    await env.tick()
    const chip = await mount(env.contribution('statusBar.right').render())
    return [tabText(pane), chip.querySelector('button').getAttribute('title')]
  }
  const before = await counts()
  await search(pane, 'cache')
  await click(subject(pane, 'Tests'))
  assert.deepEqual(await counts(), before)
  await click(button(pane, /Swarms/))
  assert.match(textOf(pane.querySelector('[data-row-decisions]')), /^5 decisions/)
})

// == Safety =====================================================================================

test('Select recommended acts on the cards shown and says so; clearing the filter chooses nothing more', async () => {
  for (const [language, all, shown] of [['en', 'Select all recommended', 'Select recommended shown'], ['pt-BR', 'Marcar as recomendadas', 'Marcar recomendadas mostradas']]) {
    const { env, pane } = await openDecisions(five(), { language })
    assert.equal(textOf(bar(pane, 'all')), all)
    await click(subject(pane, 'Tests'))
    assert.equal(textOf(bar(pane, 'all')), shown)
    await click(bar(pane, 'all'))
    assert.equal(bar(pane, 'all').disabled, true, 'nothing left among the shown')
    await click(filter(pane, 'clear'))
    assert.deepEqual([staged(pane), textOf(bar(pane, 'all')), bar(pane, 'all').disabled], [['1:A', '2:A'], all, false])
    await click(bar(pane, 'undo'))
    assert.deepEqual(staged(pane), [], 'one step back')
    await cleanup()
    env.unload()
  }
})

test('Send sends every chosen answer, byte for byte as without a filter, and the bar names the hidden ones first', async () => {
  const bodies = []
  for (const filtered of [false, true]) {
    const { env, api, pane } = await openDecisions([...five(), decision(6), decision(7), decision(8), decision(9)])
    for (const n of [1, 2, 3, 5, 6, 7]) await press(pane, n, 'agree')
    await press(pane, 9, 'choose')
    await click(card(pane, 9).querySelector('input[value="other"]'))
    await write(pane, 9, 'later')
    await press(pane, 9, 'decide')
    assert.equal(hidden(pane), '')
    if (filtered) {
      await sort(pane, 'subject')
      await click(subject(pane, 'Tests'))
      assert.equal(hidden(pane), 'The filters hide 5 chosen answers that Send includes too: D3, D5–D7, D9.')
      assert.equal(bar(pane, 'send').getAttribute('aria-describedby').split(' ').includes(pane.querySelector('[data-decisions-hidden]').id), true)
    }
    assert.equal(textOf(bar(pane, 'send')), 'Send 7 answers')
    await click(bar(pane, 'send'))
    bodies.push(JSON.stringify(api.sends[0].items))
    if (filtered) assert.deepEqual([order(pane), hidden(pane)], [[], ''], 'the filter still hides the two that are left')
    await cleanup()
    env.unload()
  }
  assert.equal(bodies[1], bodies[0])
})

test('the line about hidden answers in Portuguese, for one and for more', async () => {
  const { pane } = await openDecisions(five(), { language: 'pt-BR' })
  await press(pane, 3, 'agree')
  await click(subject(pane, 'Board'))
  assert.equal(hidden(pane), 'Os filtros escondem 1 resposta marcada, que também vai no envio: D3.')
  await click(subject(pane, 'Todos'))
  await press(pane, 5, 'agree')
  await click(subject(pane, 'Board'))
  assert.equal(hidden(pane), 'Os filtros escondem 2 respostas marcadas, que também vão no envio: D3, D5.')
})

test('open forms, notes, marks and an unconfirmed Send survive every order and filter, on shown and hidden cards', async () => {
  const { env, api, pane } = await openDecisions([1, 2, 3, 4, 5, 6].map((n) => decision(n, { subject: n % 2 ? 'Odd' : 'Even' })))
  await press(pane, 1, 'agree')
  await press(pane, 2, 'agree')
  api.onSend = () => { throw lostAnswer() } // it never arrived
  await click(bar(pane, 'send'))
  api.onSend = null
  assert.equal(textOf(bar(pane, 'send')), 'Try again')
  await press(pane, 3, 'choose')
  await click(card(pane, 3).querySelector('input[value="other"]'))
  await write(pane, 3, 'half written')
  await press(pane, 4, 'context')
  await click(card(pane, 4).querySelector('input[value="video"]'))
  await write(pane, 4, 'show me')
  await press(pane, 5, 'refuse')
  await click(card(pane, 5).querySelector('input[value="discard"]'))
  await write(pane, 5, 'not now')
  const state = (p) => [staged(p), checked(p, 3), noteOf(p, 3), checked(p, 4), noteOf(p, 4), checked(p, 5), noteOf(p, 5), textOf(bar(p, 'send'))]
  const before = state(pane)
  assert.deepEqual(before, [['1:A', '2:A'], ['other'], 'half written', ['video'], 'show me', ['discard'], 'not now', 'Try again'])
  for (const go of [() => click(subject(pane, 'Odd')), () => click(subject(pane, 'Even')), () => search(pane, 'zzz'), () => situation(pane, 'marked'), () => situation(pane, 'waiting')]) {
    await go()
    await env.tick()
    await click(filter(pane, 'clear'))
    assert.deepEqual(state(pane), before)
  }
  for (const value of ['unblocks', 'newest', 'updated', 'subject', 'number']) {
    await sort(pane, value)
    assert.deepEqual([...state(pane)[0]].sort(), before[0], value)
    assert.deepEqual(state(pane).slice(1), before.slice(1), value)
  }
  await search(pane, 'zzz')
  assert.match(hidden(pane), /2 chosen answers .*D1, D2\./)
  await click(bar(pane, 'send'))
  assert.deepEqual(api.sends[1], api.sends[0], 'the same batch again')
  assert.equal(hidden(pane), '')
  await click(filter(pane, 'clear'))
  assert.deepEqual(state(pane).slice(1, 7), before.slice(1, 7))
})

test('while a Send is unconfirmed the bar names only what that Send holds, then the answers marked after it', async () => {
  const { api, pane } = await openDecisions(five())
  await press(pane, 1, 'agree')
  api.onSend = () => { throw lostAnswer() }
  await click(bar(pane, 'send'))
  api.onSend = null
  await press(pane, 5, 'agree')
  await click(subject(pane, 'Board'))
  assert.deepEqual([textOf(bar(pane, 'send')), hidden(pane)], ['Try again', 'The filters hide 1 chosen answer that Send includes too: D1.'])
  await click(bar(pane, 'send'))
  assert.deepEqual([textOf(bar(pane, 'send')), hidden(pane)], ['Send 1 answer', 'The filters hide 1 chosen answer that Send includes too: D5.'])
})

test('opening Change on a chosen card keeps the card in both Chosen and Not chosen', async () => {
  const { pane } = await openDecisions([decision(1), decision(2)])
  await press(pane, 1, 'agree')
  await situation(pane, 'marked')
  await press(pane, 1, 'change')
  assert.deepEqual([order(pane), checked(pane, 1)], [[1], ['A']])
  await situation(pane, 'unmarked')
  assert.deepEqual(order(pane), [1, 2])
  await press(pane, 1, 'cancel')
  assert.deepEqual(order(pane), [2], 'chosen again, so it leaves')
})

test('while Not chosen is on, a chosen card leaves, the focus goes to the next one, and Undo brings it back', async () => {
  const { pane } = await openDecisions([decision(1), decision(2), decision(3)])
  await situation(pane, 'unmarked')
  await pressFocused(pane, 2, 'agree')
  assert.deepEqual([order(pane), focusedCard()], [[1, 3], '3'])
  await pressFocused(pane, 3, 'agree')
  assert.deepEqual([order(pane), focusedCard()], [[1], '1'], 'after the last one, the one before')
  await pressFocused(pane, 1, 'agree')
  assert.deepEqual([order(pane), document.activeElement === filter(pane, 'clear')], [[], true], 'with none left, the button that shows them again')
  assert.match(hidden(pane), /3 chosen answers .*D1–D3\./)
  await click(bar(pane, 'undo'))
  assert.deepEqual(order(pane), [1])
  await click(bar(pane, 'undo'))
  await click(bar(pane, 'undo'))
  assert.deepEqual([order(pane), staged(pane)], [[1, 2, 3], []])
})

test('no card moves under a pressed mouse button: a change of the list waits for the click', async () => {
  const { env, api, pane } = await openDecisions(five())
  await sort(pane, 'newest')
  await situation(pane, 'unmarked')
  const agree = control(pane, 5, 'agree')
  await pointer(agree, 'pointerdown')
  api.add(decision(6))
  await env.tick()
  assert.deepEqual(order(pane), [5, 4, 3, 2, 1], 'the new card would push the others down')
  await click(agree)
  assert.deepEqual([order(pane), count(pane)], [[6, 4, 3, 2, 1], '1 of 6 chosen · showing 5'])
  await pointer(control(pane, 4, 'agree'), 'pointerdown')
  api.add(decision(7))
  await env.tick()
  assert.deepEqual(order(pane), [6, 4, 3, 2, 1])
  await pointer(control(pane, 4, 'agree'), 'pointerout')
  assert.deepEqual(order(pane), [7, 6, 4, 3, 2, 1], 'released away from the list')
})

// == What changes under a filter ================================================================

test('the last card of a filter answered, withdrawn or revised away leaves an explained empty list', async () => {
  for (const [name, go] of [
    ['withdrawn', ({ api }) => api.withdraw(4)],
    ['answered elsewhere', ({ api }) => api.patch(4, { status: 'answered', answer: { choice: 'A', followed_recommendation: true, note: null }, answer_seq: 9, answered_at: 1_800_000_600 })],
    ['sorted elsewhere', ({ api }) => api.patch(4, { subject: 'Tests' })],
    ['answered here', async ({ pane }) => { await press(pane, 4, 'agree'); await click(bar(pane, 'send')) }],
  ]) {
    const opened = await openDecisions(five())
    const { env, pane } = opened
    await click(subject(pane, 'Board'))
    assert.deepEqual(order(pane), [4])
    await go(opened)
    await env.tick()
    assert.deepEqual([order(pane), subjects(pane).includes('Board 0*')], [[], true], name)
    assert.match(textOf(pane.querySelector('[data-decisions-no-match]')), /Clear filters/)
    await click(subject(pane, 'Board'))
    assert.equal(subjects(pane).some((text) => text.startsWith('Board')), false, `${name}: taken off, it is gone`)
    assert.equal(order(pane).length > 3, true)
    await cleanup()
    env.unload()
  }
})

test('a new Decision that does not match stays hidden and is counted', async () => {
  const { env, api, pane } = await openDecisions(five())
  await click(subject(pane, 'Tests'))
  api.add(decision(6, { subject: 'Board' }))
  await env.tick()
  assert.deepEqual([order(pane), count(pane), tabText(pane)], [[1, 2], '0 of 6 chosen · showing 2', 'Decisions 6'])
  assert.equal(subjects(pane).includes('Board 2'), true)
})

test('a classification arrives without touching a mark, a form or a request for context', async () => {
  const waits = { context: { rev: 1, seq: 9, asked_at: 1, wants: ['today'], note: null, lead_read: true } }
  const { env, api, pane } = await openDecisions([decision(1), decision(2), decision(3, waits)])
  await press(pane, 1, 'agree')
  await press(pane, 2, 'choose')
  await click(card(pane, 2).querySelector('input[value="other"]'))
  await write(pane, 2, 'half written')
  for (const n of [1, 2, 3]) api.patch(n, { subject: 'Tests', blocks: 'D9' })
  await env.tick()
  assert.deepEqual([staged(pane), checked(pane, 2), noteOf(pane, 2)], [['1:A'], ['other'], 'half written'])
  assert.match(textOf(card(pane, 3)), /You asked for context/)
  assert.equal(/Changed since|Updated after/.test(textOf(pane)), false)
  await situation(pane, 'updated')
  assert.deepEqual(order(pane), [], 'none counts as updated')
})

// == Kept on this computer ======================================================================

test('order and filters are kept per Swarm across a tab change and a reload, and stored only when set', async () => {
  const opened = await openDecisions(five())
  const kept = watchStorage(opened.env)
  let { env, pane } = opened
  await press(pane, 1, 'agree')
  assert.deepEqual(Object.keys(kept.value), ['picks', 'forms', 'pending', 'sent'], 'nothing new without a view')
  await sort(pane, 'newest')
  await click(subject(pane, 'Tests'))
  await search(pane, 'question')
  await situation(pane, 'unmarked')
  const shown = (p) => [order(p), filter(p, 'order').value, filter(p, 'situation').value, filter(p, 'search').value, subjects(p).filter((text) => text.endsWith('*'))]
  const before = shown(pane)
  assert.deepEqual(before, [[2], 'newest', 'unmarked', 'question', ['Tests 2*']])
  await click(pane.querySelector('[data-tab="board"]'))
  await click(pane.querySelector('[data-tab="decisions"]'))
  assert.deepEqual(shown(pane), before)
  ;({ env, pane } = await reopen(env))
  assert.deepEqual(shown(pane), before)
  await cleanup()
  env.fake.profile.set('work')
  pane = await showDecisions(env)
  assert.deepEqual(shown(pane), [[1, 2, 3, 4, 5], 'number', 'all', '', ['All 5*']], 'another profile has its own')
})

test('two Swarms keep their own filters', async () => {
  const env = await setup({
    language: 'en',
    swarms: ['Ship', 'Dock'].map((title, i) => ({ id: `sw${i + 1}`, title, members: [member('coordinator', { role: 'coordinator' })], posts: [{ text: 'hi' }] })),
  })
  serveDecisions(env.backend, 'sw1', five())
  serveDecisions(env.backend, 'sw2', five())
  const pane = await openPane(env)
  const show = async (title) => {
    if (button(pane, /Swarms/)) await click(button(pane, /Swarms/))
    await click(button(pane, title))
    await env.tick()
    await click(pane.querySelector('[data-tab="decisions"]'))
  }
  await click(button(pane, /Ship/))
  await env.tick()
  await click(pane.querySelector('[data-tab="decisions"]'))
  await click(subject(pane, 'Tests'))
  await show(/Dock/)
  assert.deepEqual(order(pane), [1, 2, 3, 4, 5])
  await search(pane, 'guide')
  await show(/Ship/)
  assert.deepEqual([order(pane), filter(pane, 'search').value], [[1, 2], ''])
})

test('another Desktop has its own view, and a stored one that makes no sense is ignored', async () => {
  const { env, pane } = await openDecisions(five())
  await click(subject(pane, 'Tests'))
  const stored = new Map()
  const storage = { get: (key, fallback) => (key.startsWith('decisions.') ? { view: { order: 'x', situation: 7, search: null, subjects: [3, 'Board'] } } : (stored.get(key) ?? fallback)), set: (key, value) => stored.set(key, value), remove: (key) => stored.delete(key) }
  const other = await reopen(env, storage)
  assert.deepEqual([order(other.pane), filter(other.pane, 'order').value, filter(other.pane, 'situation').value], [[4], 'number', 'all'])
})

test('a stored subject that no card has any more is shown with 0, and an older backend without subjects explains itself', async () => {
  const { env, api, pane } = await openDecisions(five())
  await click(subject(pane, 'Board'))
  for (const d of api.items) delete d.subject
  const older = await reopen(env)
  assert.deepEqual([order(older.pane), subjects(older.pane)], [[], []])
  assert.match(textOf(older.pane.querySelector('[data-decisions-no-match]')), /No open Decision matches these filters\. ?Clear filters/)
  await click(filter(older.pane, 'clear-empty'))
  assert.deepEqual(order(older.pane), [1, 2, 3, 4, 5])
})

test('closing the Swarm forgets its view', async () => {
  const { env, api, pane } = await openDecisions(five())
  const kept = watchStorage(env)
  await search(pane, 'cache')
  assert.equal(kept.value.view.search, 'cache')
  env.backend.swarm('sw1').state = 'closed'
  for (const d of api.items) Object.assign(d, { status: 'withdrawn', withdrawn_at: 1_800_000_500, withdraw_reason: 'Swarm closed' })
  env.backend.swarm('sw1').rev += 1
  await env.tick()
  assert.deepEqual([kept.value, has(pane, 'search')], [null, false])
})

test('50 cards with 50 subjects, and with one', async () => {
  for (const [subjectOf, buttons] of [[(n) => `Subject number ${n} of them`.slice(0, 24), 51], [() => 'Tests', 2]]) {
    const { env, pane } = await openDecisions(Array.from({ length: 50 }, (_, i) => decision(i + 1, { subject: subjectOf(i + 1) })))
    assert.deepEqual([order(pane).length, subjects(pane).length], [50, buttons])
    await click(pane.querySelectorAll('[data-decisions-subject]')[1])
    assert.equal(order(pane).length, buttons === 51 ? 1 : 50)
    await cleanup()
    env.unload()
  }
})
