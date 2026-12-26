// Colony zoom: manual zoom has its own ceiling (about 3x the Fit cell size), so every zoom-in click
// from Fit grows cells by the zoom factor, Zoom out and Fit undo it, and the bar shows on every map.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, absent, button, cleanup, click, member, textOf } from './harness.mjs'
import { approx, byThread, openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

/** Measured Swarm shape: three job cells (1, 1 and 2 Members) plus Worker with six Members that own no task. */
function measuredShapeSwarm() {
  const threaded = ['cli', 'upgrade', 'rev-a', 'rev-b']
  const unthreaded = ['ban', 'qa47', 'race47', 'check-a', 'check-b', 'conc47']
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    ...threaded.map((n) => member(n, { status: 'working' })),
    ...unthreaded.map((n) => member(n, { status: 'working' })),
  ]
  const plan = {
    goal: 'Ship the upgrade',
    threads: [
      { title: 'Tooling', tasks: [{ title: 'CLI', owner: 'cli' }] },
      { title: 'App upgrade', tasks: [{ title: 'Upgrade', owner: 'upgrade' }] },
      { title: 'Review before PR', tasks: [{ title: 'Standards', owner: 'rev-a' }, { title: 'Ticket', owner: 'rev-b' }] },
    ],
  }
  return byThread({ members, plan })
}

// Four outer cells span five radius units: fit = (stage - 8) / 5, Fit radius = min(108, fit - gap / 2).
const fitRadiusAt = (stage) => {
  const fit = (stage - 8) / 5
  return Math.min(108, fit - Math.max(3, Math.min(7, 2 * fit - 85)) / 2)
}
const radiusOf = (pane) => Number(req(pane, '[data-colony-map]').getAttribute('data-colony-radius'))
const zoomedOf = (pane) => req(pane, '[data-colony-scroll]').getAttribute('data-zoomed')
const buttonStates = (pane) => ['Zoom out', 'Zoom in', 'Fit'].map((label) => (button(pane, label).disabled ? 'off' : 'on'))

// Pane widths 360, 560, 930 and 1200 px give stages 24 px narrower; the bare widths are measured as stages too.
const STAGES = [336, 360, 536, 560, 906, 930, 1176, 1200]

for (const stage of STAGES) {
  test(`stage ${stage}: one Zoom in from Fit grows the radius by 1.6x, Zoom out and Fit return to Fit`, async () => {
    const { pane } = await openGraph(measuredShapeSwarm(), cleanups, { width: stage, innerHeight: 768 })
    const fitR = fitRadiusAt(stage)
    assert.equal(req(pane, '[data-colony-cell="job:Worker"]').tagName.toLowerCase(), 'g', 'measured shape has a Worker cell')
    approx(radiusOf(pane), fitR, 0.02, `stage ${stage} Fit radius`)
    assert.equal(absent(pane, '[data-colony-zoom]'), false, `stage ${stage}: zoom bar shows at Fit`)
    assert.deepEqual(buttonStates(pane), ['off', 'on', 'off'], `stage ${stage}: at Fit only Zoom in is enabled`)

    await click(button(pane, 'Zoom in'))
    approx(radiusOf(pane), fitR * 1.6, 0.02, `stage ${stage}: one Zoom in grows the radius by the zoom factor`)
    assert.equal(zoomedOf(pane), 'true', `stage ${stage}: zoomed after one Zoom in`)
    assert.deepEqual(buttonStates(pane), ['on', 'on', 'on'], `stage ${stage}: all three buttons enabled after one Zoom in`)

    await click(button(pane, 'Zoom out'))
    approx(radiusOf(pane), fitR, 0.02, `stage ${stage}: Zoom out returns to Fit`)
    assert.equal(zoomedOf(pane), 'false')
    assert.deepEqual(buttonStates(pane), ['off', 'on', 'off'], `stage ${stage}: Zoom out lands on Fit`)

    await click(button(pane, 'Zoom in'))
    await click(button(pane, 'Fit'))
    approx(radiusOf(pane), fitR, 0.02, `stage ${stage}: Fit returns to Fit`)
    assert.equal(zoomedOf(pane), 'false')
  })
}

