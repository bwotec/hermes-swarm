// When the pane is resized at an unchanged zoom, the ants glide to their new places. The first
// draw, a zoom change and reduced motion still draw with no glide.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, member } from './harness.mjs'
import { openGraph, req, stubReducedMotion, translateXY } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const crew = {
  members: [
    member('coordinator', { role: 'coordinator', status: 'needs_attention' }),
    member('m-1', { status: 'working', created_at: 1 }),
    member('m-2', { status: 'done', run_state: 'stopped', created_at: 2 }),
  ],
  plan: { goal: 'Ad-hoc' },
}
const GLIDE = /transform\s+0?\.55s\s+cubic-bezier\(\s*0?\.3,\s*0?\.7,\s*0?\.2,\s*1\)/
const antOf = (pane, name) => req(pane, `[data-colony-ant="${name}"]`)
const zoomOf = (pane) => req(pane, '[data-colony-scroll]').getAttribute('data-zoomed')

test('a width change at Fit keeps the glide transition on the same ants as they move', async () => {
  const { pane, stage } = await openGraph(crew, cleanups, { width: 356 })
  const ant = antOf(pane, 'm-1')
  const narrowXY = translateXY(ant)
  assert.equal(ant.style.transition, '', 'first draw has no glide')
  assert.equal(zoomOf(pane), 'false', 'the map is at Fit')

  await stage.resize(566)
  assert.equal(zoomOf(pane), 'false', 'still at Fit after the resize')
  assert.equal(antOf(pane, 'm-1') === ant, true, 'the ant keeps its element, so the move can transition')
  assert.notDeepEqual(translateXY(ant), narrowXY, 'the ant moved with the wider map')
  assert.match(ant.style.transition, GLIDE, 'a resize at the same zoom glides')

  // Narrowing back glides too: every resize step at the same zoom keeps the transition on.
  await stage.resize(420)
  assert.match(antOf(pane, 'm-1').style.transition, GLIDE, 'a second resize step still glides')
})

test('the first draw at a measured width does not glide from the unmeasured placeholder draw', async () => {
  // A hidden stage measures 0 px, so the Graph tab first draws at its placeholder width.
  const { pane, stage } = await openGraph(crew, cleanups, { width: 0 })
  const placeholderXY = translateXY(antOf(pane, 'm-1'))
  assert.equal(antOf(pane, 'm-1').style.transition, '', 'placeholder draw has no glide')
  await stage.resize(566)
  assert.notDeepEqual(translateXY(antOf(pane, 'm-1')), placeholderXY, 'the ant moved to its measured place')
  assert.equal(antOf(pane, 'm-1').style.transition, '', 'the first measured draw puts the ants in place at once')
  await stage.resize(420)
  assert.match(antOf(pane, 'm-1').style.transition, GLIDE, 'later resizes glide')
})

test('a zoom change during resizes still draws with no glide', async () => {
  const { pane, stage } = await openGraph(crew, cleanups, { width: 356 })
  await stage.resize(566)
  assert.match(antOf(pane, 'm-1').style.transition, GLIDE)
  await click(button(pane, 'Zoom in'))
  assert.equal(zoomOf(pane), 'true')
  assert.equal(antOf(pane, 'm-1').style.transition, '', 'zoom step has no glide')
})

test('with reduced motion a resize at the same zoom sets no transition', async () => {
  stubReducedMotion(true, cleanups)
  const { pane, stage } = await openGraph(crew, cleanups, { width: 356 })
  const narrowXY = translateXY(antOf(pane, 'm-1'))
  await stage.resize(566)
  assert.notDeepEqual(translateXY(antOf(pane, 'm-1')), narrowXY, 'the ant moved')
  assert.equal(antOf(pane, 'm-1').style.transition, '', 'reduced motion: no glide')
})
