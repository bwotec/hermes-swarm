// A click acts on the card it was meant for. The later clicks of a double click never act on another
// Decision, and the open list is held still only while a button is down. jsdom has no layout, so each test says
// which element is under the pointer. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, select, settle, textOf, type } from './harness.mjs'
import { decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const filter = (pane, name) => pane.querySelector(`[data-decisions-filter="${name}"]`)
const order = (pane) => [...pane.querySelectorAll('[data-decisions-open-list] > [data-decision]')].map((el) => Number(el.getAttribute('data-decision')))
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => Number(el.getAttribute('data-decision')))
const checked = (pane) => [...pane.querySelectorAll('[data-decision-control="check-mark"]:checked')].map((el) => Number(el.closest('[data-decision]').getAttribute('data-decision')))
const count = (pane) => textOf(pane.querySelector('[data-decisions-count]'))
const choose = async (pane, name, value) => { await select(filter(pane, name), value); await settle() }
const cards = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))

const fire = async (el, name, init = {}) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent(name, { bubbles: true, cancelable: true, button: 0, ...init })) })
  await settle()
}
const down = async (el, detail = 1) => { await fire(el, 'pointerdown', { buttons: 1 }); await fire(el, 'mousedown', { buttons: 1, detail }) }
const up = async (el, detail = 1) => { await fire(el, 'pointerup'); await fire(el, 'mouseup', { detail }) }
/** One press and release of the left button on `el`, the `detail`th in a row at that place. */
const mouse = async (el, detail = 1) => { await down(el, detail); await up(el, detail); await fire(el, 'click', { detail }) }
/** The time a person needs to see that the button is up. */
const moment = (env) => env.advance(100)
const arrive = async (env, api, n) => { api.add(decision(n)); await env.tick() }

// == The later clicks of a double click ===========================================================

test('the second and third click do nothing on another card, whatever they land on, and a slower click acts', async () => {
  const acted = {}
  const CONTROLS = ['agree', 'choose', 'context', 'refuse', 'more']
  for (const name of CONTROLS) {
    const { env, pane } = await openDecisions(cards(4))
    await choose(pane, 'situation', 'unmarked')
    await mouse(control(pane, 2, 'agree'))
    assert.deepEqual(order(pane), [1, 3, 4], 'D2 left, and D3 is under the pointer')
    const before = textOf(pane)
    acted[name] = []
    for (const detail of [2, 3, 1]) {
      if (control(pane, 3, name)) await mouse(control(pane, 3, name), detail)
      acted[name].push(textOf(pane) !== before)
    }
    await cleanup()
    env.unload()
  }
  assert.deepEqual(acted, Object.fromEntries(CONTROLS.map((name) => [name, [false, false, true]])))
})

test('the same for the marks of a check, on the box and on the title, also when a filter takes the first card away', async () => {
  for (const target of ['input', 'label > span:nth-of-type(2)']) {
    const { env, api, pane } = await openDecisions([1, 2, 3, 4].map((n) => decision(n, { subject: 'Even' })))
    await click(button(pane, /^Even/))
    await click(bar(pane, 'check'))
    await mouse(card(pane, 2).querySelector(target))
    api.patch(2, { subject: 'Odd' })
    await env.tick()
    assert.deepEqual(order(pane), [1, 3, 4])
    await mouse(card(pane, 3).querySelector(target), 2)
    assert.deepEqual([checked(pane), count(pane)], [[], '1 marked to check · showing 3'], target)
    await mouse(card(pane, 3).querySelector(target))
    assert.deepEqual(checked(pane), [3])
    await cleanup()
    env.unload()
  }
})

test('on the card of the first click the second one acts as before, and a click without a count is never held back', async () => {
  const { env, api, pane } = await openDecisions(cards(4))
  const isOpen = (n) => control(pane, n, 'more').getAttribute('aria-expanded')
  await mouse(control(pane, 2, 'more'))
  await mouse(control(pane, 2, 'more'), 2)
  assert.equal(isOpen(2), 'false', 'opened and closed again')
  await mouse(control(pane, 2, 'agree'))
  await mouse(control(pane, 2, 'change'), 2)
  assert.equal(control(pane, 2, 'decide') !== null, true, 'Change is under the pointer now, on the same card')
  await choose(pane, 'order', 'newest')
  await mouse(control(pane, 3, 'more'))
  await arrive(env, api, 5)
  await mouse(control(pane, 4, 'more'), 2)
  assert.deepEqual([3, 4].map(isOpen), ['true', 'false'], 'a poll put another card there')
  await click(control(pane, 4, 'more')) // Enter and Space, and a script: detail 0
  assert.equal(isOpen(4), 'true')
})

test('a double click that starts outside the cards does not end on one', async () => {
  const { env, pane } = await openDecisions(cards(3))
  await mouse(control(pane, 2, 'more'))
  await type(filter(pane, 'search'), 'nothing like this')
  await mouse(filter(pane, 'clear-empty'))
  assert.deepEqual(order(pane), [1, 2, 3])
  await mouse(control(pane, 2, 'agree'), 2)
  assert.deepEqual(staged(pane), [], 'the first click was on Clear filters')
  await cleanup()
  const again = await showDecisions(env)
  await mouse(control(again, 1, 'agree'), 2)
  assert.deepEqual(staged(again), [], 'the first click was on what opened the tab')
})

test('a second click that leaves the cards does not press what moved under the pointer', async () => {
  const { pane } = await openDecisions(cards(2))
  await choose(pane, 'situation', 'unmarked')
  await mouse(control(pane, 1, 'agree'))
  await mouse(control(pane, 2, 'agree'))
  await mouse(filter(pane, 'clear-empty'), 2)
  assert.deepEqual(order(pane), [], 'still filtered')
  await mouse(filter(pane, 'clear-empty'))
  assert.deepEqual(order(pane), [1, 2])
})

