// An open Choose form. Until Decide or Cancel is pressed its Decision is in nothing the bar
// does (Select all recommended, the count, Send), and the bar says which cards are still open.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, makeCtx, mount, settle, textOf } from './harness.mjs'
import { decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = (pane, n, name) => click(control(pane, n, name))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const said = (pane, name) => {
  const el = pane.querySelector(`[data-decisions-${name}]`)
  return el ? textOf(el) : ''
}
const count = (pane) => said(pane, 'count')
const openNote = (pane) => said(pane, 'open')
const checked = (pane, n) => card(pane, n)?.querySelector('input:checked')?.value ?? null
const noteOf = (pane, n) => card(pane, n)?.querySelector('textarea')?.value ?? null
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const sent = (api) => api.sends.map((body) => body.items.map(({ n, choice }) => `${n}:${choice}`))
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
async function pick(pane, n, value) {
  await click(card(pane, n).querySelector(`input[value="${value}"]`))
}
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}

test('Select all recommended and Send leave out a card whose Choose form is open', async () => {
  const { api, pane } = await openDecisions(range(3))
  await press(pane, 1, 'choose')
  await pick(pane, 1, 'B')
  await click(bar(pane, 'all'))
  assert.equal(count(pane), '2 of 3 chosen')
  assert.equal(textOf(bar(pane, 'send')), 'Send 2 answers')
  assert.equal(bar(pane, 'all').disabled, true, 'nothing left that it could select')
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [['2:A', '3:A']])
  assert.equal(checked(pane, 1), 'B', 'the form is still open on what was picked')
  assert.equal(count(pane), '0 of 1 chosen')
})

test('a staged choice being changed is not sent until Decide', async () => {
  const { api, pane } = await openDecisions(range(2))
  await press(pane, 1, 'agree')
  await press(pane, 2, 'agree')
  await press(pane, 1, 'change')
  await pick(pane, 1, 'B')
  assert.equal(count(pane), '1 of 2 chosen')
  assert.equal(textOf(bar(pane, 'send')), 'Send 1 answer')
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [['2:A']])
  await press(pane, 1, 'decide')
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [['2:A'], ['1:B']])
})

test('with only open forms there is nothing to send', async () => {
  const { api, pane } = await openDecisions(range(1))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  assert.equal(bar(pane, 'send').disabled, true)
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [])
})

test('Cancel gives back the staged choice, and an unstaged card stays unstaged', async () => {
  const { api, pane } = await openDecisions(range(2))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  await pick(pane, 1, 'B')
  await press(pane, 2, 'choose')
  await pick(pane, 2, 'B')
  assert.equal(count(pane), '0 of 2 chosen')
  await press(pane, 1, 'cancel')
  await press(pane, 2, 'cancel')
  assert.deepEqual(staged(pane), ['1:A'])
  assert.equal(count(pane), '1 of 2 chosen')
  assert.equal(openNote(pane), '')
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [['1:A']])
})

test('the bar names the open cards in both languages, at most five ids and then a count', async () => {
  for (const [language, one, two, many] of [
    ['en', 'D3 is open: press Decide or Cancel to include it.', 'D1, D3 are open: press Decide or Cancel on each one to include them.', /^D1, D2, D3, D4 \+2 are open/],
    ['pt-BR', 'D3 está aberta: aperte Decidir ou Cancelar para incluir.', 'D1, D3 estão abertas: aperte Decidir ou Cancelar em cada uma para incluir.', /^D1, D2, D3, D4 \+2 estão abertas/],
  ]) {
    const { env, pane } = await openDecisions(range(6), { language })
    assert.equal(openNote(pane), '')
    await press(pane, 3, 'choose')
    assert.equal(openNote(pane), one)
    await press(pane, 1, 'choose')
    assert.equal(openNote(pane), two)
    for (const n of [2, 4, 5, 6]) await press(pane, n, 'choose')
    assert.match(openNote(pane), many)
    assert.equal(pane.querySelector(`[id="${bar(pane, 'send').getAttribute('aria-describedby')}"]`)?.hasAttribute('data-decisions-open') ?? false, true, 'Send is described by it')
    await cleanup()
    env.unload()
  }
})

