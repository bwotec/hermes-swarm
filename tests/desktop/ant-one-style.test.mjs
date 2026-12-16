// Every Swarm draws one ant style (A, Remaster) across all Swarm ids, places, poses,
// and schemes, with only the per-Member hue varying across worker names and style A's grids
// unchanged cell-for-cell from base 82fb3ee.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH, React, button, cleanup, click, member, memberRow, mount, openPane, setup,
} from './harness.mjs'

afterEach(cleanup)

const { ANT_GRIDS, ANT_SIZES, Ant, antFallbackGrid, antIdentity, antPalette } = await import(pathToFileURL(PLUGIN_PATH).href)

// Distinct Swarm ids spanning all seven former styles on base 82fb3ee (A..G) plus null/undefined.
const SWARM_IDS = ['sw4', 'sw1', 'sw5', 'sw2', 'sw6', 'sw3', 'sw7', null, undefined]
const ALL_SIZES = Object.keys(ANT_SIZES)
const ALL_POSES = ['working', 'still', 'resting', 'retired']
const ROLES = ['rev-1', 'coordinator']
const THREE_WORKERS = ['rev-1', 'api-1', 'impl-8']
const RAMP_CELLS = ['o', 'd', 'm', 'l', 'h']
const FIXED_STYLE_A_CELLS = ['e', 'w', 'p', 'b']

// SHA-256 hashes of style A's decoded grids (rows joined with '\n') from base 82fb3ee.
const BASE_STYLE_A_HASHES = {
  full: {
    'worker.walk1': { dims: '36x44', sha256: '382ad788ad45eef2d823a5c6e647b8b90129cd261739ca0169d8935fb2e38f05' },
    'worker.walk2': { dims: '36x44', sha256: '3fb1f6f99974fad07937ecbe77252c635c6394225617e3bdf33584e10a6a746f' },
    'worker.idle': { dims: '36x44', sha256: 'ccfc4b89e2a4b6ba3382198c4fa63d56e5f831ea90d9bcd13a67a960c1baee17' },
    'worker.rest': { dims: '36x44', sha256: '4bb651070ad34c53632dc5c41aaa8c21a13fd432af33f05fe47b91a862e4bffe' },
    'mini.worker': { dims: '20x24', sha256: 'a1d594bddbc57fd96547c773579903850f6dc8014bc6f92d8c2e9eeff04c6349' },
    'queen.walk1': { dims: '36x44', sha256: '407505d387fe1888d050c7d48bfb0b64a064e7b2f82397b8e967e0a0765ab53e' },
    'queen.walk2': { dims: '36x44', sha256: '6b832b1db7cb83a23206933f107d3f94a0f883066cbd210c5dbb5caab9a14755' },
    'queen.idle': { dims: '36x44', sha256: 'd9065e9901dafeec26c7dd8bc2b762937dbb9af7dae5ef7a84785acea4764d79' },
    'queen.rest': { dims: '36x44', sha256: '623dc6f8b8d956f7b5dc8d8ca46c8900a747034884a9ce0affd73f912aaf5ea6' },
    'mini.queen': { dims: '20x24', sha256: '2a40d2e9c1f9e70b4ca2a57088cae3041990c894bfd89c3929db3c3f38235964' },
  },
  fallback: {
    'worker.walk1': { dims: '18x22', sha256: 'd57428ee70fb08a3bb27d8fc79955ee5137c9486e8591d12c47697ea15410a19' },
    'worker.walk2': { dims: '18x22', sha256: 'fb192f76baa657116c398b9ffc738f797d538517506cfd1a226e37b2873da23e' },
    'worker.idle': { dims: '18x22', sha256: '55a17b23bc08cdc30a3782c3af1ec94f9e818e679751c505da7c74ed94b88df5' },
    'worker.rest': { dims: '18x22', sha256: '87b6e2b6f6066de105356513291cd8ba8eda3f1c5872e3881fd7546e05135189' },
    'mini.worker': { dims: '10x12', sha256: 'e2d8246a0084df3d877de7fb7a9d8a6237a5ffa1c4b362ef4c5c0d9c7cfe5538' },
    'queen.walk1': { dims: '18x22', sha256: '02b9b370d01444b28e61e7952d7f34e55623b9e32eb9153f0602f2dc02feae45' },
    'queen.walk2': { dims: '18x22', sha256: 'd899a837b058c511220da335d91f34509a63c4e8ff72cccb737873581e5be265' },
    'queen.idle': { dims: '18x22', sha256: 'f07eb34902d56b67bc4ffb8adfa9fffc36d844a76e7b084c2b8a4c92baf7b2aa' },
    'queen.rest': { dims: '18x22', sha256: 'f5e545bc50741163727c252d9ea3b6ecd4b696bfc3e5d7dd0e71bab631b9403e' },
    'mini.queen': { dims: '10x12', sha256: 'c1992038267975f8aae2625023a89df8275e106e6d61ebd071ab638af16b1cf9' },
  },
}

