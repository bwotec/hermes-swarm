// Colony port UX tests: zoom/scroll, keyboard focus, unchanged poll & resize, motion, and pt-BR.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, act, button, cleanup, click, hasButton, member, settle, textOf } from './harness.mjs'
import { approx, fourThreadSwarm, openGraph, req, stubReducedMotion, translateXY, twentyThreadSwarm } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

test('zoom steps, scroll box height/anchor, empty-map clear, ant/card open Member, wheel, and keep-in-view', async () => {
  const { pane, stage } = await openGraph(fourThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })

  // Empty map click clears selection; ant button click opens Member on Members tab.
  await click(req(pane, '[data-colony-cell="thread-0"]'))
  assert.equal(absent(pane, '[data-colony-card="thread-0"]'), false)
  await click(req(pane, '[data-colony-svg]'))
  assert.equal(absent(pane, '[data-colony-card]'), true, 'empty map click clears selection')

  await click(req(pane, '[data-colony-ant="alpha-1"]'))
  assert.equal(req(pane, '[data-tab="members"]').getAttribute('aria-selected'), 'true', 'ant click opens Members tab')
  await click(button(pane, 'Graph'))
  await click(req(pane, '[data-colony-cell-btn="thread-0"]'))
  await click(req(pane, '[data-colony-card-row="alpha-1"]'))
  assert.equal(req(pane, '[data-tab="members"]').getAttribute('aria-selected'), 'true', 'card row opens Members tab')
  await click(button(pane, 'Graph'))
  await stage.resize(336)

  const scroll = req(pane, '[data-colony-scroll]')
  const map = req(pane, '[data-colony-map]')
  const fitR = Number(map.getAttribute('data-colony-radius'))

  // Zoom in (x1.6), scroll box height = max(320, min(fitHeight, innerHeight - 160)), wheel untouched.
  await click(button(pane, 'Zoom in'))
  approx(Number(map.getAttribute('data-colony-radius')), fitR * 1.6, 0.25, 'Zoom in x1.6')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true')
  const boxH = parseFloat(scroll.style.height)
  assert.equal(boxH >= 320 && boxH <= 768 - 160, true, `scroll box height within bounds: ${boxH}`)
  assert.equal(scroll.scrollWidth > scroll.clientWidth, true, 'zoomed stage overflows scroll box')

  // Button zoom keeps box centre point anchored; Zoom in disables at R=108.
  await click(button(pane, 'Zoom in'))
  assert.equal(button(pane, 'Zoom in').disabled, true, 'Zoom in disabled at top')
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1)

  const wheel = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 })
  await act(async () => { scroll.dispatchEvent(wheel) })
  assert.equal(wheel.defaultPrevented, false, 'wheel is never prevented')

  // Zoom out + resize always keep scroll inside valid map bounds (part of map in view).
  await click(button(pane, 'Zoom out'))
  await stage.resize(566)
  assert.equal(scroll.scrollLeft <= Math.max(0, scroll.scrollWidth - scroll.clientWidth), true)
  assert.equal(scroll.scrollTop <= Math.max(0, scroll.scrollHeight - scroll.clientHeight), true)
})

test('keyboard: Tab reaches cell, ant, zoom and card buttons; focusing a cell button brings hex into view', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336 })
  await click(button(pane, 'Zoom in'))
  await click(req(pane, '[data-colony-cell-btn="thread-0"]'))

  for (const sel of [
    '[data-colony-cell-btn="thread-0"]',
    '[data-colony-ant="alpha-1"]',
    '[data-colony-zoom] button',
    '[data-colony-card-row="alpha-1"]',
  ]) {
    const el = req(pane, sel)
    assert.deepEqual([el.tagName, el.getAttribute('type'), el.getAttribute('tabindex') !== '-1'], ['BUTTON', 'button', true], sel)
  }
  const antLabel = req(pane, '[data-colony-ant="alpha-1"]').getAttribute('aria-label') ?? ''
  assert.match(antLabel, /^@alpha-1 · Ship checkout · /)

  // Scroll away to corner, then focus thread-3 button -> scroll box shifts to bring thread-3 hex into view.
  const scroll = req(pane, '[data-colony-scroll]')
  scroll.scrollLeft = 0
  scroll.scrollTop = 0
  const btn3 = req(pane, '[data-colony-cell-btn="thread-3"]')
  await act(async () => { btn3.focus() })
  await settle()
  assert.equal(absent(pane, '[data-colony-focus="thread-3"]'), false)
  const moved = scroll.scrollLeft > 0 || scroll.scrollTop > 0
  const cellBoxOk = scroll.scrollWidth <= scroll.clientWidth && scroll.scrollHeight <= scroll.clientHeight
  assert.equal(moved || cellBoxOk, true, 'focusing cell button scrolls hex into view when off-screen')
})

