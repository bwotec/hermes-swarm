// Colony port DOM map tests: reference Swarm, 19-cell / 10-Member cell, 4-thread Swarm, and links.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, hasButton, member, textOf } from './harness.mjs'
import {
  approx, fourThreadSwarm, openGraph, parsePair, pathEndpoints, referenceShapeSwarm, req, translateXY, twentyThreadSwarm,
} from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

test('reference Swarm shape at map 356 (R=66.1 mid) and 876 (R=108 full) matches bands, ants, +N and names', async () => {
  const { pane, stage } = await openGraph(referenceShapeSwarm(), cleanups, { width: 356 })
  const map = req(pane, '[data-colony-map]')
  assert.equal(map.getAttribute('data-colony-band'), 'mid')
  approx(Number(map.getAttribute('data-colony-radius')), 66.1, 0.2, '356px R')
  assert.equal(pane.querySelectorAll('[data-colony-ant-cell="other"]').length, 2, 'Other mid shows 2 ants')
  assert.equal(textOf(req(req(pane, '[data-colony-label="other"]'), '[data-colony-overflow]')), '+11')
  assert.equal(req(pane, '[data-colony-label="other"]').querySelectorAll('[data-colony-title]').length, 1)
  assert.equal(pane.querySelectorAll('[data-colony-handle]').length, 0, 'no names in mid')
  assert.match(textOf(req(req(pane, '[data-colony-cell="thread-2"]'), 'title')), /no tasks/i)

  await stage.resize(876)
  assert.equal(map.getAttribute('data-colony-band'), 'full')
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, '876px R')
  const otherAnts = [...pane.querySelectorAll('[data-colony-ant-cell="other"]')]
  assert.equal(otherAnts.length, 5, 'Other full shows 5 ants')
  const ys = [...new Set(otherAnts.map((el) => translateXY(el)[1]))]
  assert.equal(ys.length, 2, 'Other 5 ants sit in 2 rows (3 + 2)')
  assert.equal(textOf(req(req(pane, '[data-colony-label="other"]'), '[data-colony-overflow]')), '+8')
  const handles = [...pane.querySelectorAll('[data-colony-handle]')]
  assert.ok(handles.length >= 7, 'names shown in full >= 92')
  for (const hEl of handles) {
    assert.equal(hEl.style.maxWidth, '56px')
    assert.equal(hEl.style.textOverflow, 'ellipsis')
  }
  assert.deepEqual(
    [...pane.querySelectorAll('[data-colony-ant-cell="thread-0"] [data-colony-handle]')].map(textOf).sort(),
    ['spec-author-3', 'view-builder-3'],
  )
})

