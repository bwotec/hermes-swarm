// The Colony layout engine: the rules of a cell as properties of its boxes, swept over every radius
// from the smallest Fit to the zoom ceiling. Pure geometry, no DOM. The sweeps print their worst case.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { PLUGIN_PATH, REPO } from './harness.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { colonyCellBoxes, colonyHubBoxes, colonyLayout, colonyRows } = plugin

const SQRT3 = Math.sqrt(3)
// A map computes its frame once; the sweep keeps each one for all the cells it tries in it.
const frames = new Map()
const colonyFrame = (R, options) => {
  const key = [R, options?.limit, options?.pixelRatio].join()
  if (!frames.has(key)) frames.set(key, plugin.colonyFrame(R, options))
  return frames.get(key)
}
const SMALLEST_FIT = 12
const CEILING = 324 // three times the largest Fit
const STEP = 0.5
const radii = (from = SMALLEST_FIT, to = CEILING, step = STEP) => Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => from + i * step)

// Real widths at 10 px and weight 600, measured in Chromium with the Desktop font.
const WIDTH_AT_10 = {
  Adversary: 49.6, Cataloger: 48.4, Extractor: 45.7, Converter: 48.2, Researcher: 55.4, Translator: 49.7, Summarizer: 59.7,
  Classifier: 45.4, Simplifier: 45.9, Generalist: 50.1, Orchestrator: 62.4, '11 more jobs': 61.7, 'mais 11 funções': 79,
}
const JOBS = [...new Set(JSON.parse(readFileSync(path.join(REPO, 'tests', 'fixtures', 'member-jobs.json'), 'utf8')).cases.map((row) => row.expected_label))]
const LONG_ROUTE = 'a-custom-route-with-a-very-long-name'
const TITLES = [...JOBS, '11 more jobs', 'mais 11 funções', LONG_ROUTE]
const COUNTS = ['19/20', '0/38 live', '0/60 ativos']

const TIERS = ['active', 'finished', 'retired']
const crowd = (n) => Array.from({ length: n }, (_, i) => ({ name: `m-${i}`, state: 'working', tier: TIERS[i % 3], created_at: i }))
const CROWDS = Array.from({ length: 61 }, (_, n) => crowd(n))
const cellAt = (R, n, { title = 'Coder', count = '19/20', limit, pixelRatio = 2 } = {}) =>
  colonyCellBoxes(colonyFrame(R, { limit, pixelRatio }), { title, count, members: CROWDS[n] })

/** Every box a cell draws, named. */
function boxesOf(cell) {
  const list = []
  const add = (kind, owner, box) => box && list.push({ kind, owner, ...box })
  add('title', 'title', cell.title?.box)
  add('count', 'count', cell.count?.box)
  for (const ant of cell.ants) {
    add('ant', ant.name, ant.box)
    add('mark', ant.name, ant.mark)
    add('name', ant.name, ant.label?.box)
  }
  add('more', '+N', cell.more?.box)
  add('target', '+N', cell.more?.target)
  return list
}
const TINY = 1e-6
/** How far a box leaves a hexagon of radius `R` around the origin; 0 or less is inside. */
const outside = (R, box) => Math.max(
  ...[[box.x1, box.y1], [box.x2, box.y1], [box.x1, box.y2], [box.x2, box.y2]].map(([x, y]) =>
    Math.max(Math.abs(y) - (SQRT3 / 2) * R, (Math.abs(x) + Math.abs(y) / SQRT3 - R) * (SQRT3 / 2))),
)
const overlap = (a, b) => Math.min(Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1))
const middle = (box) => ({ x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 })

/** The box around the ants and the slot of `+N`, without names. */
const antBlock = (cell) => {
  const boxes = [...cell.ants.map((ant) => ant.box), ...(cell.more ? [cell.more.slot] : [])]
  const pick = (key, fn) => fn(...boxes.map((box) => box[key]))
  return { x1: pick('x1', Math.min), y1: pick('y1', Math.min), x2: pick('x2', Math.max), y2: pick('y2', Math.max) }
}