const sha256Grid = (grid) => createHash('sha256').update(grid.join('\n')).digest('hex')
const dimsOf = (grid) => `${grid.length}x${[...new Set(grid.map((row) => row.length))].join('/')}`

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

function splitLightDark(cssValue) {
  const trimmed = String(cssValue ?? '').trim()
  const match = /^light-dark\((.*)\)$/.exec(trimmed)
  if (!match) return { light: trimmed, dark: trimmed }
  const inner = match[1]
  let depth = 0
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '(') depth += 1
    else if (inner[i] === ')') depth -= 1
    else if (inner[i] === ',' && depth === 0) {
      return { light: inner.slice(0, i).trim(), dark: inner.slice(i + 1).trim() }
    }
  }
  return { light: trimmed, dark: trimmed }
}

function snapshotAnt(tile, label) {
  assert.equal(tile !== null, true, `${label}: tile exists`)
  const svg = tile.querySelector('svg')
  assert.equal(svg !== null, true, `${label}: svg exists`)
  const pathNodes = [...svg.querySelectorAll('path')]
  assert.equal(pathNodes.length > 0, true, `${label}: renders at least one path`)
  const paths = pathNodes.map((p) => [p.getAttribute('data-cells'), p.getAttribute('d'), p.style.fill])
  const shape = pathNodes.map((p) => [p.getAttribute('data-cells'), p.getAttribute('d')])
  const fillsByCell = Object.fromEntries(paths.map(([cell, , fill]) => [cell, fill]))
  return {
    ant: tile.getAttribute('data-ant'),
    pose: tile.getAttribute('data-ant-pose'),
    frame: tile.getAttribute('data-ant-frame'),
    tileBg: tile.style.background,
    viewBox: svg.getAttribute('viewBox'),
    width: svg.getAttribute('width'),
    height: svg.getAttribute('height'),
    opacity: svg.style.opacity,
    filter: svg.style.filter,
    paths,
    shape,
    fillsByCell,
  }
}

test('distinct Swarm ids (former A-G, null, undefined) draw the exact same ant shape and fills across worker and queen, all poses, every ANT_SIZES place, light and dark, DPR 1 and 2', async () => {
  for (const dpr of [1, 2]) {
    await withDpr(dpr, async () => {
      for (const size of ALL_SIZES) {
        const cases = []
        for (const name of ROLES) {
          for (const pose of ALL_POSES) {
            for (const swarmId of SWARM_IDS) {
              cases.push({ name, pose, swarmId })
            }
          }
        }
        const box = await mount(
          React.createElement(
            'div',
            null,
            ...cases.map(({ name, pose, swarmId }, idx) =>
              React.createElement(Ant, { key: String(idx), name, pose, size, swarm: swarmId }),
            ),
          ),
        )
        const tiles = [...box.querySelectorAll('[data-ant]')]
        assert.equal(tiles.length, cases.length, `DPR ${dpr} ${size}: rendered all ${cases.length} ants`)

        const refs = new Map()
        for (let i = 0; i < cases.length; i += 1) {
          const { name, pose, swarmId } = cases[i]
          const label = `DPR ${dpr} ${size} ${name} ${pose} swarm=${String(swarmId)}`
          const snap = snapshotAnt(tiles[i], label)
          const groupKey = `${name}:${pose}`
          if (!refs.has(groupKey)) {
            refs.set(groupKey, snap)
            continue
          }
          const ref = refs.get(groupKey)
          assert.deepEqual(snap.shape, ref.shape, `${label}: SVG path d strings per cell match style A reference`)
          assert.deepEqual(snap.paths, ref.paths, `${label}: SVG path fills (light and dark) match style A reference`)
          assert.equal(snap.tileBg, ref.tileBg, `${label}: tile background matches reference`)
          assert.deepEqual([snap.viewBox, snap.width, snap.height], [ref.viewBox, ref.width, ref.height], `${label}: SVG dimensions match reference`)
          assert.deepEqual([snap.ant, snap.pose, snap.frame, snap.opacity, snap.filter], [ref.ant, ref.pose, ref.frame, ref.opacity, ref.filter], `${label}: attributes and retired styling match reference`)
        }
        await cleanup()
      }
    })
  }
})

