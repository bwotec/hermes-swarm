// Integer device-pixel cell selection (full 44x36/24x20 vs derived 22x18/12x10 fallback),
// pose/resting/retired/ticker/reduced-motion parity across both sizes, and zero layout reads on ant SVGs.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, React, absent, button, cleanup, click, member, memberRow, mount, openMembers, openPane, setup } from './harness.mjs'
import { byThread } from './colony-port.mjs'

afterEach(cleanup)

const { ANT_SIZES, Ant } = await import(pathToFileURL(PLUGIN_PATH).href)

const EXPECTED_SIZES = {
  board: { scale: 0.5, width: 32, height: 28, cssW: 22, cssH: 18, mini: false },
  members: { scale: 1, width: 50, height: 44, cssW: 44, cssH: 36, mini: false },
  hub: { scale: 1.5, width: 76, height: 64, cssW: 66, cssH: 54, mini: false },
  chip: { scale: 0.5, width: 14, height: 14, cssW: 12, cssH: 10, mini: true },
  colony: { scale: 0.5, width: 22, height: 18, cssW: 22, cssH: 18, mini: false, bare: true },
  colonyLarge: { scale: 1, width: 44, height: 36, cssW: 44, cssH: 36, mini: false, bare: true },
}

const isWhole = (value, eps = 1e-6) => Number.isFinite(value) && Math.abs(value - Math.round(value)) < eps

async function withDpr(dpr, fn) {
  const saved = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: dpr })
  try {
    return await fn()
  } finally {
    if (saved) Object.defineProperty(window, 'devicePixelRatio', saved)
    else delete window.devicePixelRatio
  }
}

async function withReducedMotion(enabled, fn) {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({ matches: enabled && query === '(prefers-reduced-motion: reduce)', media: query })
  try {
    return await fn()
  } finally {
    window.matchMedia = saved
  }
}

async function withAntSvgRectSpy(onRead, fn) {
  const proto = window.SVGElement.prototype
  const saved = Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect')
  const orig = proto.getBoundingClientRect
  Object.defineProperty(proto, 'getBoundingClientRect', {
    configurable: true,
    writable: true,
    value: function getBoundingClientRect() {
      if (Boolean(this?.closest?.('[data-ant]'))) onRead(this)
      return typeof orig === 'function' ? orig.call(this) : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
    },
  })
  try {
    return await fn()
  } finally {
    if (saved) Object.defineProperty(proto, 'getBoundingClientRect', saved)
    else delete proto.getBoundingClientRect
  }
}

function parseViewBox(raw) {
  const parts = String(raw ?? '')
    .trim()
    .split(/\s+/)
    .map(Number)
  assert.equal(parts.length, 4, `viewBox has 4 numbers: "${raw}"`)
  assert.equal(parts[0], 0, `viewBox min-x is 0: "${raw}"`)
  assert.equal(parts[1], 0, `viewBox min-y is 0: "${raw}"`)
  return { vbW: parts[2], vbH: parts[3] }
}

const walkers = (env) => env.liveIntervals().filter((timer) => timer.ms === 250).length