/** Keeps the worst value a sweep met and where. */
function worst(label) {
  let value = -Infinity
  let where = 'nowhere'
  return {
    see(next, at) {
      if (next > value) [value, where] = [next, at]
    },
    get value() { return value },
    text: () => `${label}: ${value.toFixed(2)} at ${where}`,
  }
}

const LIMITS = [5, 8, 11, 19] // the owner's limit, and the growth the constant must take alone

test('nothing leaves the hexagon and nothing overlaps, for 0 to 60 Members at every radius', (t) => {
  for (const limit of LIMITS) {
    const out = worst(`limit ${limit}, farthest past the edge (px)`)
    const hit = worst(`limit ${limit}, deepest overlap (px)`)
    for (const R of radii()) {
      // The higher limits try every seventh number of Members, and all of them at every fourth px.
      for (let n = 0; n <= 60; n += limit === 5 || R % 4 === 0 ? 1 : 7) {
        const boxes = boxesOf(cellAt(R, n, { limit, count: COUNTS[n % 3] }))
        boxes.forEach((a, i) => {
          out.see(outside(R, a), `R=${R} n=${n} ${a.kind} ${a.owner}`)
          for (const b of boxes.slice(i + 1)) {
            const own = a.owner === b.owner && (a.kind === 'ant' || a.kind === 'more') && b.kind !== 'name'
            if (!own) hit.see(overlap(a, b), `R=${R} n=${n} ${a.kind} ${a.owner} / ${b.kind} ${b.owner}`)
          }
        })
      }
    }
    t.diagnostic(out.text())
    t.diagnostic(hit.text())
    assert.ok(out.value <= TINY, out.text())
    assert.ok(hit.value <= TINY, hit.text())
  }
})

test('drawn on whole pixels, an ant and its mark still clear the texts, +N and the edge', (t) => {
  const out = worst('farthest past the edge (px)')
  const hit = worst('deepest overlap with a text (px)')
  const drawn = (box) => ({ x1: box.x1 - 0.5, y1: box.y1 - 0.5, x2: box.x2 + 0.5, y2: box.y2 + 0.5 })
  for (const R of radii()) {
    for (const n of [1, 2, 3, 4, 5, 6, 20]) {
      const cell = cellAt(R, n)
      const texts = [cell.title, cell.count, cell.more, ...cell.ants.map((ant) => ant.label)].filter(Boolean).map((text) => text.box)
      for (const box of cell.ants.flatMap((ant) => [ant.box, ant.mark]).map(drawn)) {
        out.see(outside(R, box), `R=${R} n=${n}`)
        for (const text of texts) hit.see(overlap(box, text), `R=${R} n=${n}`)
      }
    }
  }
  t.diagnostic(out.text())
  t.diagnostic(hit.text())
  assert.ok(out.value <= TINY && hit.value <= TINY, `${out.text()}; ${hit.text()}`)
})

test('what a click reaches is in its cell and is one ant or +N, never two', () => {
  for (const R of radii()) {
    for (const n of [1, 3, 5, 6, 20]) {
      const cell = cellAt(R, n)
      const targets = [...cell.ants.map((ant) => ant.target), ...(cell.more ? [cell.more.target] : [])]
      targets.forEach((a, i) => {
        assert.ok(outside(R, a) <= TINY, `R=${R} n=${n}: target ${i} leaves the cell by ${outside(R, a)}`)
        for (const b of targets.slice(i + 1)) assert.ok(overlap(a, b) <= TINY, `R=${R} n=${n}: two targets share ${overlap(a, b)} px`)
      })
    }
  }
})