test('19-cell map with 10-Member cell: tiny at 336 (tally + click zoom to R=96 + native btn card) and mid at 360', async () => {
  const { pane, stage } = await openGraph(twentyThreadSwarm(), cleanups, { width: 336 })
  const map = req(pane, '[data-colony-map]')
  assert.equal(map.getAttribute('data-colony-band'), 'tiny')
  approx(Number(map.getAttribute('data-colony-radius')), 39.5, 0.2, '336px tiny R')
  assert.deepEqual(
    [...pane.querySelectorAll('[data-colony-ant-cell="thread-0"]')].map((e) => e.getAttribute('data-colony-ant')),
    ['c-2'],
    'tiny cell shows first waiting ant only',
  )
  assert.equal(req(pane, '[data-colony-label="thread-0"]').querySelectorAll('[data-colony-title], [data-colony-count], [data-colony-overflow]').length, 0)
  assert.match(textOf(req(pane, '[data-colony-tally]')), /19 threads/)
  assert.equal(absent(pane, '[data-colony-legend-swatch="waiting"]'), false, 'tiny legend adds swatches')

  // Native cell button selects tiny cell without zooming and lists all 10 Members in roster order.
  await click(req(pane, '[data-colony-cell-btn="thread-0"]'))
  assert.equal(map.getAttribute('data-colony-band'), 'tiny', 'native button selects without zooming')
  const cardRows = [...req(pane, '[data-colony-card="thread-0"]').querySelectorAll('[data-colony-card-row]')].map((r) => r.getAttribute('data-colony-card-row'))
  assert.deepEqual(cardRows, Array.from({ length: 10 }, (_, i) => `c-${i}`))

  // Pointer click on tiny cell zooms to R >= 96 centred on it: 5 ants (2 waiting, 3 working), +5, names.
  await click(req(pane, '[data-colony-cell="thread-0"]'))
  approx(Number(map.getAttribute('data-colony-radius')), 96, 0.5, 'tiny click zooms to R=96')
  assert.deepEqual(
    [...pane.querySelectorAll('[data-colony-ant-cell="thread-0"]')].map((e) => e.getAttribute('data-colony-ant')),
    ['c-2', 'c-4', 'c-1', 'c-5', 'c-7'],
  )
  assert.equal(textOf(req(req(pane, '[data-colony-label="thread-0"]'), '[data-colony-overflow]')), '+5')
  assert.equal(pane.querySelectorAll('[data-colony-ant-cell="thread-0"] [data-colony-handle]').length, 5)

  // Fit back to tiny and verify pointer click on tiny cell's single ant also zooms to R=96.
  await click(button(pane, 'Fit'))
  await click(req(pane, '[data-colony-ant="c-2"]'))
  approx(Number(map.getAttribute('data-colony-radius')), 96, 0.5, 'tiny ant click zooms to R=96')

  // At map width 360 (R = 40.5, mid): Fit shows 2 waiting ants and +8.
  await click(button(pane, 'Fit'))
  await stage.resize(360)
  assert.equal(map.getAttribute('data-colony-band'), 'mid')
  approx(Number(map.getAttribute('data-colony-radius')), 40.5, 0.2, '360px mid R')
  assert.deepEqual(
    [...pane.querySelectorAll('[data-colony-ant-cell="thread-0"]')].map((e) => e.getAttribute('data-colony-ant')),
    ['c-2', 'c-4'],
  )
  assert.equal(textOf(req(req(pane, '[data-colony-label="thread-0"]'), '[data-colony-overflow]')), '+8')
})

test('four-thread Swarm at 336 and 356 px: Fit (mid, 11-char clip, 44x36 queen), Zoom 1 (full, 66x54 queen), Zoom 2 (108)', async () => {
  for (const [W, fitR, z1R] of [[336, 62.1, 99.4], [356, 66.1, 105.8]]) {
    const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: W })
    const map = req(pane, '[data-colony-map]')
    assert.equal(map.getAttribute('data-colony-band'), 'mid')
    approx(Number(map.getAttribute('data-colony-radius')), fitR, 0.2, `W=${W} fit R`)
    assert.equal(hasButton(pane, 'Zoom in'), true)
    const t0Title = textOf(req(req(pane, '[data-colony-label="thread-0"]'), '[data-colony-title]'))
    assert.equal(t0Title.length <= 11 && t0Title.endsWith('…'), true, `W=${W} 11-char clipped title: ${t0Title}`)
    assert.equal(pane.querySelectorAll('[data-colony-handle]').length, 0)
    const midGammaXs = [...pane.querySelectorAll('[data-colony-ant-cell="thread-2"]')].map((el) => translateXY(el)[0]).sort((a, b) => a - b)
    approx(midGammaXs[1] - midGammaXs[0], 24, 1, `W=${W} mid ants 24px apart`)
    const qMid = req(pane, '[data-colony-ant="coordinator"] [data-ant="queen"]')
    assert.deepEqual([qMid.style.width, qMid.style.height, textOf(req(pane, '[data-colony-label="hub"]'))], ['44px', '36px', '3/8'])

    await click(button(pane, 'Zoom in'))
    assert.equal(map.getAttribute('data-colony-band'), 'full')
    approx(Number(map.getAttribute('data-colony-radius')), z1R, 0.2, `W=${W} zoom1 R`)
    assert.equal(req(pane, '[data-colony-label="thread-0"]').querySelectorAll('[data-colony-title]').length, 2)
    assert.equal(pane.querySelectorAll('[data-colony-ant-cell="thread-2"] [data-colony-handle]').length, 3)
    const qFull = req(pane, '[data-colony-ant="coordinator"] [data-ant="queen"]')
    assert.deepEqual([qFull.style.width, qFull.style.height], ['66px', '54px'])
    const hubFullText = textOf(req(pane, '[data-colony-label="hub"]'))
    assert.match(hubFullText, /Coordinator/)
    assert.match(hubFullText, /3 of 8 done/)

    await click(button(pane, 'Zoom in'))
    approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, `W=${W} zoom2 R=108`)
    await cleanup()
  }
})

