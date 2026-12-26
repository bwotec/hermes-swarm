// The zoomed Colony's scroll offsets survive a trip to Mentions and back; a Swarm switch still starts at Fit.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, openPane, setup } from './harness.mjs'
import { fourThreadSwarm, mockGraphWidth, openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const scrollOf = (pane) => req(pane, '[data-colony-scroll]')
const offsets = (pane) => [scrollOf(pane).scrollLeft, scrollOf(pane).scrollTop]
const maxOffsets = (pane) => {
  const el = scrollOf(pane)
  return [Math.max(0, el.scrollWidth - el.clientWidth), Math.max(0, el.scrollHeight - el.clientHeight)]
}

async function toMentionsAndBack(pane, whileAway = async () => {}) {
  await click(req(pane, '[data-graph-view="mentions"]'))
  assert.equal(pane.querySelector('[data-colony-map]') === null, true, 'Mentions replaces the Colony map')
  await whileAway()
  await click(req(pane, '[data-graph-view="colony"]'))
}

test('zoom, scroll, Mentions, back restores the Colony scroll offsets', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })
  await click(button(pane, 'Zoom in'))
  await click(button(pane, 'Zoom in'))
  const el = scrollOf(pane)
  el.scrollLeft = 120
  el.scrollTop = 90
  assert.deepEqual(offsets(pane), [120, 90], 'precondition: the zoomed map scrolled')

  await toMentionsAndBack(pane)
  assert.equal(scrollOf(pane).getAttribute('data-zoomed'), 'true', 'zoom kept')
  assert.deepEqual(offsets(pane), [120, 90], 'scroll offsets restored after Mentions')
})

test('a width change while away clamps the restored offsets to the new box', async () => {
  const { pane, stage } = await openGraph(fourThreadSwarm(), cleanups, { width: 536, innerHeight: 768 })
  await click(button(pane, 'Zoom in'))
  await click(button(pane, 'Zoom in'))
  const el = scrollOf(pane)
  el.scrollLeft = 100000
  el.scrollTop = 100000
  const [farLeft, farTop] = offsets(pane)
  assert.equal(farLeft > 0 && farTop > 0, true, 'precondition: scrolled to the far corner')

  await toMentionsAndBack(pane, () => stage.resize(336))
  const [maxL, maxT] = maxOffsets(pane)
  assert.equal(maxL < farLeft && maxT < farTop, true, 'precondition: the narrower map has a smaller scroll range')
  assert.deepEqual(offsets(pane), [maxL, maxT], 'restored offsets clamp to the new scroll range')
})

test('a Colony at Fit comes back at Fit with no scroll', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })
  await click(button(pane, 'Zoom in'))
  scrollOf(pane).scrollLeft = 80
  await click(button(pane, 'Fit'))
  await toMentionsAndBack(pane)
  assert.deepEqual([scrollOf(pane).getAttribute('data-zoomed'), ...offsets(pane)], ['false', 0, 0])
})

test('switching Swarm still resets the Colony to Fit', async () => {
  mockGraphWidth(336, cleanups, { innerHeight: 768 })
  const swarmOf = (id, title) => ({ id, title, ...fourThreadSwarm() })
  const env = await setup({ swarms: [swarmOf('sw1', 'Alpha'), swarmOf('sw2', 'Beta')] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  const openGraphOf = async (title) => {
    await click(button(pane, 'Swarms'))
    await click(button(pane, new RegExp(title)))
    await env.tick()
    await click(button(pane, 'Graph'))
  }
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Graph'))
  await click(button(pane, 'Zoom in'))
  scrollOf(pane).scrollLeft = 120
  scrollOf(pane).scrollTop = 90
  await click(req(pane, '[data-graph-view="mentions"]'))

  await openGraphOf('Beta')
  assert.deepEqual([scrollOf(pane).getAttribute('data-zoomed'), ...offsets(pane)], ['false', 0, 0], 'Beta opens at Fit')
  await openGraphOf('Alpha')
  assert.deepEqual([scrollOf(pane).getAttribute('data-zoomed'), ...offsets(pane)], ['false', 0, 0], 'Alpha reopens at Fit')
})