test('a cell shows every ant that fits, a larger cell never shows fewer, and +N counts exactly the rest', (t) => {
  for (const limit of LIMITS) {
    const first = new Map()
    for (let n = 0; n <= 60; n += 1) {
      let before = 0
      for (const R of radii()) {
        const cell = cellAt(R, n, { limit })
        const { slotsWithMore: slots } = colonyFrame(R, { limit, pixelRatio: 2 })
        const at = `limit ${limit} R=${R} n=${n}`
        assert.ok(cell.ants.length >= before, `${at}: ${cell.ants.length} ants after ${before}`)
        assert.ok(cell.ants.length <= limit, `${at}: over the limit`)
        assert.equal(cell.ants.length + cell.hidden.length, n, `${at}: every Member is an ant or hidden`)
        // One slot has no place for a number: the smallest cells show their first ant alone.
        assert.equal(cell.more?.count ?? 0, slots > 1 ? cell.hidden.length : 0, `${at}: +N`)
        if (cell.more) assert.equal(cell.more.text, `+${cell.hidden.length}`, at)
        if (cell.hidden.length && slots > 1) assert.equal(cell.ants.length, Math.min(limit, slots - 1), `${at}: a slot is empty`)
        before = cell.ants.length
        if (n === 60 && !first.has(before)) first.set(before, R)
      }
      assert.equal(before, Math.min(n, limit), `n=${n} at the ceiling`)
    }
    t.diagnostic(`limit ${limit}: ants beside +N from radius ${[...first].map(([ants, R]) => `${ants}@${R}`).join(' ')}`)
  }
})

test('the smallest cells keep one ant, with room for its mark', () => {
  for (const R of radii()) {
    if (R >= 21) assert.ok(cellAt(R, 1).ants.length === 1 && colonyHubBoxes(colonyFrame(R, { pixelRatio: 2 }), { title: 'Coordinator', count: '1/2' }).ants.length === 1, `R=${R}`)
  }
})

test('a wider pane never makes a cell smaller, and one pixel of pane never more than one pixel larger', () => {
  for (const jobs of [1, 2, 3, 5, 7, 8, 12, 18, 19, 29]) {
    const ids = Array.from({ length: jobs }, (_, i) => `job:${i}`)
    let last = plugin.colonyLayout(ids, 150).R
    for (let width = 151; width <= 1400; width += 1) {
      const { R } = plugin.colonyLayout(ids, width)
      assert.ok(R >= last - 1e-9 && R <= last + 1, `${jobs} jobs, ${width} px: radius ${last} -> ${R}`)
      last = R
    }
  }
})

test('a cell that hides Members says how many as soon as an ant and a number fit side by side', (t) => {
  const from = {}
  for (const n of [2, 6, 20, 60]) {
    for (const R of radii()) {
      const cell = cellAt(R, n)
      assert.equal(cell.ants.length + cell.hidden.length, n)
      if (cell.more) from[n] ??= R
      else if (cell.hidden.length) assert.ok(R < 35.5, `R=${R} n=${n}: ${cell.hidden.length} hidden without a number`)
    }
  }
  t.diagnostic(`+N from radius ${JSON.stringify(from)}`)
})

test('the cells of the operator report show five ants and +N at 490 px, with 7 and with 8 jobs', () => {
  for (const jobs of [7, 8]) {
    const layout = colonyLayout(Array.from({ length: jobs }, (_, i) => `job:${i}`), 460)
    for (const [n, more] of [[20, '+15'], [40, '+35'], [6, '+1'], [5, null], [4, null]]) {
      const cell = cellAt(layout.R, n)
      assert.deepEqual([cell.ants.length, cell.more?.text ?? null], [Math.min(5, n), more], `${jobs} jobs, R=${layout.R}, n=${n}`)
    }
  }
})

test('from a radius of 38.75 px, a pane of 360 px, two Members are whole and a crowd shows two ants and +N', (t) => {
  const near = worst('nearest to the edge, whole pixels included (px)')
  for (let R = 38.75; R <= 41.5; R += 0.125) {
    assert.deepEqual([cellAt(R, 2).ants.length, cellAt(R, 2).more], [2, null], `R=${R}: two Members`)
    for (const n of [3, 4, 5, 16, 40, 60]) {
      const cell = cellAt(R, n)
      if (n === 3 && cell.ants.length === 3) continue
      assert.deepEqual([cell.ants.length, cell.more?.text], [2, `+${n - 2}`], `R=${R}: ${n} Members`)
      const drawn = cell.ants.flatMap((ant) => [ant.box, ant.mark]).map((box) => ({ x1: box.x1 - 0.5, y1: box.y1 - 0.5, x2: box.x2 + 0.5, y2: box.y2 + 0.5 }))
      for (const box of [...drawn, cell.more.box, cell.more.target]) near.see(outside(R, box), `R=${R} n=${n}`)
      for (const box of drawn) for (const text of [cell.title, cell.count, cell.more]) assert.ok(overlap(box, text.box) <= TINY, `R=${R} n=${n}: an ant is on ${text.text}`)
    }
  }
  t.diagnostic(near.text())
  assert.ok(near.value <= TINY, near.text())
})