test('links: <=18 all vs 19-cell none until selected, tiny middle clearance, dedupe, no-room skip, and short arrowhead-only', async () => {
  // 1. 19-cell map: 0 waiting links when nothing selected; selecting thread-0 draws only touching links; tiny hidden aims at cell middle.
  const { pane } = await openGraph(twentyThreadSwarm([{ author: 'coordinator', text: '@c-8 ping' }]), cleanups, { width: 336 })
  assert.equal(pane.querySelectorAll('[data-waiting-link]').length, 0, '19 cells + nothing selected -> 0 waiting links')
  await click(req(pane, '[data-colony-cell-btn="thread-0"]'))
  const selLinks = [...pane.querySelectorAll('[data-waiting-link]')].map((e) => e.getAttribute('data-waiting-link')).sort()
  assert.deepEqual(selLinks, ['c-2->w-1', 'c-4->coordinator', 'c-9->w-2', 'w-1->c-8'])
  const tinyBeam = req(pane, '[data-beam="coordinator->c-8"]')
  const [tx, ty] = parsePair(tinyBeam.getAttribute('data-link-to'))
  const [ex, ey] = pathEndpoints(tinyBeam).end
  const R = Number(req(pane, '[data-colony-map]').getAttribute('data-colony-radius'))
  approx(Math.hypot(tx - ex, ty - ey), 0.5 * R, 1, 'tiny hidden beam stops at 0.5*R clearance')
  await cleanup()

  // 2. <=18 cells: no-room skip (mid 24px < 32), short wait arrowhead-only (full 58px -> free 10 < 30), dedupe (two hidden targets).
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('a-1', { status: 'review', waiting_on: ['a-2'] }),
    member('a-2', { status: 'working' }),
    ...Array.from({ length: 6 }, (_, i) => member(`b-${i}`, { status: 'done', run_state: 'stopped' })),
    member('c-1', { status: 'review', waiting_on: ['b-4', 'b-5'] }),
  ]
  const plan = {
    goal: 'Link rules',
    threads: [
      { title: 'Pair', tasks: [{ title: 'T1', owner: 'a-1' }, { title: 'T2', owner: 'a-2' }] },
      { title: 'Crowded', tasks: Array.from({ length: 6 }, (_, i) => ({ title: `B${i}`, owner: `b-${i}` })) },
      { title: 'Third', tasks: [{ title: 'C1', owner: 'c-1' }] },
    ],
  }
  const { pane: p2, stage } = await openGraph({ members, plan }, cleanups, { width: 356 })
  // Mid (R=66.1): a-1 and a-2 are 24px apart (< 13+13+6=32) -> skipped; c-1->b-4 and c-1->b-5 both aim at +N -> deduped to 1.
  assert.equal(absent(p2, '[data-waiting-link="a-1->a-2"]'), true, 'no-room link skipped when len < pa+pb+6')
  assert.equal(p2.querySelectorAll('[data-waiting-link^="c-1->"]').length, 1, 'coincident hidden waiting links deduped')

  // Full (R=108 at 876px): a-1 and a-2 are 58px apart (pa+pb=48, free=10 < 30) -> arrowhead-only short wait link!
  await stage.resize(876)
  assert.equal(req(p2, '[data-waiting-link="a-1->a-2"]').getAttribute('data-waiting-short'), 'true', 'free < 30 draws arrowhead-only')
})