test('two distinct Swarms draw identical walking (walk1 and walk2), resting, and retired shapes in the Members view', async () => {
  const roster = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'working' }),
    member('impl-2', { status: 'queued', run_state: 'planned' }),
    member('old-1', { status: 'done', run_state: 'killed' }),
  ]

  async function captureSwarm(swarmId) {
    const env = await setup({ swarms: [{ id: swarmId, title: `Swarm ${swarmId}`, members: roster }] })
    try {
      const pane = await openPane(env)
      await click(button(pane, new RegExp(`Swarm ${swarmId}`)))
      await env.tick()
      await click(button(pane, 'Members'))
      const toggle = pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
      assert.equal(toggle !== null, true, `${swarmId}: retired toggle exists`)
      await click(toggle)

      const readAll = () =>
        Object.fromEntries(
          roster.map(({ name }) => [name, snapshotAnt(memberRow(pane, name)?.querySelector('[data-ant]') ?? null, `${swarmId} ${name}`)]),
        )

      const first = readAll()
      const firstFrame = first['impl-1'].frame
      assert.match(firstFrame, /^walk[12]$/, `${swarmId}: initial walk frame`)
      await env.tick()
      const second = readAll()
      const secondFrame = second['impl-1'].frame
      assert.equal(secondFrame, firstFrame === 'walk1' ? 'walk2' : 'walk1', `${swarmId}: stepped to other walk frame`)

      return {
        walk1: firstFrame === 'walk1' ? first : second,
        walk2: firstFrame === 'walk2' ? first : second,
      }
    } finally {
      await cleanup()
      env.unload()
    }
  }

  // On base 82fb3ee, sw4 mapped to style A and sw1 mapped to style B.
  const snapA = await captureSwarm('sw4')
  const snapB = await captureSwarm('sw1')

  for (const step of ['walk1', 'walk2']) {
    for (const { name } of roster) {
      assert.deepEqual(snapB[step][name].shape, snapA[step][name].shape, `${step} ${name}: identical SVG shape across sw4 and sw1`)
      assert.deepEqual(snapB[step][name].paths, snapA[step][name].paths, `${step} ${name}: identical SVG fills across sw4 and sw1`)
      assert.equal(snapB[step][name].tileBg, snapA[step][name].tileBg, `${step} ${name}: identical tile background across sw4 and sw1`)
    }
  }
})