test('the report in a 380 px pane, radius 41.25, shows two ants and +N, and three Members whole', () => {
  const cell = cellAt(41.25, 16)
  assert.deepEqual([cell.ants.length, cell.more.text], [2, '+14'])
  assert.equal(cellAt(41.25, 3).ants.length, 3)
})

test('one pixel of radius never moves the group, and an ant keeps its place while the number of ants stays', (t) => {
  const reflow = []
  const group = worst('group centre moves per step (px)')
  const ant = worst('an ant moves per step (px)')
  const head = worst('title or count moves inside the cell per step (px)')
  for (const n of [1, 2, 3, 4, 5, 6, 20, 60]) {
    let last = null
    for (const R of radii()) {
      const cell = cellAt(R, n)
      if (last && cell.ants.length) {
        // Names come in under their ants, so the ants alone show whether anything moved.
        const [a, b] = [middle(antBlock(last)), middle(antBlock(cell))]
        group.see(Math.hypot(a.x - b.x, a.y - b.y), `R=${R} n=${n}`)
        // Three slots stand in a row as soon as one fits: the one change of rows between two sizes.
        const narrow = [R - STEP, R].map((r) => colonyFrame(r, { pixelRatio: 2 }).narrow)
        if (narrow[0] !== narrow[1]) reflow.push(R)
        else if (last.ants.length === cell.ants.length && !last.more === !cell.more) {
          cell.ants.forEach((item, i) => ant.see(Math.hypot(item.x - last.ants[i].x, item.y - last.ants[i].y), `R=${R} n=${n} slot ${i + 1}`))
        }
        if (last.title && cell.title) {
          const top = (SQRT3 / 2) * STEP
          head.see(Math.abs(cell.title.y - last.title.y + top), `R=${R} title`)
          head.see(Math.abs(cell.count.y - last.count.y + top), `R=${R} count`)
        }
      }
      last = cell.ants.length ? cell : null
    }
  }
  for (const seen of [group, ant, head]) t.diagnostic(seen.text())
  t.diagnostic(`three in a row from radius ${reflow[0]}`)
  assert.equal(new Set(reflow).size, 1)
  assert.ok(group.value <= 1.5 * STEP + 0.5, group.text())
  assert.ok(ant.value <= 2 * STEP + 0.5, ant.text())
  assert.ok(head.value <= 0.5 * STEP, head.text())
})

test('the group is centred in the room under the count by one rule for every number of ants', (t) => {
  const side = worst('group off the middle line (px)')
  const spread = worst('group centre differs between numbers of ants (px)')
  const room = worst('space above minus space below, as a share of the cell height')
  for (const R of radii(40)) {
    const centres = []
    for (const n of [1, 2, 3, 4, 5, 6, 20, 60]) {
      const cell = cellAt(R, n)
      const { x, y } = middle(cell.group)
      side.see(Math.abs(x), `R=${R} n=${n}`)
      centres.push(y)
      const [above, below] = [cell.group.y1 - cell.count.box.y2, (SQRT3 / 2) * R - cell.group.y2]
      room.see(Math.abs(above - below) / (SQRT3 * R), `R=${R} n=${n} above ${above.toFixed(1)} below ${below.toFixed(1)}`)
    }
    spread.see(Math.max(...centres) - Math.min(...centres), `R=${R}`)
  }
  for (const seen of [side, spread, room]) t.diagnostic(seen.text())
  assert.ok(side.value <= 0.5, side.text())
  assert.ok(spread.value <= 0.5, spread.text())
  assert.ok(room.value <= 0.2, room.text())
})