// == The hold =====================================================================================

test('the list is not held once the button is up, also when no click follows', async () => {
  const shown = {}
  for (const [name, release] of [
    ['on the scrollbar or a note', async ({ pane }) => { const el = pane.querySelector('[data-decisions-scroll]'); await down(el); await up(el) }],
    ['the pressed card was withdrawn', async ({ env, api, pane }) => { await down(control(pane, 2, 'agree')); api.withdraw(2); await env.tick(); await up(control(pane, 3, 'agree')) }],
    ['the order changed right after the release', async ({ pane }) => { const el = pane.querySelector('[data-decisions-scroll]'); await down(el); await up(el); await choose(pane, 'order', 'newest') }],
    ['the right button is down, for a menu', ({ pane }) => fire(control(pane, 2, 'agree'), 'pointerdown', { button: 2, buttons: 2 })],
    ['the release never arrived', async ({ pane }) => { await down(control(pane, 2, 'agree')); await fire(card(pane, 3), 'pointermove', { buttons: 0 }) }],
  ]) {
    const opened = await openDecisions(cards(4))
    const { env, api, pane } = opened
    await release(opened)
    await moment(env)
    await arrive(env, api, 5)
    shown[name] = order(pane).includes(5)
    await cleanup()
    env.unload()
  }
  assert.deepEqual(shown, { 'on the scrollbar or a note': true, 'the pressed card was withdrawn': true, 'the order changed right after the release': true, 'the right button is down, for a menu': true, 'the release never arrived': true })
})

test('a finger: its click comes after it left the screen, and acts on the card it was put on', async () => {
  const { env, api, pane } = await openDecisions(cards(3))
  await choose(pane, 'order', 'newest')
  const agree = control(pane, 2, 'agree')
  const finger = (name, init) => act(async () => {
    agree.dispatchEvent(Object.assign(new window.MouseEvent(name, { bubbles: true, relatedTarget: document.body, ...init }), { pointerType: 'touch' }))
  })
  await finger('pointerdown', { buttons: 1 })
  await arrive(env, api, 4)
  assert.deepEqual(order(pane), [3, 2, 1])
  await finger('pointerup')
  await finger('pointerout')
  await env.advance(20)
  assert.deepEqual(order(pane), [3, 2, 1], 'nothing moves under the finger before its click')
  await fire(agree, 'mousedown', { detail: 1 })
  await fire(agree, 'click', { detail: 1 })
  assert.deepEqual([order(pane), staged(pane)], [[4, 3, 2, 1], [2]])
})

test('an earlier release does not end the hold of the next press', async () => {
  const { env, api, pane } = await openDecisions(cards(3))
  const box = pane.querySelector('[data-decisions-scroll]')
  await down(box)
  await up(box)
  await down(control(pane, 2, 'agree'))
  api.add(decision(4))
  await env.tick() // runs every timer that waits
  assert.deepEqual(order(pane), [1, 2, 3])
  await up(control(pane, 2, 'agree'))
  await moment(env)
  assert.deepEqual(order(pane), [1, 2, 3, 4])
})

test('a filter or an order changed while the list is held shows at once, and the new list is held from there', async () => {
  const { env, api, pane } = await openDecisions(cards(3))
  await down(control(pane, 2, 'agree'))
  await arrive(env, api, 4)
  await fire(control(pane, 2, 'agree'), 'pointermove', { buttons: 1 })
  assert.deepEqual(order(pane), [1, 2, 3])
  await choose(pane, 'order', 'newest')
  assert.deepEqual(order(pane), [4, 3, 2, 1])
  await arrive(env, api, 5)
  assert.deepEqual(order(pane), [4, 3, 2, 1], 'the button is still down')
  await type(filter(pane, 'search'), 'D5')
  assert.deepEqual(order(pane), [5])
  await type(filter(pane, 'search'), '')
  assert.deepEqual(order(pane), [5, 4, 3, 2, 1])
  await up(control(pane, 2, 'agree'))
  await fire(control(pane, 2, 'agree'), 'click', { detail: 1 })
  assert.deepEqual(staged(pane), [2])
})

test('a click on the title of a card marks it although the card leaves with the end of the hold', async () => {
  const { env, api, pane } = await openDecisions([1, 2, 3].map((n) => decision(n, { subject: 'Even' })))
  await click(button(pane, /^Even/))
  await click(bar(pane, 'check'))
  const title = card(pane, 2).querySelector('label > span:nth-of-type(2)')
  const box = control(pane, 2, 'check-mark')
  await down(title)
  api.patch(2, { subject: 'Odd' })
  await env.tick()
  assert.deepEqual(order(pane), [1, 2, 3])
  await up(title)
  // A browser draws between the click on the title and the one it then sends to the box: here they are two.
  title.addEventListener('click', (event) => event.preventDefault(), { once: true })
  await fire(title, 'click', { detail: 1 })
  await fire(box, 'click', { detail: 1 })
  assert.deepEqual([order(pane), count(pane)], [[1, 3], '1 marked to check · showing 2'])
})

test('a cancelled press ends the hold at once', async () => {
  const { env, api, pane } = await openDecisions(cards(3))
  await down(control(pane, 2, 'agree'))
  await arrive(env, api, 4)
  assert.deepEqual(order(pane), [1, 2, 3])
  await fire(control(pane, 2, 'agree'), 'pointercancel') // the browser took the press for a scroll or a drag
  assert.deepEqual(order(pane), [1, 2, 3, 4])
})