test('different worker names across distinct Swarm ids share the same ant shape while only the per-Member hue differs in light and dark', async () => {
  const pairs = [
    { name: THREE_WORKERS[0], swarmId: 'sw4' },
    { name: THREE_WORKERS[1], swarmId: 'sw1' },
    { name: THREE_WORKERS[2], swarmId: 'sw7' },
  ]

  for (const { dpr, size, bare } of [
    { dpr: 1, size: 'members', bare: false },
    { dpr: 1, size: 'board', bare: false },
    { dpr: 1, size: 'chip', bare: false },
    { dpr: 2, size: 'chip', bare: false },
    { dpr: 1, size: 'colony', bare: true },
  ]) {
    await withDpr(dpr, async () => {
      const box = await mount(
        React.createElement(
          'div',
          null,
          ...pairs.map(({ name, swarmId }) =>
            React.createElement(Ant, { key: `${name}-${swarmId}`, name, pose: 'still', size, swarm: swarmId }),
          ),
        ),
      )
      const tiles = [...box.querySelectorAll('[data-ant]')]
      assert.equal(tiles.length, pairs.length, `DPR ${dpr} ${size}: rendered ${pairs.length} workers`)
      const snaps = tiles.map((tile, i) => snapshotAnt(tile, `DPR ${dpr} ${size} ${pairs[i].name}`))

      // Exact same SVG path geometry for all three workers across different Swarm ids.
      for (let i = 1; i < snaps.length; i += 1) {
        assert.deepEqual(snaps[i].shape, snaps[0].shape, `DPR ${dpr} ${size} ${pairs[i].name}: same ant shape as ${pairs[0].name}`)
      }

      // Per-Member hue ramp cells differ in BOTH light and dark schemes.
      for (const cell of RAMP_CELLS) {
        if (!snaps[0].fillsByCell[cell]) continue
        const lights = snaps.map((s) => splitLightDark(s.fillsByCell[cell]).light)
        const darks = snaps.map((s) => splitLightDark(s.fillsByCell[cell]).dark)
        assert.equal(new Set(lights).size, 3, `DPR ${dpr} ${size} cell ${cell}: 3 distinct light fills`)
        assert.equal(new Set(darks).size, 3, `DPR ${dpr} ${size} cell ${cell}: 3 distinct dark fills`)
      }

      // Non-bare tile background also varies by Member hue in both light and dark schemes.
      if (!bare) {
        const lightTiles = snaps.map((s) => splitLightDark(s.tileBg).light)
        const darkTiles = snaps.map((s) => splitLightDark(s.tileBg).dark)
        assert.equal(new Set(lightTiles).size, 3, `DPR ${dpr} ${size}: 3 distinct light tile tints`)
        assert.equal(new Set(darkTiles).size, 3, `DPR ${dpr} ${size}: 3 distinct dark tile tints`)
      }

      // Shared and style-A fixed inks stay identical across all three workers.
      for (const cell of FIXED_STYLE_A_CELLS) {
        if (!snaps[0].fillsByCell[cell]) continue
        const fills = snaps.map((s) => s.fillsByCell[cell])
        assert.equal(new Set(fills).size, 1, `DPR ${dpr} ${size} fixed ink ${cell}: identical across workers`)
      }

      await cleanup()
    })
  }

  // Confirm antPalette produces distinct Member ramps for both schemes while keeping fixed style-A inks identical.
  for (const scheme of ['light', 'dark']) {
    const palettes = THREE_WORKERS.map((name) => antPalette(antIdentity(name), scheme))
    for (const key of [...RAMP_CELLS, 'tile']) {
      assert.equal(new Set(palettes.map((p) => p[key])).size, 3, `${scheme} palette.${key}: 3 distinct worker hues`)
    }
    for (const key of FIXED_STYLE_A_CELLS) {
      assert.equal(new Set(palettes.map((p) => p[key])).size, 1, `${scheme} palette.${key}: identical fixed ink`)
    }
  }
})

test('style A full (44x36), mini (24x20), and derived fallback (22x18, 12x10) grids are unchanged cell-for-cell from base 82fb3ee', () => {
  assert.equal(typeof ANT_GRIDS === 'object' && ANT_GRIDS !== null, true, 'ANT_GRIDS is exported')
  assert.equal(typeof antFallbackGrid, 'function', 'antFallbackGrid is exported')

  const entries = [
    ['worker.walk1', ANT_GRIDS.worker.walk1],
    ['worker.walk2', ANT_GRIDS.worker.walk2],
    ['worker.idle', ANT_GRIDS.worker.idle],
    ['worker.rest', ANT_GRIDS.worker.rest],
    ['mini.worker', ANT_GRIDS.mini.worker],
    ['queen.walk1', ANT_GRIDS.queen.walk1],
    ['queen.walk2', ANT_GRIDS.queen.walk2],
    ['queen.idle', ANT_GRIDS.queen.idle],
    ['queen.rest', ANT_GRIDS.queen.rest],
    ['mini.queen', ANT_GRIDS.mini.queen],
  ]

  for (const [label, grid] of entries) {
    assert.deepEqual(
      { dims: dimsOf(grid), sha256: sha256Grid(grid) },
      BASE_STYLE_A_HASHES.full[label],
      `full ${label} matches base 82fb3ee`,
    )
    const fallback = antFallbackGrid(grid)
    assert.deepEqual(
      { dims: dimsOf(fallback), sha256: sha256Grid(fallback) },
      BASE_STYLE_A_HASHES.fallback[label],
      `fallback ${label} matches base 82fb3ee`,
    )
  }
})