test('unchanged poll keeps exact same ant DOM nodes and positions with no glide; resize re-fits and clamps zoom', async () => {
  const { env, pane, stage } = await openGraph(fourThreadSwarm(), cleanups, { width: 336 })
  const map = req(pane, '[data-colony-map]')
  const beforeEl = req(pane, '[data-colony-ant="alpha-1"]')
  const beforeXY = translateXY(beforeEl)
  assert.equal(beforeEl.style.transition, '', 'no glide on first draw')

  await env.tick()
  const afterEl = req(pane, '[data-colony-ant="alpha-1"]')
  assert.equal(afterEl === beforeEl, true, 'unchanged poll keeps identical ant DOM element')
  assert.deepEqual(translateXY(afterEl), beforeXY, 'unchanged poll keeps identical ant position')
  assert.equal(afterEl.style.transition, '', 'unchanged poll starts no glide')

  // Zoom in at 336px, then widen to 876px -> re-fits to R=108 and clamps zoom back to 1 (zoom buttons hide).
  await click(button(pane, 'Zoom in'))
  assert.equal(req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'), 'true')
  await stage.resize(876)
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, 'resize re-fits to 108')
  assert.equal(req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'), 'false', 'zoom clamped to new zmax=1')
  assert.equal(hasButton(pane, 'Zoom in'), false, 'zoom buttons hidden when zmax < 1.15')
})

test('motion: cell move glides 0.55s, no glide on first draw, zoom step, or reduced motion; pt-BR strings render', async () => {
  const noThreads = {
    members: [
      member('coordinator', { role: 'coordinator', status: 'needs_attention' }),
      member('m-1', { status: 'working' }),
      member('m-2', { status: 'done', run_state: 'stopped' }),
    ],
    plan: { goal: 'Ad-hoc' },
  }
  const { env, pane } = await openGraph(noThreads, cleanups, { width: 356 })
  const ant1 = req(pane, '[data-colony-ant="m-1"]')
  const startXY = translateXY(ant1)
  assert.equal(ant1.style.transition, '', 'first draw has no glide transition')

  // Zoom step sets no transition.
  await click(button(pane, 'Zoom in'))
  assert.equal(req(pane, '[data-colony-ant="m-1"]').style.transition, '', 'zoom step has no glide transition')

  // Next draw at same zoom moving m-1 from working -> done cell restores 0.55s glide on the same ant element.
  const zoomedXY = translateXY(req(pane, '[data-colony-ant="m-1"]'))
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'needs_attention' }),
    member('m-1', { status: 'done', run_state: 'stopped' }),
    member('m-2', { status: 'done', run_state: 'stopped' }),
  ])
  await env.tick()
  const movedAnt = req(pane, '[data-colony-ant="m-1"]')
  assert.equal(movedAnt === ant1, true, 'ant keeps DOM identity across cell move')
  assert.notDeepEqual(translateXY(movedAnt), zoomedXY, 'ant moved to done cell')
  assert.match(movedAnt.style.transition, /transform\s+0?\.55s\s+cubic-bezier\(\s*0?\.3,\s*0?\.7,\s*0?\.2,\s*1\)/)
  assert.match(movedAnt.style.transition, /opacity\s+0?\.3s/)
  assert.match(movedAnt.style.transition, /filter\s+0?\.3s/)
  assert.notDeepEqual(startXY, zoomedXY)
  await cleanup()

  // Reduced motion: cell move sets no transition.
  stubReducedMotion(true, cleanups)
  const { env: envRm, pane: paneRm } = await openGraph(noThreads, cleanups, { width: 356 })
  envRm.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'needs_attention' }),
    member('m-1', { status: 'done', run_state: 'stopped' }),
    member('m-2', { status: 'done', run_state: 'stopped' }),
  ])
  await envRm.tick()
  assert.equal(req(paneRm, '[data-colony-ant="m-1"]').style.transition, '', 'reduced motion sets no transition')
  await cleanup()

  // pt-BR: tally line, tiny legend swatches, needs you, no tasks.
  const { pane: ptTiny } = await openGraph(twentyThreadSwarm(), cleanups, { language: 'pt-BR', width: 336 })
  assert.match(textOf(req(ptTiny, '[data-colony-tally]')), /19 frentes/)
  assert.match(textOf(req(ptTiny, '[data-colony-legend]')), /Trabalhando.*Aguardando.*Concluído/)
  await cleanup()

  const { pane: ptHub } = await openGraph(noThreads, cleanups, { language: 'pt-BR', width: 356 })
  assert.match(textOf(req(ptHub, '[data-colony-label="hub"]')), /precisa de você/)
})