async function openMidColony() {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'working' }),
    member('impl-2', { status: 'queued', run_state: 'planned' }),
    member('impl-3', { status: 'working' }),
    member('impl-4', { status: 'idle', run_state: 'stopped' }),
  ]
  const plan = {
    threads: [
      { title: 'Core', tasks: [{ title: 'Build', owner: 'impl-1' }] },
      { title: 'API', tasks: [{ title: 'Queue', owner: 'impl-2' }] },
      { title: 'UI', tasks: [{ title: 'Paint', owner: 'impl-3' }] },
      { title: 'Docs', tasks: [{ title: 'Notes', owner: 'impl-4' }] },
    ],
  }
  // Four job cells (one per thread title as route) keep the ants at their smallest size.
  const env = await setup({ swarms: [{ id: 'sw4', title: 'Ship', ...byThread({ members, plan }) }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Graph'))
  return { env, pane }
}

test('all 6 ANT_SIZES places keep CSS dimensions and cover an integer number of device pixels per cell at DPR 1 and 2', async () => {
  assert.deepEqual(Object.keys(ANT_SIZES), Object.keys(EXPECTED_SIZES))
  for (const [size, spec] of Object.entries(EXPECTED_SIZES)) {
    assert.equal(ANT_SIZES[size].scale, spec.scale, `${size}: scale`)
    assert.equal(ANT_SIZES[size].width, spec.width, `${size}: tile width`)
    assert.equal(ANT_SIZES[size].height, spec.height, `${size}: tile height`)
    assert.equal(Boolean(ANT_SIZES[size].mini), Boolean(spec.mini), `${size}: mini flag`)
    assert.equal(Boolean(ANT_SIZES[size].bare), Boolean(spec.bare), `${size}: bare flag`)
  }

  for (const dpr of [1, 2]) {
    await withDpr(dpr, async () => {
      for (const [size, spec] of Object.entries(EXPECTED_SIZES)) {
        const useFull = isWhole(spec.scale * dpr)
        const wantVbW = spec.mini ? (useFull ? 24 : 12) : useFull ? 44 : 22
        const wantVbH = spec.mini ? (useFull ? 20 : 10) : useFull ? 36 : 18

        for (const name of ['impl-1', 'coordinator']) {
          const box = await mount(React.createElement(Ant, { name, pose: 'still', size, swarm: 'sw4' }))
          const svg = box.querySelector('svg')
          assert.equal(svg !== null, true, `DPR ${dpr} ${size} ${name}: svg exists`)
          const { vbW, vbH } = parseViewBox(svg.getAttribute('viewBox'))
          const width = Number(svg.getAttribute('width'))
          const height = Number(svg.getAttribute('height'))

          assert.deepEqual([vbW, vbH], [wantVbW, wantVbH], `DPR ${dpr} ${size} ${name}: viewBox grid`)
          assert.deepEqual([width, height], [spec.cssW, spec.cssH], `DPR ${dpr} ${size} ${name}: CSS width/height unchanged`)

          const devPxX = (width / vbW) * dpr
          const devPxY = (height / vbH) * dpr
          assert.equal(isWhole(devPxX) && devPxX >= 1, true, `DPR ${dpr} ${size} ${name}: X device px/cell=${devPxX}`)
          assert.equal(isWhole(devPxY) && devPxY >= 1, true, `DPR ${dpr} ${size} ${name}: Y device px/cell=${devPxY}`)
          await cleanup()
        }
      }
    })
  }
})

test('poses, resting z mark in secondary ink, and dimmed grayscale retired hold on both fallback (22x18) and full (44x36) ants', async () => {
  const cases = [
    { label: 'board@DPR1 (fallback)', dpr: 1, size: 'board', viewBox: '0 0 22 18', width: '22', height: '18' },
    { label: 'board@DPR2 (full)', dpr: 2, size: 'board', viewBox: '0 0 44 36', width: '22', height: '18' },
    { label: 'members@DPR1 (full)', dpr: 1, size: 'members', viewBox: '0 0 44 36', width: '44', height: '36' },
  ]
  for (const item of cases) {
    await withDpr(item.dpr, async () => {
      for (const name of ['impl-1', 'coordinator']) {
        for (const pose of ['working', 'still', 'resting', 'retired']) {
          const box = await mount(React.createElement(Ant, { name, pose, size: item.size, swarm: 'sw4' }))
          const tile = box.querySelector('[data-ant]')
          const svg = box.querySelector('svg')
          assert.equal(tile !== null, true, `${item.label} ${name} ${pose}: tile exists`)
          assert.equal(svg !== null, true, `${item.label} ${name} ${pose}: svg exists`)
          assert.equal(tile.getAttribute('data-ant-pose'), pose, `${item.label} ${name} ${pose}: pose attr`)
          assert.deepEqual(
            [svg.getAttribute('viewBox'), svg.getAttribute('width'), svg.getAttribute('height')],
            [item.viewBox, item.width, item.height],
            `${item.label} ${name} ${pose}: svg dimensions`,
          )

          const wantFrame = pose === 'working' ? 'walk1' : pose === 'resting' ? 'rest' : 'idle'
          assert.equal(tile.getAttribute('data-ant-frame'), wantFrame, `${item.label} ${name} ${pose}: frame`)

          if (pose === 'resting') {
            const zPath = svg.querySelector('path[data-cells="z"]')
            assert.equal(zPath !== null, true, `${item.label} ${name}: resting z path exists`)
            assert.equal(zPath.style.fill, 'var(--ui-text-secondary)', `${item.label} ${name}: z uses secondary theme ink`)
          } else {
            assert.equal(absent(svg, 'path[data-cells="z"]'), true, `${item.label} ${name} ${pose}: no z path`)
          }

          if (pose === 'retired') {
            assert.equal(svg.style.opacity, '0.5', `${item.label} ${name}: retired opacity`)
            assert.match(svg.style.filter, /^grayscale\(/, `${item.label} ${name}: retired grayscale`)
          } else {
            assert.equal(svg.style.opacity, '', `${item.label} ${name} ${pose}: live ant not dimmed`)
          }
          await cleanup()
        }
      }
    })
  }
})

test('shared 250ms ticker and reduced motion work on full (44x36) live ants in Members', async () => {
  await withDpr(1, async () => {
    const roster = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working' }),
      member('impl-2', { status: 'queued', run_state: 'planned' }),
    ]
    const { env, pane } = await openMembers({ swarm: { members: roster } })
    try {
      const antEl = memberRow(pane, 'impl-1')?.querySelector('[data-ant]') ?? null
      const svg = antEl?.querySelector('svg') ?? null
      assert.equal(svg !== null, true, 'Members DPR1: svg exists')
      assert.equal(svg.getAttribute('viewBox'), '0 0 44 36', 'Members DPR1: full 44x36')
      assert.equal(walkers(env), 1, 'Members DPR1: one shared 250ms ticker')
      const first = antEl.getAttribute('data-ant-frame')
      assert.match(first, /^walk[12]$/)
      const second = first === 'walk1' ? 'walk2' : 'walk1'
      await env.tick()
      assert.equal(memberRow(pane, 'impl-1')?.querySelector('[data-ant]')?.getAttribute('data-ant-frame'), second)
      await env.tick()
      assert.equal(memberRow(pane, 'impl-1')?.querySelector('[data-ant]')?.getAttribute('data-ant-frame'), first)
    } finally {
      await cleanup()
      env.unload()
    }

    await withReducedMotion(true, async () => {
      const { env: rmEnv, pane: rmPane } = await openMembers({ swarm: { members: roster } })
      try {
        assert.equal(walkers(rmEnv), 0, 'Members DPR1 reduced motion: 0 tickers')
        assert.equal(memberRow(rmPane, 'impl-1')?.querySelector('svg')?.getAttribute('viewBox'), '0 0 44 36')
        assert.equal(memberRow(rmPane, 'impl-1')?.querySelector('[data-ant]')?.getAttribute('data-ant-frame'), 'walk1')
        await rmEnv.tick()
        assert.equal(memberRow(rmPane, 'impl-1')?.querySelector('[data-ant]')?.getAttribute('data-ant-frame'), 'walk1')
      } finally {
        await cleanup()
        rmEnv.unload()
      }
    })
  })
})

test('shared 250ms ticker and reduced motion work on fallback (22x18 at DPR 1) and full (44x36 at DPR 2) live ants in Colony', async () => {
  // Colony ants of the smallest size (scale: 0.5): fallback 22x18 at DPR 1 and full 44x36 at DPR 2.
  for (const { dpr, viewBox } of [
    { dpr: 1, viewBox: '0 0 22 18' },
    { dpr: 2, viewBox: '0 0 44 36' },
  ]) {
    await withDpr(dpr, async () => {
      const { env, pane } = await openMidColony()
      try {
        const map = pane.querySelector('[data-colony-map]')
        assert.equal(Number(map?.getAttribute('data-colony-radius')) < 71, true, `Colony DPR${dpr}: a cell of the smallest ants`)
        const walkAnt = pane.querySelector('[data-colony-ant="impl-1"] [data-ant]')
        const restAnt = pane.querySelector('[data-colony-ant="impl-2"] [data-ant]')
        assert.equal(walkAnt !== null && restAnt !== null, true, `Colony DPR${dpr}: ants rendered`)
        assert.deepEqual(
          [walkAnt.querySelector('svg')?.getAttribute('viewBox'), walkAnt.querySelector('svg')?.getAttribute('width'), walkAnt.querySelector('svg')?.getAttribute('height')],
          [viewBox, '22', '18'],
          `Colony DPR${dpr}: walking ant dimensions`,
        )
        assert.equal(restAnt.querySelector('svg')?.getAttribute('viewBox'), viewBox, `Colony DPR${dpr}: resting ant viewBox`)
        const zPath = restAnt.querySelector('path[data-cells="z"]')
        assert.equal(zPath !== null, true, `Colony DPR${dpr}: resting z path exists`)
        assert.equal(zPath.style.fill, 'var(--ui-text-secondary)', `Colony DPR${dpr}: resting z ink`)

        assert.equal(walkers(env), 1, `Colony DPR${dpr}: one shared 250ms ticker`)
        const first = walkAnt.getAttribute('data-ant-frame')
        assert.match(first, /^walk[12]$/)
        const second = first === 'walk1' ? 'walk2' : 'walk1'
        await env.tick()
        assert.equal(pane.querySelector('[data-colony-ant="impl-1"] [data-ant]')?.getAttribute('data-ant-frame'), second)
        assert.equal(pane.querySelector('[data-colony-ant="impl-2"] [data-ant]')?.getAttribute('data-ant-frame'), 'rest')
        await env.tick()
        assert.equal(pane.querySelector('[data-colony-ant="impl-1"] [data-ant]')?.getAttribute('data-ant-frame'), first)
      } finally {
        await cleanup()
        env.unload()
      }

      await withReducedMotion(true, async () => {
        const { env: rmEnv, pane: rmPane } = await openMidColony()
        try {
          assert.equal(walkers(rmEnv), 0, `Colony DPR${dpr} reduced motion: 0 tickers`)
          assert.equal(rmPane.querySelector('[data-colony-ant="impl-1"] svg')?.getAttribute('viewBox'), viewBox)
          assert.equal(rmPane.querySelector('[data-colony-ant="impl-1"] [data-ant]')?.getAttribute('data-ant-frame'), 'walk1')
          await rmEnv.tick()
          assert.equal(rmPane.querySelector('[data-colony-ant="impl-1"] [data-ant]')?.getAttribute('data-ant-frame'), 'walk1')
        } finally {
          await cleanup()
          rmEnv.unload()
        }
      })
    })
  }
})

test('mounting and stepping 12 walking Members performs zero getBoundingClientRect layout reads on ant SVGs', async () => {
  const roster = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    ...Array.from({ length: 11 }, (_, i) => member(`impl-${i + 1}`, { status: 'working' })),
  ]
  const names = roster.map((m) => m.name)
  let phase = 'mount'
  let mountReads = 0
  const tickReads = []

  await withDpr(1, async () => {
    await withAntSvgRectSpy(
      () => {
        if (phase === 'mount') mountReads += 1
        else if (typeof phase === 'number') tickReads[phase] += 1
      },
      async () => {
        const { env, pane } = await openMembers({ swarm: { members: roster } })
        try {
          const readFrames = () =>
            names.map((name) => memberRow(pane, name)?.querySelector('[data-ant]')?.getAttribute('data-ant-frame') ?? null)
          const initial = readFrames()
          assert.equal(initial.length, 12, '12 walking Members mounted')
          const first = initial[0]
          assert.match(String(first), /^walk[12]$/, 'walking ants start on walk1/walk2')
          assert.deepEqual(initial, Array(12).fill(first), 'all 12 walking Members share the initial walk frame')
          assert.equal(walkers(env), 1, '12 walking Members share one 250ms ticker')

          let want = first
          for (let i = 0; i < 4; i += 1) {
            tickReads.push(0)
            phase = i
            await env.tick()
            want = want === 'walk1' ? 'walk2' : 'walk1'
            assert.deepEqual(readFrames(), Array(12).fill(want), `tick ${i + 1}: all 12 walking Members step to ${want}`)
          }
          phase = 'done'

          const tickTotal = tickReads.reduce((sum, count) => sum + count, 0)
          const total = mountReads + tickTotal
          assert.equal(
            total,
            0,
            `expected 0 ant-SVG getBoundingClientRect calls, got total=${total} (mount=${mountReads}, ticks=[${tickReads.join(', ')}] sum=${tickTotal})`,
          )
          assert.equal(mountReads, 0, `expected 0 ant-SVG getBoundingClientRect calls during mount, got ${mountReads}`)
          assert.deepEqual(
            tickReads,
            [0, 0, 0, 0],
            `expected [0, 0, 0, 0] per-tick ant-SVG getBoundingClientRect calls, got [${tickReads.join(', ')}]`,
          )
        } finally {
          phase = 'done'
          await cleanup()
          env.unload()
        }
      },
    )
  })
})