test('an open form stays out of the Send after a poll and after a visit to another tab', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  await pick(pane, 1, 'B')
  await write(pane, 1, 'half written')
  api.add(decision(3))
  await env.tick()
  await click(pane.querySelector('[data-tab="board"]'))
  await env.tick()
  await click(pane.querySelector('[data-tab="decisions"]'))
  assert.deepEqual([checked(pane, 1), noteOf(pane, 1)], ['B', 'half written'])
  await click(bar(pane, 'all'))
  assert.equal(count(pane), '2 of 3 chosen')
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [['2:A', '3:A']])
})

test('a revision during an open form keeps the note, clears the choice and still sends nothing for it', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  await pick(pane, 1, 'B')
  await write(pane, 1, 'half written')
  api.patch(1, { rev: 2, title: 'A different question' })
  await env.tick()
  assert.deepEqual([checked(pane, 1), noteOf(pane, 1)], [null, 'half written'])
  assert.match(textOf(card(pane, 1)), /A different question.*Changed since you picked: look again/)
  assert.match(openNote(pane), /^D1 is open/)
  await click(bar(pane, 'all'))
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [['2:A']])
  await press(pane, 1, 'cancel')
  assert.deepEqual(staged(pane), [], 'the choice on the old text does not come back')
})

test('a second view of the same pane shows the same open form', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  const other = await mount(env.fake.lastWorkspace().options.render())
  await press(pane, 1, 'agree')
  await press(other, 1, 'change')
  await pick(other, 1, 'B')
  assert.equal(checked(pane, 1), 'B')
  assert.equal(bar(pane, 'send').disabled, true)
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api), [])
})

test('an open form survives a pane reload as an open form, never as a choice', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  await pick(pane, 1, 'B')
  await write(pane, 1, 'half written')
  await press(pane, 2, 'choose')
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), fake: env.fake, backend: env.backend }
  next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  const again = await showDecisions(next)
  assert.deepEqual([checked(again, 1), noteOf(again, 1), checked(again, 2)], ['B', 'half written', 'A'])
  assert.equal(count(again), '0 of 2 chosen')
  await click(bar(again, 'all'))
  await click(bar(again, 'send'))
  assert.deepEqual(sent(api), [])
  await press(again, 1, 'cancel')
  assert.deepEqual(staged(again), ['1:A'])
})

test('25 cards with two forms open: the other 23 are chosen and sent', async () => {
  const { api, pane } = await openDecisions(range(25))
  await press(pane, 4, 'choose')
  await press(pane, 9, 'choose')
  await pick(pane, 9, 'B')
  await click(bar(pane, 'all'))
  assert.equal(count(pane), '23 of 25 chosen')
  assert.match(openNote(pane), /^D4, D9 are open/)
  assert.equal(textOf(bar(pane, 'send')), 'Send 23 answers')
  await click(bar(pane, 'send'))
  assert.deepEqual(sent(api)[0].filter((item) => /^(4|9):/.test(item)), [])
  assert.equal(sent(api)[0].length, 23)
  assert.deepEqual([checked(pane, 4), checked(pane, 9)], ['A', 'B'])
})

test('a Decision that ends elsewhere while its form is open says so once', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  await press(pane, 1, 'choose')
  await press(pane, 2, 'agree')
  await press(pane, 2, 'change')
  api.withdraw(1)
  api.patch(2, { status: 'answered', answer: { choice: 'B', followed_recommendation: false, note: null }, answer_seq: 1, answered_at: 1_800_000_500 })
  await env.tick()
  const status = said(pane, 'status')
  assert.match(status, /D1 was withdrawn/)
  assert.equal(status.match(/D2 was already answered/g)?.length, 1)
  assert.equal(openNote(pane), '')
})