test('drag -> Fit -> first click on a readable cell opens its card immediately', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336 })
  await click(button(pane, 'Zoom in'))
  const scroll = req(pane, '[data-colony-scroll]')
  scroll.scrollLeft = 60; scroll.scrollTop = 60
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId: 31, button: 0, buttons: 1 }))
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 70, clientY: 75, pointerId: 31, button: 0, buttons: 1 }))
    scroll.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, clientX: 70, clientY: 75, pointerId: 31, button: 0 }))
  })
  await click(button(pane, 'Fit'))
  const cell = req(pane, '[data-colony-cell="thread-0"]')
  await act(async () => {
    cell.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 50, pointerId: 32, button: 0, buttons: 1 }))
    cell.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, clientX: 50, clientY: 50, pointerId: 32, button: 0 }))
  })
  await click(cell)
  assert.equal(absent(pane, '[data-colony-card="thread-0"]'), false, 'first click after drag -> Fit opens card')
})

test('swapping cells keeps ant DOM nodes and sibling order in [data-colony-ants] stable for CSS glide', async () => {
  const lead = member('coordinator', { role: 'coordinator', status: 'working' })
  const { env, pane } = await openGraph({ members: [lead, member('m-1', { status: 'working' }), member('m-2', { status: 'done', run_state: 'stopped' })], plan: { goal: 'Swap' } }, cleanups, { width: 356 })
  const orderOf = () => [...req(pane, '[data-colony-ants]').children].map((el) => el.getAttribute('data-colony-ant'))
  const [el1, el2] = [req(pane, '[data-colony-ant="m-1"]'), req(pane, '[data-colony-ant="m-2"]')]
  assert.deepEqual(orderOf(), ['coordinator', 'm-1', 'm-2'])
  env.backend.setMembers('sw1', [lead, member('m-1', { status: 'done', run_state: 'stopped' }), member('m-2', { status: 'working' })])
  await env.tick()
  assert.deepEqual([req(pane, '[data-colony-ant="m-1"]') === el1, req(pane, '[data-colony-ant="m-2"]') === el2], [true, true], 'same DOM nodes preserved')
  assert.deepEqual(orderOf(), ['coordinator', 'm-1', 'm-2'], 'sibling DOM order stays unchanged so glide is not cancelled')
})

function twoThreadSwarm() {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('alpha-1', { status: 'working' }),
    member('beta-1', { status: 'done', run_state: 'stopped' }),
  ]
  const plan = {
    goal: 'Two streams',
    threads: [
      { title: 'Checkout pipeline validation', tasks: [{ title: 'Ship checkout', owner: 'alpha-1' }] },
      { title: 'Payment webhook hardening', tasks: [{ title: 'Audit signatures', owner: 'beta-1' }] },
    ],
  }
  return { members, plan }
}

