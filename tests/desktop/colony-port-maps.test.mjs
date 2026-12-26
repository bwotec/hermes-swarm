// Colony port DOM map tests: reference Swarm, 19-cell / 10-Member cell, 4-thread Swarm, and links.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, hasButton, member, textOf } from './harness.mjs'
import {
  approx, assertJoins, buttonBox, byThread, fourThreadSwarm, fromBox, openGraph, pathEndpoints, referenceShapeSwarm, req, translateXY, twentyThreadSwarm,
} from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const antsBySlot = (pane, cellId) =>
  [...pane.querySelectorAll(`[data-colony-ant-cell="${cellId}"]`)]
    .map((el) => ({ el, pos: translateXY(el) }))
    .sort((a, b) => a.pos[1] - b.pos[1] || a.pos[0] - b.pos[0])
    .map(({ el }) => el)

test('reference Swarm shape at map 356 (R=66.1) and 876 (R=108) shows five ants and +N, with names on the larger', async () => {
  const { pane, stage } = await openGraph(referenceShapeSwarm(), cleanups, { width: 356 })
  const map = req(pane, '[data-colony-map]')
  approx(Number(map.getAttribute('data-colony-radius')), 66.1, 0.2, '356px R')
  assert.equal(pane.querySelectorAll('[data-colony-ant-cell="job:Worker"]').length, 5, 'Worker shows 5 ants')
  assert.equal(textOf(req(req(pane, '[data-colony-label="job:Worker"]'), '[data-colony-overflow]')), '+8')
  assert.equal(req(pane, '[data-colony-label="job:Worker"]').querySelectorAll('[data-colony-title]').length, 1)
  assert.equal(pane.querySelectorAll('[data-colony-handle]').length, 0, 'no names at 66 px')
  assert.match(textOf(req(req(pane, '[data-colony-cell="job:Queue status"]'), 'title')), /1\/1 live/)

  await stage.resize(876)
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, '876px R')
  const otherAnts = [...pane.querySelectorAll('[data-colony-ant-cell="job:Worker"]')]
  assert.equal(otherAnts.length, 5, 'Worker still shows 5 ants')
  const ys = [...new Set(otherAnts.map((el) => translateXY(el)[1]))]
  assert.equal(ys.length, 2, 'Worker 5 ants sit in 2 rows (3 + 2)')
  assert.equal(textOf(req(req(pane, '[data-colony-label="job:Worker"]'), '[data-colony-overflow]')), '+8')
  const handles = [...pane.querySelectorAll('[data-colony-handle]')]
  assert.ok(handles.length >= 7, 'names shown at 108 px')
  assert.deepEqual(
    antsBySlot(pane, 'job:Phase 4 parser edits').map((el) => textOf(req(el, '[data-colony-handle]'))),
    ['Phase 4… 1', 'Phase 4… 2'],
    'a name that does not fit keeps its number',
  )
})