test('+N is the last slot of the last row, on the line of the ants, and its target holds the number', () => {
  for (const limit of LIMITS) {
    for (const R of radii()) {
      for (const n of [2, 3, 4, 5, 6, 7, 20, 60]) {
        const cell = cellAt(R, n, { limit })
        if (!cell.more) continue
        const at = `limit ${limit} R=${R} n=${n}`
        const rows = colonyRows(cell.ants.length + 1, colonyFrame(R, { limit, pixelRatio: 2 }).narrow)
        const lastRow = cell.ants.slice(cell.ants.length - (rows.at(-1) - 1), cell.ants.length)
        const { x, y } = middle(cell.more.box)
        for (const ant of rows.at(-1) > 1 ? lastRow : []) {
          assert.ok(Math.abs(ant.y - y) <= 0.5, `${at}: +N at ${y}, ants at ${ant.y}`)
          assert.ok(ant.x < x, `${at}: +N is right of ${ant.name}`)
        }
        for (const ant of cell.ants) assert.ok(ant.y <= y + 0.5, `${at}: an ant is under +N`)
        assert.ok(cell.more.fontSize >= 10, `${at}: +N at ${cell.more.fontSize} px`)
        const { target, box } = cell.more
        assert.ok(target.x1 <= box.x1 && target.x2 >= box.x2 && target.y1 <= box.y1 && target.y2 >= box.y2, `${at}: target`)
        assert.ok(target.x2 - target.x1 >= 18 - TINY && target.y2 - target.y1 >= 18 - TINY, `${at}: target size`)
      }
    }
  }
})

test('three slots stand in one row, more in a near-square block with the larger rows first', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => colonyRows(n)), [[1], [2], [3], [2, 2], [3, 2], [3, 3]])
  assert.deepEqual(colonyRows(3, true), [2, 1], 'a cell too narrow for three in a row')
  for (let n = 1; n <= 60; n += 1) {
    for (const narrow of [false, true]) {
      const rows = colonyRows(n, narrow)
      assert.equal(rows.reduce((sum, len) => sum + len, 0), n)
      assert.ok(rows[0] - rows.at(-1) <= 1 && (n === 3 || rows[0] - rows.length <= 1) && rows[0] >= rows.length, `${n}: ${rows}`)
    }
  }
})

test('ants grow by half sizes at 2x and by whole ones at 1x, never shrink, and rows do not drift apart', (t) => {
  for (const pixelRatio of [1, 2]) {
    let before = 0
    const drift = worst(`${pixelRatio}x: gap between two ants of a row (px)`)
    const cover = worst(`${pixelRatio}x: least share of the room under the count that a full group spans, negated`)
    const sizes = []
    for (const R of radii(52)) {
      const cell = cellAt(R, 60, { pixelRatio })
      const [ant, next] = cell.ants
      assert.equal(ant.width % (22 / pixelRatio), 0, `R=${R}: ${ant.width}`)
      assert.ok(ant.width >= before, `R=${R}: ${ant.width} after ${before}`)
      if (ant.width > before) sizes.push(`${ant.width}@${R}`)
      before = ant.width
      // Names need more width than small ants, so they alone may widen a row.
      if (colonyFrame(R, { pixelRatio }).names.share === 0) drift.see(next.box.x1 - ant.box.x2, `R=${R}`)
      const block = antBlock(cell)
      cover.see(-(block.y2 - block.y1) / ((SQRT3 / 2) * R - cell.count.box.y2), `R=${R}`)
    }
    t.diagnostic(`${pixelRatio}x: ants of ${sizes.join(' ')}`)
    t.diagnostic(drift.text())
    t.diagnostic(cover.text())
    assert.ok(drift.value <= 14 + TINY, drift.text())
    assert.ok(cover.value <= (pixelRatio === 2 ? -0.45 : -0.35), cover.text())
  }
})

