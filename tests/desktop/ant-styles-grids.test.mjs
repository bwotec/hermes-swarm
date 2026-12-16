// Style A (Remaster) ant grids (dimensions, ANT_GRIDS alias, sleeping z mark,
// Member ramp coverage) and per-Member hue distinction on rendered path[data-cells="o"].
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, React, cleanup, mount } from './harness.mjs'

afterEach(cleanup)

const { ANT_GRIDS, ANT_STYLES, Ant, antFallbackGrid } = await import(pathToFileURL(PLUGIN_PATH).href)

const STYLES = ['A']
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
const SWARMS = ['sw4', 'sw1', 'sw5', 'sw2', 'sw6', 'sw3', 'sw7']
const THREE_MEMBERS = ['rev-1', 'api-1', 'impl-8']

function styleGrids(entry) {
  const out = []
  for (const who of ['worker', 'queen']) {
    for (const frame of FULL_FRAMES) out.push({ label: `${who}.${frame}`, grid: entry[who][frame], mini: false, rest: frame === 'rest' })
    out.push({ label: `mini.${who}`, grid: entry.mini[who], mini: true, rest: false })
  }
  return out
}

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

test('ANT_STYLES has only style A with 44x36 full grids, 24x20 minis, derived 22x18/12x10 fallbacks, no inks key, and ANT_GRIDS === ANT_STYLES.A', () => {
  assert.equal(typeof ANT_STYLES === 'object' && ANT_STYLES !== null, true, 'ANT_STYLES is exported')
  assert.deepEqual(Object.keys(ANT_STYLES), STYLES)
  assert.equal(ANT_GRIDS === ANT_STYLES.A, true, 'ANT_GRIDS is ANT_STYLES.A')
  for (const style of STYLES) {
    assert.deepEqual(Object.keys(ANT_STYLES[style]).sort(), ['mini', 'queen', 'worker'], `${style}: no inks key`)
    for (const { label, grid, mini } of styleGrids(ANT_STYLES[style])) {
      const expected = mini ? '20x24' : '36x44'
      const widths = [...new Set(grid.map((row) => row.length))].join('/')
      assert.equal(`${grid.length}x${widths}`, expected, `${style}.${label} full`)
    }
  }
  assert.equal(typeof antFallbackGrid, 'function', 'antFallbackGrid is exported')
  for (const style of STYLES) {
    for (const { label, grid, mini } of styleGrids(ANT_STYLES[style])) {
      const fallback = antFallbackGrid(grid)
      const fbExpected = mini ? '10x12' : '18x22'
      const fbWidths = [...new Set(fallback.map((row) => row.length))].join('/')
      assert.equal(`${fallback.length}x${fbWidths}`, fbExpected, `${style}.${label} fallback`)

      const sourceChars = new Set([...grid.join(''), '.'])
      const unknown = [...new Set(fallback.join(''))].filter((ch) => !sourceChars.has(ch))
      assert.deepEqual(unknown, [], `${style}.${label} fallback uses only characters from source grid`)
    }
  }
})

test('z appears only in rest frames: 8x8 on both full grids and 4x4 on both derived fallbacks', () => {
  assert.equal(typeof ANT_STYLES === 'object' && ANT_STYLES !== null, true, 'ANT_STYLES is exported')
  let restFrames = 0
  for (const style of STYLES) {
    for (const { label, grid, rest } of styleGrids(ANT_STYLES[style])) {
      if (rest) {
        restFrames += 1
        assert.deepEqual(markOf(grid), FULL_SLEEP_MARK, `${style}.${label} full`)
      } else {
        assert.equal(grid.join('').includes('z'), false, `${style}.${label} full must not contain z`)
      }
    }
  }
  assert.equal(restFrames, 2)

  assert.equal(typeof antFallbackGrid, 'function', 'antFallbackGrid is exported')
  let fbRestFrames = 0
  for (const style of STYLES) {
    for (const { label, grid, rest } of styleGrids(ANT_STYLES[style])) {
      const fallback = antFallbackGrid(grid)
      if (rest) {
        fbRestFrames += 1
        assert.deepEqual(markOf(fallback), FALLBACK_SLEEP_MARK, `${style}.${label} fallback`)
      } else {
        assert.equal(fallback.join('').includes('z'), false, `${style}.${label} fallback must not contain z`)
      }
    }
  }
  assert.equal(fbRestFrames, 2)
})