test('19-cell map with 10-Member cell: bare at 230 (tally + click zoom to R=96 + native btn card), one ant and +9 at 320, two at 336', async () => {
  const { pane, stage } = await openGraph(twentyThreadSwarm(), cleanups, { width: 230 })
  const map = req(pane, '[data-colony-map]')
  const antsOf = () => antsBySlot(pane, 'job:Core pipeline').map((el) => el.getAttribute('data-colony-ant'))
  const moreOf = () => textOf(req(req(pane, '[data-colony-label="job:Core pipeline"]'), '[data-colony-overflow]'))
  assert.equal(map.hasAttribute('data-colony-bare'), true)
  approx(Number(map.getAttribute('data-colony-radius')), 26.25, 0.2, '230px bare R')
  assert.deepEqual(antsOf(), ['c-0'], 'a bare cell shows the first ant of the newest-first order only (equal enlist times: by name)')
  assert.equal(req(pane, '[data-colony-label="job:Core pipeline"]').querySelectorAll('[data-colony-title], [data-colony-count], [data-colony-overflow]').length, 0)
  assert.match(textOf(req(pane, '[data-colony-tally]')), /20 jobs/)
  assert.equal(absent(pane, '[data-colony-legend-swatch="waiting"]'), false, 'the legend of bare cells adds swatches')

  // Native cell button selects a bare cell without zooming and lists all 10 Members in slot order.
  await click(req(pane, '[data-colony-cell-btn="job:Core pipeline"]'))
  assert.equal(map.hasAttribute('data-colony-bare'), true, 'native button selects without zooming')
  const cardRows = [...req(pane, '[data-colony-card="job:Core pipeline"]').querySelectorAll('[data-colony-card-row]')].map((r) => r.getAttribute('data-colony-card-row'))
  assert.deepEqual(cardRows, Array.from({ length: 10 }, (_, i) => `c-${i}`))

  // Pointer click on a bare cell zooms to R >= 96 centred on it: 5 ants (newest first; equal enlist times by name), +5, names.
  await click(req(pane, '[data-colony-cell="job:Core pipeline"]'))
  approx(Number(map.getAttribute('data-colony-radius')), 96, 0.5, 'a click on a bare cell zooms to R=96')
  assert.deepEqual(antsOf(), ['c-0', 'c-1', 'c-2', 'c-3', 'c-4'])
  assert.equal(moreOf(), '+5')
  assert.equal(pane.querySelectorAll('[data-colony-ant-cell="job:Core pipeline"] [data-colony-handle]').length, 5)

  // Fit back and verify that a pointer click on the bare cell's single ant also zooms to R=96.
  await click(button(pane, 'Fit'))
  await click(req(pane, '[data-colony-ant="c-0"]'))
  approx(Number(map.getAttribute('data-colony-radius')), 96, 0.5, 'a click on its ant zooms to R=96')

  // Wider maps: the cell has its title, and a hidden Member always has its number.
  await click(button(pane, 'Fit'))
  await stage.resize(320)
  approx(Number(map.getAttribute('data-colony-radius')), 37.5, 0.2, '320px R')
  assert.equal(map.hasAttribute('data-colony-bare'), false)
  assert.deepEqual([antsOf(), moreOf()], [['c-0'], '+9'])
  await stage.resize(336)
  approx(Number(map.getAttribute('data-colony-radius')), 39.5, 0.2, '336px R')
  assert.deepEqual([antsOf(), moreOf()], [['c-0', 'c-1'], '+8'])
})

test('four-thread Swarm at 336 and 356 px: Fit, Zoom 1 and Zoom 2 (2.56x Fit) keep the content and enlarge it', async () => {
  const width = (el) => parseFloat(el.style.width)
  for (const [W, fitR, z1R] of [[336, 62.1, 99.4], [356, 66.1, 105.8]]) {
    const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: W })
    const map = req(pane, '[data-colony-map]')
    const gamma = () => [...pane.querySelectorAll('[data-colony-ant-cell="job:Inventory ledger reconcile"]')]
    const queen = () => req(pane, '[data-colony-ant="coordinator"] [data-ant="queen"]')
    const title = () => textOf(req(req(pane, '[data-colony-label="job:Checkout pipeline validation"]'), '[data-colony-title]'))
    approx(Number(map.getAttribute('data-colony-radius')), fitR, 0.2, `W=${W} fit R`)
    assert.equal(hasButton(pane, 'Zoom in'), true)
    assert.match(title(), /^Checkout.*…$/, `W=${W} a title that does not fit is cut`)
    assert.equal(pane.querySelectorAll('[data-colony-handle]').length, 0)
    assert.equal(gamma().length, 3)
    assert.equal(new Set(gamma().map((el) => translateXY(el)[1])).size, 1, `W=${W} three ants stand in one row`)
    assert.equal(textOf(req(pane, '[data-colony-label="hub"]')), 'Coordinator3/8')
    const atFit = { title: title(), queen: width(queen()), ant: width(req(gamma()[0], '[data-ant]')) }
    assert.deepEqual([atFit.queen, atFit.ant], [44, 22], `W=${W} the queen is one size larger than the ants`)

    await click(button(pane, 'Zoom in'))
    approx(Number(map.getAttribute('data-colony-radius')), z1R, 0.2, `W=${W} zoom1 R`)
    assert.equal(title().length > atFit.title.length, true, `W=${W} more of the title: ${atFit.title} -> ${title()}`)
    assert.equal(gamma().filter((el) => el.querySelector('[data-colony-handle]')).length, 3, `W=${W} names`)
    assert.equal(textOf(req(pane, '[data-colony-label="hub"]')), 'Coordinator3/8')

    await click(button(pane, 'Zoom in'))
    approx(Number(map.getAttribute('data-colony-radius')), fitR * 2.56, 0.1, `W=${W} zoom2 R=2.56x Fit`)
    assert.equal(width(queen()) > atFit.queen && width(req(gamma()[0], '[data-ant]')) > atFit.ant, true, `W=${W} larger ants`)
    await cleanup()
  }
})