function svgTranslateXY(el) {
  const m = /translate\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/.exec(el.getAttribute('transform') ?? '')
  assert.equal(m !== null, true, `missing svg translate: "${el.getAttribute('transform')}"`)
  return [Number(m[1]), Number(m[2])]
}

function titleBoxInMap(pane, cellId) {
  const group = req(pane, `[data-colony-label="${cellId}"]`)
  const [cx, cy] = svgTranslateXY(group)
  const lines = [...group.querySelectorAll('[data-colony-title]')]
  assert.equal(lines.length > 0, true, `${cellId} renders title lines`)
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  for (const line of lines) {
    const dx = Number(line.getAttribute('x') ?? 0)
    const dy = Number(line.getAttribute('y') ?? 0)
    const fontSize = parseFloat(line.style.fontSize) || 12
    const w = textOf(line).length * (fontSize >= 12 ? 6.8 : 6.0)
    x1 = Math.min(x1, cx + dx - w / 2)
    x2 = Math.max(x2, cx + dx + w / 2)
    y1 = Math.min(y1, cy + dy - fontSize * 0.85)
    y2 = Math.max(y2, cy + dy + fontSize * 0.15)
  }
  return { x1, y1, x2, y2, cx, cy }
}

function assertTitleInViewport(pane, cellId, label) {
  const scroll = req(pane, '[data-colony-scroll]')
  const vw = scroll.clientWidth
  const vh = scroll.clientHeight
  assert.equal(vw > 0 && vh > 0, true, `${label}: scroll viewport has non-zero size (${vw}x${vh})`)
  const left = scroll.scrollLeft
  const top = scroll.scrollTop
  const right = left + vw
  const bottom = top + vh
  const box = titleBoxInMap(pane, cellId)
  assert.equal(
    box.x1 >= left && box.x2 <= right,
    true,
    `${label}: title x [${box.x1.toFixed(1)}, ${box.x2.toFixed(1)}] inside viewport [${left.toFixed(1)}, ${right.toFixed(1)}]`,
  )
  assert.equal(
    box.y1 >= top && box.y2 <= bottom,
    true,
    `${label}: title y [${box.y1.toFixed(1)}, ${box.y2.toFixed(1)}] inside viewport [${top.toFixed(1)}, ${bottom.toFixed(1)}]`,
  )
}

function hoverTipOf(el) {
  return el.closest('[data-tip]')?.getAttribute('data-tip') ?? el.getAttribute('title') ?? ''
}

test('zoomed Colony at 360 px resized to 380 px clamps zoom, keeps Zoom out and Fit enabled, and Fit restores fitRadius', async () => {
  const { pane, stage } = await openGraph(twoThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })
  const map = req(pane, '[data-colony-map]')
  const scroll = req(pane, '[data-colony-scroll]')
  const fitR336 = (336 - 8) / 3.5 - 3.5
  const fitR356 = (356 - 8) / 3.5 - 3.5
  approx(Number(map.getAttribute('data-colony-radius')), fitR336, 0.1, '2-thread stage 336 fitRadius')

  await click(button(pane, 'Zoom in'))
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, 'Zoom in at 336 hits cap R=108')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true')

  await stage.resize(356)
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, 'radius stays clamped at new zmax cap R=108')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true', 'stays zoomed after 336 -> 356 resize')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar stays present when zoomed after resize to 356')
  assert.deepEqual(
    [button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled, button(pane, 'Zoom in').disabled],
    [false, false, true],
    'Zoom out and Fit enabled while Zoom in is disabled at cap',
  )

  await click(button(pane, 'Fit'))
  approx(Number(map.getAttribute('data-colony-radius')), fitR356, 0.1, 'Fit returns radius to 356 fitRadius')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', 'Fit exits zoomed state')

  await stage.resize(336)
  await click(button(pane, 'Zoom in'))
  await stage.resize(356)
  await stage.resize(336)
  approx(Number(map.getAttribute('data-colony-radius')), fitR336 * (108 / fitR356), 0.15, 'stored zoom was clamped to 356 zmax')
})