test('repeated Zoom in climbs by the zoom factor to three times the Fit radius, then disables only Zoom in', async () => {
  for (const stage of [336, 906]) {
    const { pane } = await openGraph(measuredShapeSwarm(), cleanups, { width: stage, innerHeight: 768 })
    const fitR = fitRadiusAt(stage)
    await click(button(pane, 'Zoom in'))
    approx(radiusOf(pane), fitR * 1.6, 0.02, `stage ${stage} first step`)
    await click(button(pane, 'Zoom in'))
    approx(radiusOf(pane), fitR * 2.56, 0.02, `stage ${stage} second step`)
    await click(button(pane, 'Zoom in'))
    approx(radiusOf(pane), fitR * 3, 0.02, `stage ${stage} third step reaches the manual ceiling`)
    assert.deepEqual(buttonStates(pane), ['on', 'off', 'on'], `stage ${stage}: Zoom in disabled at the ceiling`)

    await click(button(pane, 'Zoom out'))
    approx(radiusOf(pane), (fitR * 3) / 1.6, 0.02, `stage ${stage}: Zoom out steps back by the factor`)
    await click(button(pane, 'Fit'))
    approx(radiusOf(pane), fitR, 0.02, `stage ${stage}: Fit after several steps`)
    await cleanup()
  }
})

const labelFontPx = (pane, cellId) => parseFloat(req(pane, `[data-colony-label="${cellId}"] [data-colony-title]`).style.fontSize)
const antWidthPx = (pane, name) => parseFloat(req(pane, `[data-colony-ant="${name}"] [data-ant]`).style.width)

test('each zoom step keeps or enlarges titles and ants, draws them at their own size, and Fit restores the Fit sizes', async () => {
  const eight = {
    members: [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 8 }, (_, i) => member(`worker-${i}`, { status: 'working' }))],
    plan: { goal: 'Eight', threads: Array.from({ length: 8 }, (_, i) => ({ title: `Stream ${i + 1}`, tasks: [{ title: 'Build', owner: `worker-${i}` }] })) },
  }
  for (const [swarm, cell, ant, width] of [[byThread(eight), 'job:Stream 1', 'worker-0', 356], [measuredShapeSwarm(), 'job:App upgrade', 'upgrade', 906]]) {
    const { pane } = await openGraph(swarm, cleanups, { width, innerHeight: 768 })
    const sizes = () => [labelFontPx(pane, cell), antWidthPx(pane, ant), antWidthPx(pane, 'coordinator')]
    const fit = sizes()
    let last = fit
    while (!button(pane, 'Zoom in').disabled) {
      await click(button(pane, 'Zoom in'))
      const now = sizes()
      now.forEach((size, i) => assert.ok(size >= last[i], `stage ${width}, R ${radiusOf(pane)}: ${last} -> ${now}`))
      for (const el of [...pane.querySelectorAll('[data-colony-ant]')]) assert.doesNotMatch(el.style.transform, /scale\(/, 'no stretched art')
      assert.equal(pane.querySelectorAll('[data-colony-label][transform]').length, 0, 'no stretched text')
      last = now
    }
    last.forEach((size, i) => assert.ok(size >= fit[i] * 1.4, `stage ${width}: at the ceiling ${last} against ${fit} at Fit`))
    await click(button(pane, 'Fit'))
    assert.deepEqual(sizes(), fit, 'Fit restores the Fit sizes')
    await cleanup()
  }
})