test('a job word is cut only when 9 px does not fit, and a whole one is never wider than its cell', (t) => {
  const wide = worst('real title width past the hexagon at the top of its letters (px)')
  const cut = []
  for (const R of radii(40)) {
    for (const title of TITLES) {
      const cell = cellAt(R, 5, { title })
      const { text, fontSize, y } = cell.title
      const at = `R=${R} ${title} at ${fontSize}`
      assert.ok(fontSize >= 9, at)
      const real = WIDTH_AT_10[title] ? WIDTH_AT_10[title] / 10 : null
      const roomAt = (px) => 2 * (R - ((SQRT3 / 2) * R - (15 - 0.73 * px)) / SQRT3)
      if (text !== title) {
        cut.push(R)
        assert.ok(text.endsWith('…'), at)
        if (real !== null) assert.ok(real * 9 > roomAt(9) - 0.75, `${at}: cut although ${real * 9} fits ${roomAt(9)}`)
      } else if (real !== null) {
        wide.see(real * fontSize - 2 * (R - Math.abs(y - 0.73 * fontSize) / SQRT3), at)
      }
    }
  }
  t.diagnostic(wide.text())
  t.diagnostic(`the last radius that cuts a title: ${Math.max(...cut)}`)
  assert.ok(wide.value <= 0.25, wide.text())
})

test('names appear once, stay, and never get less room than a short label', (t) => {
  let shown = false
  const narrow = worst('narrowest name (px, negated)')
  const members = CROWDS[60].map((member) => ({ ...member, label: 'Reviewer 42' }))
  for (const R of radii()) {
    const { ants } = colonyCellBoxes(colonyFrame(R, { pixelRatio: 2 }), { title: 'Reviewer', count: '41/42', members })
    const has = ants.some((ant) => ant.label)
    assert.ok(has || !shown, `R=${R}: names went away`)
    if (has && !shown) t.diagnostic(`names from R=${R}`)
    shown = has
    for (const ant of ants) if (ant.label) narrow.see(-(ant.label.box.x2 - ant.label.box.x1), `R=${R} ${ant.name}`)
  }
  t.diagnostic(narrow.text())
  assert.ok(shown)
  assert.ok(narrow.value <= -34, narrow.text())
})

// Names at weight 400: widths over the font size, measured in Chromium with the Desktop font.
const REAL = {
  'Coder 4': 3.746, 'Coder 42': 4.293, 'Frontend 4': 5.051, 'Frontend 42': 5.597, 'Reviewer 4': 4.995, 'Reviewer 42': 5.542,
  'Security 4': 4.708, 'Security 42': 5.255, 'Judge 4': 3.585, 'Judge 42': 4.132, 'Adversary 4': 5.585, 'Adversary 42': 6.131,
  'QA 4': 2.415, 'QA 42': 2.962, 'Designer 4': 5.005, 'Designer 42': 5.551, 'Debugger 4': 5.455, 'Debugger 42': 6.002,
  'Researcher 4': 6.182, 'Researcher 42': 6.729, 'Auditor 4': 4.295, 'Auditor 42': 4.841, 'Planner 4': 4.471, 'Planner 42': 5.017,
  'Writer 4': 3.654, 'Writer 42': 4.2, 'Translator 4': 5.577, 'Translator 42': 6.124, 'Summarizer 4': 6.635, 'Summarizer 42': 7.181,
  'Extractor 4': 5.209, 'Extractor 42': 5.755, 'Classifier 4': 5.173, 'Classifier 42': 5.72, 'Converter 4': 5.477, 'Converter 42': 6.024,
  'Analyst 4': 4.389, 'Analyst 42': 4.936, 'Cataloger 4': 5.528, 'Cataloger 42': 6.074, 'Ops 4': 2.783, 'Ops 42': 3.329,
  'Reverser 4': 4.911, 'Reverser 42': 5.458, 'Media 4': 3.739, 'Media 42': 4.285, 'Browser 4': 4.607, 'Browser 42': 5.154,
  'Runner 4': 4.267, 'Runner 42': 4.813, 'Batch 4': 3.673, 'Batch 42': 4.219, 'Orchestrator 4': 6.84, 'Orchestrator 42': 7.387,
  'Simplifier 4': 5.217, 'Simplifier 42': 5.764, 'Generalist 4': 5.64, 'Generalist 42': 6.186, 'gardening 4': 5.572, 'gardening 42': 6.118,
  'night-watch 4': 6.397, 'night-watch 42': 6.944, 'custom_route 4': 7.318, 'custom_route 42': 7.864, 'Worker 4': 4.192, 'Worker 42': 4.739,
  'Verifier 4': 4.086, 'Verifier 42': 4.633, 'Scout 4': 3.638, 'Scout 42': 4.185, 'Coordinator 4': 6.536, 'Coordinator 42': 7.082,
  'Advisor 4': 4.389, 'Advisor 42': 4.936, 'Observer 4': 5.118, 'Observer 42': 5.664,
  'Reviewer 41': 5.313, 'Frontend 14': 5.414, 'Coder 13': 4.063, 'Orchestrator 2': 6.77,
}