test('zoomed Colony widened 1 px across show-at-Fit threshold keeps Zoom out and Fit enabled until Fit', async () => {
  const { pane, stage } = await openGraph(twoThreadSwarm(), cleanups, { width: 394, innerHeight: 768 })
  const map = req(pane, '[data-colony-map]')
  const scroll = req(pane, '[data-colony-scroll]')
  const fitR394 = (394 - 8) / 3.5 - 3.5
  const fitR395 = (395 - 8) / 3.5 - 3.5

  approx(Number(map.getAttribute('data-colony-radius')), fitR394, 0.1, '2-thread stage 394 fitRadius')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar present at stage 394 (step gain ~ 1.21 px >= 1)')
  assert.equal(button(pane, 'Zoom in').disabled, false, 'Zoom in enabled at stage 394 Fit')

  await click(button(pane, 'Zoom in'))
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, 'Zoom in at stage 394 hits cap R=108')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true')

  await stage.resize(395)
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, 'radius remains at cap R=108 after 1 px widen')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true', 'still zoomed at stage 395 (zmax ~ 1.0087 > 1.001)')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar stays visible while zoomed below 1 px Fit threshold')
  assert.deepEqual(
    [button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled, button(pane, 'Zoom in').disabled],
    [false, false, true],
    'Zoom out and Fit stay enabled while Zoom in is disabled at cap',
  )

  await click(button(pane, 'Fit'))
  approx(Number(map.getAttribute('data-colony-radius')), fitR395, 0.1, 'Fit returns radius to 395 fitRadius')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false')
  assert.equal(absent(pane, '[data-colony-zoom]'), true, 'zoom bar hides at Fit once one Zoom in step adds < 1 px')
})

test('2-thread Colony at 380 px Fit (stage 356, zmax ~ 1.126) shows zoom bar with Zoom in enabled and Zoom out / Fit disabled', async () => {
  const { pane } = await openGraph(twoThreadSwarm(), cleanups, { width: 356, innerHeight: 768 })
  const map = req(pane, '[data-colony-map]')
  const scroll = req(pane, '[data-colony-scroll]')
  const fitR = Number(map.getAttribute('data-colony-radius'))

  approx(108 / fitR, 1.126, 0.002, '2-thread stage 356 zmax is ~1.126')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', 'starts at Fit')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar shown at 380 px Fit when zmax ~ 1.126')
  assert.deepEqual(
    [button(pane, 'Zoom in').disabled, button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled],
    [false, true, true],
    'Zoom in enabled, Zoom out and Fit disabled at Fit',
  )
})

test('Zoom in anchors around the selected cell so its title stays inside the viewport, or the hub when unselected', async () => {
  const { pane } = await openGraph(fourThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })
  await click(req(pane, '[data-colony-cell="thread-1"]'))
  await click(button(pane, 'Zoom in'))
  assertTitleInViewport(pane, 'thread-1', 'selected lower-right thread-1 on Zoom in')

  await click(button(pane, 'Fit'))
  await click(req(pane, '[data-colony-cell="thread-0"]'))
  await click(button(pane, 'Zoom in'))
  assertTitleInViewport(pane, 'thread-0', 'selected top thread-0 on Zoom in')
  await cleanup()

  const { pane: twoPane } = await openGraph(twoThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })
  const scroll = req(twoPane, '[data-colony-scroll]')
  await click(button(twoPane, 'Zoom in'))
  assert.equal(scroll.style.transitionProperty, 'none', 'colony scroll disables CSS transitions so zoom layout is synchronous')
  assert.equal(req(twoPane, '[data-colony-map]').style.transitionProperty, 'none', 'colony map disables CSS transitions so zoom layout is synchronous')
  const [hubX, hubY] = svgTranslateXY(req(twoPane, '[data-colony-label="hub"]'))
  const maxL = Math.max(0, scroll.scrollWidth - scroll.clientWidth)
  const maxT = Math.max(0, scroll.scrollHeight - scroll.clientHeight)
  approx(scroll.scrollLeft, Math.max(0, Math.min(maxL, hubX - scroll.clientWidth / 2)), 1, 'no-selection Zoom in anchors scrollLeft on hub')
  approx(scroll.scrollTop, Math.max(0, Math.min(maxT, hubY - scroll.clientHeight / 2)), 1, 'no-selection Zoom in anchors scrollTop on hub')

  await click(button(twoPane, 'Fit'))
  await click(req(twoPane, '[data-colony-cell="thread-1"]'))
  await click(button(twoPane, 'Zoom in'))
  assertTitleInViewport(twoPane, 'thread-1', '2-thread selected lower-right thread-1 on Zoom in')
  const [t1X, t1Y] = svgTranslateXY(req(twoPane, '[data-colony-label="thread-1"]'))
  approx(scroll.scrollLeft, Math.max(0, Math.min(maxL, t1X - scroll.clientWidth / 2)), 1, 'selected thread-1 anchors scrollLeft on cell')
  approx(scroll.scrollTop, Math.max(0, Math.min(maxT, t1Y - scroll.clientHeight / 2)), 1, 'selected thread-1 anchors scrollTop on cell')
})