test('every one of the 10 full grids and 10 derived fallbacks contains Member-coloured ramp cells including o', () => {
  assert.equal(typeof ANT_STYLES === 'object' && ANT_STYLES !== null, true, 'ANT_STYLES is exported')
  let total = 0
  for (const style of STYLES) {
    for (const { label, grid } of styleGrids(ANT_STYLES[style])) {
      total += 1
      const flat = grid.join('')
      assert.equal(flat.includes('o'), true, `${style}.${label} full: includes outline o`)
      assert.equal(/[dmlh]/.test(flat), true, `${style}.${label} full: includes Member ramp cells`)
    }
  }
  assert.equal(total, 10)

  assert.equal(typeof antFallbackGrid, 'function', 'antFallbackGrid is exported')
  let fbTotal = 0
  for (const style of STYLES) {
    for (const { label, grid } of styleGrids(ANT_STYLES[style])) {
      fbTotal += 1
      const fbFlat = antFallbackGrid(grid).join('')
      assert.equal(fbFlat.includes('o'), true, `${style}.${label} fallback: includes outline o`)
      assert.equal(/[dmlh]/.test(fbFlat), true, `${style}.${label} fallback: includes Member ramp cells`)
    }
  }
  assert.equal(fbTotal, 10)
})

test('across sw1-sw7, rev-1, api-1, and impl-8 render style A with three distinct fills on path[data-cells="o"] at both full and fallback sizes', async () => {
  const savedDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: 1 })
  try {
    for (const { size, viewBox } of [
      { size: 'members', viewBox: '0 0 44 36' },
      { size: 'board', viewBox: '0 0 22 18' },
    ]) {
      for (const swarmId of SWARMS) {
        const box = await mount(
          React.createElement(
            'div',
            null,
            ...THREE_MEMBERS.map((name) => React.createElement(Ant, { key: name, name, pose: 'still', size, swarm: swarmId })),
          ),
        )
        const spans = [...box.querySelectorAll('[data-ant]')]
        assert.equal(spans.length, THREE_MEMBERS.length, `${swarmId} (${size}): rendered three Members`)
        const fills = spans.map((span, idx) => {
          assert.equal(span.getAttribute('data-ant-style'), 'A', `${swarmId} (${size}) ${THREE_MEMBERS[idx]}: style attr`)
          const svg = span.querySelector('svg')
          assert.equal(svg !== null, true, `${swarmId} (${size}) ${THREE_MEMBERS[idx]}: svg exists`)
          assert.equal(svg.getAttribute('viewBox'), viewBox, `${swarmId} (${size}) ${THREE_MEMBERS[idx]}: viewBox`)
          const outline = span.querySelector('path[data-cells="o"]')
          assert.equal(outline !== null, true, `${swarmId} (${size}) ${THREE_MEMBERS[idx]}: path[data-cells="o"] exists`)
          const fill = outline.style.fill
          assert.equal(fill.length > 0, true, `${swarmId} (${size}) ${THREE_MEMBERS[idx]}: non-empty outline fill`)
          return fill
        })
        assert.equal(new Set(fills).size, 3, `${swarmId} (${size}): distinct outline fills (${fills.join(' | ')})`)
        await cleanup()
      }
    }
  } finally {
    if (savedDpr) Object.defineProperty(window, 'devicePixelRatio', savedDpr)
    else delete window.devicePixelRatio
  }
})