// Names in the older layout, from the radius where three ants stood in a row (93.75 px, swept from 94): each had a third of that
// row, at most 56 px, at 10 px, and all of it grew together from a radius of 108 px. Under that three ants
// stood in two rows, with more width for each name: the accepted exception.
const roomBefore = (R) => Math.min(56, Math.floor((1.66 * R) / 3))
/** The box of the name of ant `i` of `count`, `em` wide over its font size, as it was drawn. */
function nameBefore(R, count, i, em) {
  const scale = Math.max(1, R / 108)
  const step = Math.min(58, (1.66 * R) / 3)
  const upper = Math.min(count, 3)
  const [place, length, y] = i < 3 ? [i, upper, count > 3 ? -17 : 10] : [i - 3, count - 3, 37]
  const x = (place - (length - 1) / 2) * step
  return { x1: (x - em * 5) * scale, y1: 0, x2: (x + em * 5) * scale, y2: (y + 31) * scale }
}

test('a name that was whole in the older layout is whole, and a cut one keeps its number', (t) => {
  const labels = [...new Set([...JOBS.flatMap((job) => [`${job} 4`, `${job} 42`]), ...Object.keys(REAL)])]
  const lost = []
  const cutAt = new Map()
  for (const R of radii(94, 324, 1)) {
    for (const label of labels) {
      for (const n of [1, 2, 3, 4, 5, 20]) {
        const members = CROWDS[n].map((member) => ({ ...member, label }))
        const cell = colonyCellBoxes(colonyFrame(R, { pixelRatio: 2 }), { title: 'Reviewer', count: '41/42', members })
        cell.ants.forEach((ant, i) => {
          const { text } = ant.label
          if (text === label) return
          assert.ok(text.endsWith(label.match(/ \d+$/)[0]) && text.includes('…'), `R=${R}: ${label} became ${text}`)
          cutAt.set(label, Math.max(cutAt.get(label) ?? 0, R))
          // An outer name that was drawn over the border of the cell may be cut.
          if (REAL[label] * 10 <= roomBefore(R) && outside(R, nameBefore(R, cell.ants.length, i, REAL[label])) <= 0) lost.push(`${label} R=${R} n=${n} slot ${i + 1}`)
        })
      }
    }
  }
  t.diagnostic(`largest radius that cuts a name: ${[...cutAt].map(([label, R]) => `${label} ${R}`).join(', ')}`)
  t.diagnostic(`whole before and cut now: ${lost.length ? lost.join('; ') : 'none'}`)
  assert.ok(labels.every((label) => REAL[label]), 'every label has a measured width')
  assert.deepEqual(lost, [])
})