test('Fit button exposes "Fit whole Colony" (en) and "Ajustar a Colônia inteira" (pt-BR) as hover tooltip and accessible name', async () => {
  const { pane: enPane } = await openGraph(twoThreadSwarm(), cleanups, { language: 'en', width: 336 })
  const fitEn = button(enPane, 'Fit')
  assert.equal(hoverTipOf(fitEn), 'Fit whole Colony', 'en Fit hover tooltip')
  assert.equal(fitEn.getAttribute('aria-label'), 'Fit whole Colony', 'en Fit accessible name')
  await cleanup()

  const { pane: ptPane } = await openGraph(twoThreadSwarm(), cleanups, { language: 'pt-BR', width: 336 })
  const fitPt = button(ptPane, 'Ajustar')
  assert.equal(hoverTipOf(fitPt), 'Ajustar a Colônia inteira', 'pt-BR Fit hover tooltip')
  assert.equal(fitPt.getAttribute('aria-label'), 'Ajustar a Colônia inteira', 'pt-BR Fit accessible name')
})

function eightThreadSwarm() {
  const workers = Array.from({ length: 8 }, (_, i) => member(`w-${i + 1}`, { status: 'working' }))
  const threads = workers.map((m, i) => ({
    title: `Stream ${i + 1}`,
    tasks: [{ title: `Task ${i + 1}`, owner: m.name }],
  }))
  return {
    members: [member('coordinator', { role: 'coordinator', status: 'working' }), ...workers],
    plan: { goal: 'Eight streams', threads },
  }
}