test('links: <=18 all vs 19-cell none until selected, joined behind +N, and a wait between two neighbours is drawn', async () => {
  // 1. 19-cell map: 0 waiting links when nothing selected; selecting job:Core pipeline draws only touching links.
  const { env, pane } = await openGraph(twentyThreadSwarm(), cleanups, { width: 336 })
  assert.equal(pane.querySelectorAll('[data-waiting-link]').length, 0, '19 cells + nothing selected -> 0 waiting links')
  await click(req(pane, '[data-colony-cell-btn="job:Core pipeline"]'))
  const selLinks = [...pane.querySelectorAll('[data-waiting-link]')].map((e) => e.getAttribute('data-waiting-link')).sort()
  assert.deepEqual(selLinks, ['c-2->w-1', 'c-4->coordinator', 'c-9->w-2', 'w-1->c-8'])
  env.backend.addPost('sw1', { author: 'coordinator', text: '@c-8 ping' })
  await env.tick()
  assertJoins(req(pane, '[data-beam="coordinator->c-8"]'), req(pane, '[data-colony-ant="coordinator"]'), req(pane, '[data-colony-overflow-tip="job:Core pipeline"]'), 'beam to a hidden Member')
  await cleanup()

  // 2. <=18 cells: two targets behind +N are one line with its number; two ants side by side have their wait.
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('a-1', { status: 'review', waiting_on: ['a-2'] }),
    member('a-2', { status: 'working' }),
    ...Array.from({ length: 7 }, (_, i) => member(`b-${i}`, { status: 'done', run_state: 'stopped' })),
    member('c-1', { status: 'review', waiting_on: ['b-5', 'b-6'] }),
  ]
  const plan = {
    goal: 'Link rules',
    threads: [
      { title: 'Pair', tasks: [{ title: 'T1', owner: 'a-1' }, { title: 'T2', owner: 'a-2' }] },
      { title: 'Crowded', tasks: Array.from({ length: 7 }, (_, i) => ({ title: `B${i}`, owner: `b-${i}` })) },
      { title: 'Third', tasks: [{ title: 'C1', owner: 'c-1' }] },
    ],
  }
  const { pane: p2, stage } = await openGraph(byThread({ members, plan }), cleanups, { width: 356 })
  const joined = req(p2, '[data-waiting-link="job:Third=>job:Crowded"]')
  assert.equal(joined.getAttribute('data-link-count'), '2')
  assert.equal(textOf(req(p2, '[data-colony-line-count="job:Third=>job:Crowded"]')), '2')
  assertJoins(joined, req(p2, '[data-colony-ant="c-1"]'), req(p2, '[data-colony-overflow-tip="job:Crowded"]'), 'joined line')

  for (const width of [356, 876]) {
    await stage.resize(width)
    assert.equal(absent(p2, '[data-waiting-link="a-1->a-2"]'), false, `${width} px: the wait inside a cell is drawn`)
  }
})

test('the arrowhead of a wait touches the ant it points at, at Fit and at the zoom ceiling', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    ...['a', 'b', 'c'].map((name) => member(name, { status: 'review', waiting_on: ['coordinator'] })),
  ]
  const plan = { goal: 'Tips', threads: ['a', 'b', 'c'].map((name) => ({ title: `Job ${name}`, tasks: [{ title: name, owner: name }] })) }
  const { pane } = await openGraph(byThread({ members, plan }), cleanups, { width: 1100 })
  for (;;) {
    const queen = buttonBox(req(pane, '[data-colony-ant="coordinator"]'))
    const lines = [...pane.querySelectorAll('[data-waiting-link]')]
    assert.equal(lines.length, 3)
    for (const line of lines) {
      // The head goes on from the end of the line for 9 px.
      const gap = fromBox(queen, pathEndpoints(line).end)
      assert.ok(gap <= 9 + 2.5, `radius ${req(pane, '[data-colony-map]').getAttribute('data-colony-radius')}: the line ends ${gap.toFixed(1)} px before the queen`)
    }
    if (button(pane, 'Zoom in').disabled) break
    await click(button(pane, 'Zoom in'))
  }
})