test('a zoom step never shows fewer Members', async () => {
  const crew = ['c-1', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6', 'c-7']
  const swarm = {
    members: [member('coordinator', { role: 'coordinator' }), ...crew.map((n) => member(n, { status: 'working' })), member('solo', { status: 'working' })],
    plan: {
      goal: 'Two',
      threads: [
        { title: 'Crew', tasks: crew.map((n) => ({ title: `Task ${n}`, owner: n })) },
        { title: 'Solo', tasks: [{ title: 'Task solo', owner: 'solo' }] },
      ],
    },
  }
  // Two job cells: the Fit radius at stage 165 is 42.5 px.
  const { pane } = await openGraph(byThread(swarm), cleanups, { width: 165, innerHeight: 768 })
  const shown = () => [pane.querySelectorAll('[data-colony-ant-cell="job:Crew"]').length, textOf(req(pane, '[data-colony-label="job:Crew"] [data-colony-overflow]'))]
  assert.ok(shown()[0] < 5, `precondition: the Fit cell has no room for five ants (${shown()})`)
  let last = shown()[0]
  while (!button(pane, 'Zoom in').disabled) {
    await click(button(pane, 'Zoom in'))
    const [ants, more] = shown()
    assert.ok(ants >= last, `${ants} ants after ${last}`)
    assert.equal(more, `+${7 - ants}`)
    last = ants
  }
  assert.equal(last, 5)
})

test('the zoom bar shows with Zoom in enabled at widths where Fit used to sit at the shared ceiling', async () => {
  const eight = {
    members: [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 8 }, (_, i) => member(`w-${i + 1}`, { status: 'working' }))],
    plan: { goal: 'Eight', threads: Array.from({ length: 8 }, (_, i) => ({ title: `Stream ${i + 1}`, tasks: [{ title: 'Build', owner: `w-${i + 1}` }] })) },
  }
  const two = {
    members: [member('coordinator', { role: 'coordinator' }), member('a-1', { status: 'working' }), member('b-1', { status: 'working' })],
    plan: { goal: 'Two', threads: [{ title: 'Alpha', tasks: [{ title: 'A', owner: 'a-1' }] }, { title: 'Beta', tasks: [{ title: 'B', owner: 'b-1' }] }] },
  }
  for (const [label, swarm, stage] of [['2 threads', two, 395], ['2 threads', two, 900], ['8 threads', eight, 893]]) {
    const { pane } = await openGraph(byThread(swarm), cleanups, { width: stage, innerHeight: 768 })
    const fitR = radiusOf(pane)
    assert.equal(absent(pane, '[data-colony-zoom]'), false, `${label} at ${stage}: zoom bar shows at Fit`)
    assert.deepEqual(buttonStates(pane), ['off', 'on', 'off'], `${label} at ${stage}: only Zoom in enabled at Fit`)
    await click(button(pane, 'Zoom in'))
    approx(radiusOf(pane), fitR * 1.6, 0.02, `${label} at ${stage}: Zoom in grows by 1.6x`)
    await cleanup()
  }
})

test('a stored zoom within 5 px of Fit counts as Fit; beyond it the zoom is kept', async () => {
  const { colonyLayout } = await import(new URL(`file://${PLUGIN_PATH}`).href)
  const ids = ['thread-0', 'thread-1']
  const fit = colonyLayout(ids, 336, 1)
  const near = colonyLayout(ids, 336, 1 + 4.9 / fit.fitRadius)
  assert.deepEqual([near.zoom, Number(near.R.toFixed(3))], [1, Number(fit.fitRadius.toFixed(3))], '4.9 px above Fit snaps to Fit')
  const far = colonyLayout(ids, 336, 1 + 5.1 / fit.fitRadius)
  approx(far.R - fit.fitRadius, 5.1, 1e-6, '5.1 px above Fit stays zoomed')
  approx(colonyLayout(ids, 336, 99).R, fit.fitRadius * 3, 1e-6, 'manual zoom clamps at three times the Fit radius')
  const tiny = colonyLayout(Array.from({ length: 18 }, (_, i) => `thread-${i}`).concat('other'), 250, 99)
  approx(tiny.R, 108, 1e-6, 'a small Fit radius can still zoom up to the full cell size')
})

test('every enabled zoom button changes the radius by a visible amount, all the way up and back down', async () => {
  for (const stage of [336, 560, 1176]) {
    const { pane } = await openGraph(measuredShapeSwarm(), cleanups, { width: stage, innerHeight: 768 })
    let clicks = 0
    while (!button(pane, 'Zoom in').disabled && clicks < 20) {
      const before = radiusOf(pane)
      await click(button(pane, 'Zoom in'))
      clicks += 1
      assert.equal(radiusOf(pane) - before >= 4, true, `stage ${stage}: Zoom in click ${clicks} gains ${radiusOf(pane) - before} px`)
    }
    assert.equal(clicks >= 3, true, `stage ${stage}: at least three Zoom in clicks before the ceiling (${clicks})`)
    while (!button(pane, 'Zoom out').disabled && clicks < 40) {
      const before = radiusOf(pane)
      await click(button(pane, 'Zoom out'))
      clicks += 1
      assert.equal(before - radiusOf(pane) >= 4, true, `stage ${stage}: Zoom out click loses ${before - radiusOf(pane)} px`)
    }
    approx(radiusOf(pane), fitRadiusAt(stage), 0.02, `stage ${stage}: Zoom out ends at Fit`)
    assert.deepEqual(buttonStates(pane), ['off', 'on', 'off'], `stage ${stage}: back at Fit`)
    await cleanup()
  }
})