test('zoom bar shows at Fit whenever one Zoom in step adds >= 1 CSS px of radius (405 px probe, round-trip, and 1 px boundary)', async () => {
  const fitR381 = (381 - 8) / 3.5 - 3.5
  const fitR386 = (386 - 8) / 3.5 - 3.5
  const fitR395 = (395 - 8) / 3.5 - 3.5

  const { pane } = await openGraph(twoThreadSwarm(), cleanups, { width: 381, innerHeight: 768 })
  const map = req(pane, '[data-colony-map]')
  const scroll = req(pane, '[data-colony-scroll]')

  approx(Number(map.getAttribute('data-colony-radius')), fitR381, 0.1, '2-thread stage 381 fitRadius')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', 'starts at Fit')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar shown at 405 px Fit (stage 381, step gain ~ 4.93 px >= 1)')
  assert.deepEqual(
    [button(pane, 'Zoom in').disabled, button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled],
    [false, true, true],
    'Zoom in enabled, Zoom out and Fit disabled at 405 px Fit',
  )

  await click(button(pane, 'Zoom in'))
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, 'Zoom in at 405 px enlarges radius to 108')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true')

  await click(button(pane, 'Fit'))
  approx(Number(map.getAttribute('data-colony-radius')), fitR381, 0.1, 'Fit returns radius to 381 fitRadius')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar stays visible after Fit at 405 px')
  assert.deepEqual(
    [button(pane, 'Zoom in').disabled, button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled],
    [false, true, true],
    'Zoom in stays enabled after Fit at 405 px',
  )

  await click(button(pane, 'Zoom in'))
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.1, 'Zoom in re-enlarges to 108 without resizing')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true')
  await cleanup()

  const { pane: rtPane, stage: rtStage } = await openGraph(twoThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })
  const rtMap = req(rtPane, '[data-colony-map]')
  const rtScroll = req(rtPane, '[data-colony-scroll]')

  await click(button(rtPane, 'Zoom in'))
  await rtStage.resize(386)
  await rtStage.resize(381)
  approx(Number(rtMap.getAttribute('data-colony-radius')), fitR381 * (108 / fitR386), 0.1, '360 -> + -> 410 -> 405 intermediate radius')
  assert.deepEqual(
    [button(rtPane, 'Zoom out').disabled, button(rtPane, 'Zoom in').disabled, button(rtPane, 'Fit').disabled],
    [false, false, false],
    'all three buttons enabled at intermediate 405 px zoom',
  )

  await click(button(rtPane, 'Zoom in'))
  approx(Number(rtMap.getAttribute('data-colony-radius')), 108, 0.1, 'Zoom in from intermediate 405 px reaches R=108')
  await click(button(rtPane, 'Fit'))
  approx(Number(rtMap.getAttribute('data-colony-radius')), fitR381, 0.1, 'Fit returns round-trip 405 px to fitRadius')
  assert.equal(rtScroll.getAttribute('data-zoomed'), 'false')
  assert.equal(absent(rtPane, '[data-colony-zoom]'), false, 'zoom bar stays visible after Fit in 360 -> 410 -> 405 round-trip')
  assert.equal(button(rtPane, 'Zoom in').disabled, false, 'Zoom in stays enabled after Fit in round-trip')

  await click(button(rtPane, 'Zoom in'))
  approx(Number(rtMap.getAttribute('data-colony-radius')), 108, 0.1, 'Zoom in re-enlarges to 108 after Fit in round-trip')
  assert.equal(rtScroll.getAttribute('data-zoomed'), 'true')
  await cleanup()

  const { pane: subPxPane } = await openGraph(twoThreadSwarm(), cleanups, { width: 395, innerHeight: 768 })
  approx(Number(req(subPxPane, '[data-colony-map]').getAttribute('data-colony-radius')), fitR395, 0.1, '2-thread stage 395 fitRadius')
  assert.equal(req(subPxPane, '[data-colony-scroll]').getAttribute('data-zoomed'), 'false')
  assert.equal(absent(subPxPane, '[data-colony-zoom]'), true, 'zoom bar hidden at Fit when one step adds < 1 CSS px (stage 395, gain ~ 0.93 px)')
  await cleanup()

  const { pane: eightPane, stage: eightStage } = await openGraph(eightThreadSwarm(), cleanups, { width: 892, innerHeight: 768 })
  const eightMap = req(eightPane, '[data-colony-map]')
  approx(Number(eightMap.getAttribute('data-colony-radius')), 107, 0.01, '8-thread stage 892 fitRadius is 107.0')
  assert.equal(absent(eightPane, '[data-colony-zoom]'), false, 'zoom bar shown at exact 1.0 px radius-step boundary (8 threads, stage 892)')
  assert.deepEqual(
    [button(eightPane, 'Zoom in').disabled, button(eightPane, 'Zoom out').disabled, button(eightPane, 'Fit').disabled],
    [false, true, true],
    'Zoom in enabled at exact 1.0 px boundary',
  )

  await click(button(eightPane, 'Zoom in'))
  approx(Number(eightMap.getAttribute('data-colony-radius')), 108, 0.01, 'Zoom in at exact 1.0 px boundary enlarges radius to 108')
  await click(button(eightPane, 'Fit'))
  await eightStage.resize(893)
  approx(Number(eightMap.getAttribute('data-colony-radius')), 107.125, 0.02, '8-thread stage 893 fitRadius is 107.125')
  assert.equal(req(eightPane, '[data-colony-scroll]').getAttribute('data-zoomed'), 'false')
  assert.equal(absent(eightPane, '[data-colony-zoom]'), true, 'zoom bar hidden at Fit below 1.0 px boundary (8 threads, stage 893, gain 0.875 px)')
})

