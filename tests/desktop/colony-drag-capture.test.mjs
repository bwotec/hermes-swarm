// A drag on the zoomed Colony map captures the pointer once it moves 5 px and releases it on pointer up.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { act, button, cleanup, click } from './harness.mjs'
import { fourThreadSwarm, openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

/** Records pointer-capture calls on the scroll box, which jsdom does not implement. */
function recordCapture(el) {
  const calls = []
  const held = new Set()
  el.setPointerCapture = (id) => { calls.push(`set:${id}`); held.add(id) }
  el.releasePointerCapture = (id) => { calls.push(`release:${id}`); held.delete(id) }
  el.hasPointerCapture = (id) => held.has(id)
  return { calls, held }
}

async function drag(el, id, path) {
  const [start, ...rest] = path
  await act(async () => {
    el.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: start[0], clientY: start[1], pointerId: id, button: 0, buttons: 1 }))
  })
  const during = []
  for (const [x, y] of rest) {
    await act(async () => {
      el.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y, pointerId: id, button: 0, buttons: 1 }))
    })
    during.push(el.hasPointerCapture(id))
  }
  const [endX, endY] = path.at(-1)
  await act(async () => {
    el.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, clientX: endX, clientY: endY, pointerId: id, button: 0 }))
  })
  return during
}

test('a zoomed drag of 5 px or more sets pointer capture and releases it on pointer up', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336 })
  await click(button(pane, 'Zoom in'))
  const scroll = req(pane, '[data-colony-scroll]')
  const { calls, held } = recordCapture(scroll)

  const during = await drag(scroll, 31, [[100, 100], [97, 100], [96, 97], [70, 75]])
  assert.deepEqual(during, [false, true, true], 'capture starts at the move that crosses 5 px, not before')
  assert.deepEqual(calls, ['set:31', 'release:31'], 'one capture, released on pointer up')
  assert.equal(held.size, 0, 'no capture held after pointer up')
})

test('a click or a 3 px move on the zoomed map sets no capture', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336 })
  await click(button(pane, 'Zoom in'))
  const scroll = req(pane, '[data-colony-scroll]')
  const { calls } = recordCapture(scroll)

  await drag(scroll, 41, [[100, 100]])
  await drag(scroll, 42, [[100, 100], [103, 100]])
  assert.deepEqual(calls, [], 'no capture for a click or a 3 px move')
})

test('the map at Fit sets no capture, even for a long drag', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336 })
  const scroll = req(pane, '[data-colony-scroll]')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', 'precondition: at Fit')
  const { calls } = recordCapture(scroll)

  await drag(scroll, 51, [[100, 100], [140, 140]])
  assert.deepEqual(calls, [], 'no capture at Fit')
})