test('zoom steps never show fewer Members or smaller ants and text, and Fit comes back exactly', () => {
  const FACTOR = 1.6
  for (let width = 150; width <= 1200; width += 10) {
    for (const jobs of [1, 2, 3, 7, 8, 19]) {
      const ids = Array.from({ length: jobs }, (_, i) => `job:${i}`)
      const draw = (zoom) => {
        const layout = colonyLayout(ids, width, zoom)
        return { layout, cells: [0, 1, 3, 5, 6, 20, 60].map((n) => cellAt(layout.R, n)) }
      }
      const fit = draw(1)
      const seen = [fit]
      while (seen.at(-1).layout.zoom < fit.layout.zmax - 1e-9) seen.push(draw(seen.at(-1).layout.zoom * FACTOR))
      for (let i = 1; i < seen.length; i += 1) {
        seen[i].cells.forEach((cell, k) => {
          const was = seen[i - 1].cells[k]
          const at = `${width} px, ${jobs} jobs, step ${i}, crowd ${k}`
          assert.ok(cell.ants.length >= was.ants.length, `${at}: fewer ants`)
          assert.ok((cell.ants[0]?.width ?? 0) >= (was.ants[0]?.width ?? 0), `${at}: smaller ants`)
          assert.ok((cell.title?.fontSize ?? 0) >= (was.title?.fontSize ?? 0), `${at}: smaller title`)
          assert.ok(!was.title || cell.title, `${at}: title lost`)
        })
      }
      let back = seen.at(-1).layout.zoom
      while (back > 1) back = colonyLayout(ids, width, back / FACTOR).zoom
      assert.deepEqual(draw(back), fit)
    }
  }
})

test('the hub is a cell with one slot: its ant is one step larger where it fits, inside and clear of the text', (t) => {
  const out = worst('hub, farthest past the edge (px)')
  const hit = worst('hub, deepest overlap (px)')
  let alone = 0
  for (const title of ['Coordinator', 'Coordenador']) {
    for (const count of ['64/67', 'needs you', 'precisa de você']) {
      let before = 0
      for (const R of radii()) {
        const frame = colonyFrame(R, { pixelRatio: 2 })
        const hub = colonyHubBoxes(frame, { title, count })
        if (!hub.title && hub.count) {
          // Without its name the count takes the line of the name, and the ant the middle of the room below.
          assert.equal(hub.count.y, frame.title.y, `R=${R}: count line`)
          const [ant] = hub.ants
          const [above, below] = [ant.box.y1 - hub.count.box.y2, (SQRT3 / 2) * R - ant.box.y2]
          assert.ok(above >= 3 && above <= below, `R=${R}: ${above} above the queen, ${below} below`)
          alone += 1
        }
        const boxes = boxesOf(hub)
        assert.ok(hub.title === null || hub.title.text === title, `R=${R}: the Lead's name is whole or absent`)
        assert.ok(hub.title || R < 50, `R=${R}: no name`)
        boxes.forEach((a, i) => {
          out.see(outside(R, a), `R=${R} ${a.kind}`)
          for (const b of boxes.slice(i + 1)) if (a.kind !== 'ant' || b.kind !== 'mark') hit.see(overlap(a, b), `R=${R} ${a.kind} / ${b.kind}`)
        })
        const width = hub.ants[0]?.width ?? 0
        assert.ok(width >= before && width % 11 === 0, `R=${R}: queen ${width} after ${before}`)
        if (R >= 44) assert.equal(width, frame.ant.width + 22, `R=${R}: queen beside ants of ${frame.ant.width}`)
        before = width
      }
    }
  }
  t.diagnostic(`${alone} hubs drawn without their name`)
  assert.ok(alone > 0)
  for (const seen of [out, hit]) {
    t.diagnostic(seen.text())
    assert.ok(seen.value <= TINY, seen.text())
  }
})

test('slots go to the active, then the finished, then the retired, newest first', () => {
  const members = [
    { name: 'old', tier: 'active', created_at: 1 }, { name: 'gone', tier: 'retired', created_at: 9 },
    { name: 'new', tier: 'active', created_at: 5 }, { name: 'ready', tier: 'finished', created_at: 8 },
  ]
  const names = (cell) => cell.ants.map((ant) => ant.name)
  assert.deepEqual(names(colonyCellBoxes(colonyFrame(66), { title: 'Coder', count: '', members })), ['new', 'old', 'ready', 'gone'])
})