test('resize within 0.5 CSS px of Fit snaps to Fit and clears stored zoom, while > 0.5 px stays zoomed', async () => {
  const fitR300 = (300 - 8) / 3.5 - 3.5
  const fitR336 = (336 - 8) / 3.5 - 3.5
  const fitR396 = (396 - 8) / 3.5 - 3.5
  const fitR397 = (397 - 8) / 3.5 - 3.5
  const fitR398 = (398 - 8) / 3.5 - 3.5

  const { pane, stage } = await openGraph(twoThreadSwarm(), cleanups, { width: 336, innerHeight: 768 })
  const map = req(pane, '[data-colony-map]')
  const scroll = req(pane, '[data-colony-scroll]')

  await click(button(pane, 'Zoom in'))
  await stage.resize(396)
  approx(Number(map.getAttribute('data-colony-radius')), 108, 0.02, 'stage 396 stays at cap R=108 (0.64 px > 0.5 px from Fit)')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true', 'stage 396 stays zoomed when R - fitRadius > 0.5 px')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar stays visible at stage 396 while > 0.5 px from Fit')
  assert.deepEqual(
    [button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled, button(pane, 'Zoom in').disabled],
    [false, false, true],
    'Zoom out and Fit enabled while Zoom in is disabled at stage 396 cap',
  )

  await stage.resize(397)
  approx(Number(map.getAttribute('data-colony-radius')), fitR397, 0.02, 'stage 397 snaps to fitRadius (0.36 px <= 0.5 px)')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', 'stage 397 snaps out of zoomed state')
  assert.equal(absent(pane, '[data-colony-zoom]'), true, 'zoom bar hides at snapped Fit when one step adds < 1 px')

  await stage.resize(336)
  approx(Number(map.getAttribute('data-colony-radius')), fitR336, 0.02, 're-narrowing to 336 stays at Fit because stored zoom snapped to 1')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', 're-narrowing after 0.5 px snap stays at Fit')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar follows at-Fit rule after re-narrowing to 336')
  assert.deepEqual(
    [button(pane, 'Zoom in').disabled, button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled],
    [false, true, true],
    'at-Fit controls after re-narrowing to 336 (Zoom in enabled, Zoom out and Fit disabled)',
  )

  await click(button(pane, 'Zoom in'))
  await stage.resize(396)
  assert.equal(scroll.getAttribute('data-zoomed'), 'true')
  await stage.resize(300)
  approx(Number(map.getAttribute('data-colony-radius')), fitR300, 0.02, '396 -> 300 snaps to fitRadius (0.48 px <= 0.5 px)')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', '396 -> 300 snaps to Fit even though zoom > 1.001')
  assert.equal(absent(pane, '[data-colony-zoom]'), false, 'zoom bar stays shown at snapped Fit when one step adds >= 1 px (stage 300)')
  assert.deepEqual(
    [button(pane, 'Zoom in').disabled, button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled],
    [false, true, true],
    'snapped Fit at stage 300 follows at-Fit rule (Zoom in enabled, Zoom out and Fit disabled)',
  )

  await stage.resize(396)
  approx(Number(map.getAttribute('data-colony-radius')), fitR396, 0.02, 'widening back to 396 stays at Fit after 396 -> 300 snap')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false')
  assert.equal(absent(pane, '[data-colony-zoom]'), true)

  await stage.resize(336)
  await click(button(pane, 'Zoom in'))
  await stage.resize(398)
  approx(Number(map.getAttribute('data-colony-radius')), fitR398, 0.02, '336 -> 398 snaps to fitR398 instead of leaving R=108')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false')
  assert.equal(absent(pane, '[data-colony-zoom]'), true)

  await stage.resize(336)
  approx(Number(map.getAttribute('data-colony-radius')), fitR336, 0.02, 're-narrowing from 398 leaves no stale non-Fit zoom')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false')
  assert.deepEqual(
    [button(pane, 'Zoom in').disabled, button(pane, 'Zoom out').disabled, button(pane, 'Fit').disabled],
    [false, true, true],
    'at-Fit controls after 336 -> 398 -> 336',
  )
})
