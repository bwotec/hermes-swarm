// The ant that stands for every Member: fixed sprite grids, a hue from the Member name, the queen for
// the Lead, the poses, and a palette whose silhouette stays readable on its tile in both schemes.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const { ANT_GRIDS, ANT_HUES, antFallbackGrid, antHueIndex, antIdentity, antPalette } = await import(new URL(`file://${PLUGIN_PATH}`).href)

// Expected indices computed independently (32-bit FNV-1a in Python, modulo 12): one name per hue.
const HUE_FIXTURE = {
  'rev-1': 0,
  'api-1': 1,
  'impl-8': 2,
  'a11y-1': 3,
  'qa-2': 4,
  'impl-1': 5,
  'test-2': 6,
  'impl-3': 7,
  'impl-2': 8,
  'db-1': 9,
  'impl-4': 10,
  'scout-1': 11,
}

const FULL_FRAMES = ['walk1', 'walk2', 'idle', 'rest']

const FULL_SLEEP_MARK = [
  'zzzzzzzz',
  'zzzzzzzz',
  '....zz..',
  '....zz..',
  '..zz....',
  '..zz....',
  'zzzzzzzz',
  'zzzzzzzz',
]
const FALLBACK_SLEEP_MARK = ['zzzz', '..z.', '.z..', 'zzzz']

test('every full grid is 44 by 36 cells and every mini grid 24 by 20', () => {
  const fullSizes = []
  for (const who of ['worker', 'queen']) {
    for (const frame of FULL_FRAMES) {
      const grid = ANT_GRIDS[who][frame]
      fullSizes.push(`${who}.${frame} ${grid.length} rows of ${[...new Set(grid.map((row) => row.length))].join('/')}`)
    }
    const mini = ANT_GRIDS.mini[who]
    fullSizes.push(`mini.${who} ${mini.length} rows of ${[...new Set(mini.map((row) => row.length))].join('/')}`)
  }
  assert.deepEqual(fullSizes, [
    'worker.walk1 36 rows of 44',
    'worker.walk2 36 rows of 44',
    'worker.idle 36 rows of 44',
    'worker.rest 36 rows of 44',
    'mini.worker 20 rows of 24',
    'queen.walk1 36 rows of 44',
    'queen.walk2 36 rows of 44',
    'queen.idle 36 rows of 44',
    'queen.rest 36 rows of 44',
    'mini.queen 20 rows of 24',
  ])
})

test('antFallbackGrid derives deterministic 22 by 18 full and 12 by 10 mini grids from the same art', () => {
  assert.equal(typeof antFallbackGrid, 'function', 'antFallbackGrid is exported')
  const fallbackSizes = []
  for (const who of ['worker', 'queen']) {
    for (const frame of FULL_FRAMES) {
      const grid = ANT_GRIDS[who][frame]
      const fallback = antFallbackGrid(grid)
      assert.deepEqual(antFallbackGrid(grid), fallback, `${who}.${frame} fallback is deterministic`)
      fallbackSizes.push(`${who}.${frame} ${fallback.length} rows of ${[...new Set(fallback.map((row) => row.length))].join('/')}`)
    }
    const mini = ANT_GRIDS.mini[who]
    const miniFallback = antFallbackGrid(mini)
    assert.deepEqual(antFallbackGrid(mini), miniFallback, `mini.${who} fallback is deterministic`)
    fallbackSizes.push(`mini.${who} ${miniFallback.length} rows of ${[...new Set(miniFallback.map((row) => row.length))].join('/')}`)
  }
  assert.deepEqual(fallbackSizes, [
    'worker.walk1 18 rows of 22',
    'worker.walk2 18 rows of 22',
    'worker.idle 18 rows of 22',
    'worker.rest 18 rows of 22',
    'mini.worker 10 rows of 12',
    'queen.walk1 18 rows of 22',
    'queen.walk2 18 rows of 22',
    'queen.idle 18 rows of 22',
    'queen.rest 18 rows of 22',
    'mini.queen 10 rows of 12',
  ])
})

test('a worker gets one of 12 fixed hues from its name, always the same one', () => {
  assert.deepEqual(ANT_HUES, [32, 52, 78, 118, 150, 172, 196, 218, 240, 266, 292, 318])
  for (const [name, index] of Object.entries(HUE_FIXTURE)) {
    assert.equal(antHueIndex(name), index, name)
    assert.deepEqual(antIdentity(name), { queen: false, hueIndex: index, hue: ANT_HUES[index] }, name)
  }
  assert.equal(antHueIndex('old-1'), antHueIndex('impl-2'), 'two workers may share a hue')
})

test('the Lead is the queen whatever its hash', () => {
  assert.equal(antHueIndex('coordinator'), 5, 'the Lead slot hashes to a worker hue')
  assert.deepEqual(antIdentity('coordinator'), { queen: true, hueIndex: null, hue: 8 })
})

// -- contrast (WCAG 2.x), computed from the palette data ------------------------------------------

/** `hsl(H S% L%)` or `#rrggbb` as [r, g, b] in 0..255. */
function rgbOf(colour) {
  const hex = /^#([0-9a-f]{6})$/i.exec(colour)
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16))
  const m = /^hsl\((\d+(?:\.\d+)?) (\d+(?:\.\d+)?)% (\d+(?:\.\d+)?)%\)$/.exec(colour)
  assert.ok(m, `an opaque colour: ${colour}`)
  const [hue, s, l] = [Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100]
  const k = (n) => (n + hue / 30) % 12
  const a = s * Math.min(l, 1 - l)
  return [0, 8, 4].map((n) => 255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))))
}
const luminance = (colour) => {
  const [r, g, b] = rgbOf(colour).map((c) => {
    const v = c / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

// The surfaces an ant tile sits on, measured on the live pane (composited, both shells): the pane and the
// Members row card of the redesigned shell, and Classic's card.
const SURFACES = {
  light: { pane: '#f2f2f2', card: '#e6e6e6', classicCard: '#ebeff6' },
  dark: { pane: '#0d0d1b', card: '#0a0a18', classicCard: '#181d27' },
}
const IDENTITIES = [...ANT_HUES.map((hue, hueIndex) => ({ queen: false, hueIndex, hue })), antIdentity('coordinator')]
const nameOf = (identity) => (identity.queen ? 'queen' : `hue ${identity.hue}`)

test('every hue and the queen keep a silhouette of at least 3:1 on their tile and on the pane, in both schemes', () => {
  const low = []
  for (const scheme of ['light', 'dark']) {
    for (const identity of IDENTITIES) {
      const palette = antPalette(identity, scheme)
      const ratios = [['tile', palette.tile], ...Object.entries(SURFACES[scheme])].map(([where, surface]) => [where, contrast(palette.o, surface)])
      for (const [where, ratio] of ratios) if (ratio < 3) low.push(`${scheme} ${nameOf(identity)} on ${where}: ${ratio.toFixed(2)}`)
    }
  }
  assert.deepEqual(low, [])
})

test("each tile is a tint of the ant's own hue, and the ramp runs dark to light in both schemes", () => {
  for (const scheme of ['light', 'dark']) {
    for (const identity of IDENTITIES.filter((who) => !who.queen)) {
      const palette = antPalette(identity, scheme)
      const [, hue, saturation] = /^hsl\((\d+) (\d+)%/.exec(palette.tile).map(Number)
      assert.ok(hue === identity.hue && saturation >= 30, `${scheme} ${nameOf(identity)} tile ${palette.tile}`)
      const ramp = ['o', 'd', 'm', 'l', 'h'].map((key) => luminance(palette[key]))
      assert.deepEqual([...ramp].sort((x, y) => x - y), ramp, `${scheme} ${nameOf(identity)} ramp`)
    }
  }
})

test('the queen wears gold: her tile is tinted gold, not with her own red', () => {
  for (const scheme of ['light', 'dark']) {
    const hue = Number(/^hsl\((\d+)/.exec(antPalette(antIdentity('coordinator'), scheme).tile)[1])
    assert.ok(hue >= 40 && hue <= 50, `${scheme}: ${hue}`)
  }
})

/** The `z` cells of a grid, cropped to their bounding box, one string per row. */
function markOf(grid) {
  const cells = grid.flatMap((row, y) => [...row].flatMap((ch, x) => (ch === 'z' ? [[x, y]] : [])))
  if (!cells.length) return []
  const xs = cells.map(([x]) => x)
  const ys = cells.map(([, y]) => y)
  const [left, top] = [Math.min(...xs), Math.min(...ys)]
  const rows = Array.from({ length: Math.max(...ys) - top + 1 }, () => Array(Math.max(...xs) - left + 1).fill('.'))
  for (const [x, y] of cells) rows[y - top][x - left] = 'z'
  return rows.map((row) => row.join(''))
}

test('the resting mark is a "z": 8x8 on 44x36 full grids and 4x4 on derived 22x18 fallbacks, absent elsewhere', () => {
  for (const who of ['worker', 'queen']) {
    assert.deepEqual(markOf(ANT_GRIDS[who].rest), FULL_SLEEP_MARK, `${who} full rest`)
    for (const frame of ['walk1', 'walk2', 'idle']) {
      assert.equal(ANT_GRIDS[who][frame].join('').includes('z'), false, `${who}.${frame} full`)
    }
    assert.equal(ANT_GRIDS.mini[who].join('').includes('z'), false, `mini.${who} full`)
  }
  assert.equal(typeof antFallbackGrid, 'function', 'antFallbackGrid is exported')
  for (const who of ['worker', 'queen']) {
    assert.deepEqual(markOf(antFallbackGrid(ANT_GRIDS[who].rest)), FALLBACK_SLEEP_MARK, `${who} fallback rest`)
    for (const frame of ['walk1', 'walk2', 'idle']) {
      assert.equal(antFallbackGrid(ANT_GRIDS[who][frame]).join('').includes('z'), false, `${who}.${frame} fallback`)
    }
    assert.equal(antFallbackGrid(ANT_GRIDS.mini[who]).join('').includes('z'), false, `mini.${who} fallback`)
  }
})
