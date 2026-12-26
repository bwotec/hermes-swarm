// The links of the Colony layout engine: lines between the boxes of a map. Links of Members that are not
// drawn are joined, one line per pair of cells and kind, and so are three or more waits from one cell to
// another. Pure geometry, no DOM.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { colonyLayout, colonyLinkLines, colonyMapBoxes } = plugin

const JOBS = ['Coder', 'Reviewer', 'Debugger', 'QA', 'Writer', 'Converter', 'Scout', 'Designer', 'Planner', 'Auditor', 'Orchestrator', 'Summarizer']
const SIZES = [20, 40, 1, 1, 1, 6, 3, 5, 9, 2, 1, 4]
const LEAD = 'coordinator'
// A curve counts as free with this much room (px) beside every title and count: the engine tries steps, not every curve.
const CLEAR = 4

/** A map of `jobs` cells at `width`; Member `Coder-0` is the first ant of its cell, the last ones are behind +N. */
function mapAt(width, jobs = 7, zoom = 1) {
  const cells = JOBS.slice(0, jobs).map((title, j) => ({
    id: `job:${title}`,
    title,
    count: `${SIZES[j] - 1}/${SIZES[j]}`,
    members: Array.from({ length: SIZES[j] }, (_, i) => ({ name: `${title}-${i}`, tier: 'active', created_at: 1000 - i })),
  }))
  const layout = colonyLayout(cells.map((cell) => cell.id), width, zoom)
  return colonyMapBoxes(layout, { hub: { title: 'Coordinator', count: '64/67', members: [LEAD] }, cells })
}
const cellOf = (map, title) => map.cells.find((cell) => cell.id === `job:${title}`)
/** An ant with the height of its name: a line starts and ends beside both. */
const withName = (ant) => ({ ...ant.box, y2: ant.label?.box.y2 ?? ant.box.y2 })
const boxOf = (map, name) => withName(cellOf(map, name.split('-')[0]).ants.find((ant) => ant.name === name))
const near = (box, [x, y]) => Math.hypot(Math.max(box.x1 - x, 0, x - box.x2), Math.max(box.y1 - y, 0, y - box.y2))
const within = (box, [x, y]) => x > box.x1 && x < box.x2 && y > box.y1 && y < box.y2
const points = (line, n = 240) => Array.from({ length: n + 1 }, (_, i) => line.pointAt(i / n))
const textsOf = (map) => [map.hub, ...map.cells].flatMap((cell) => [cell.title?.box, cell.count?.box, cell.more?.box].filter(Boolean))
/** The texts that a line between `from` and `to` must not cross: all but the `+N` it starts or ends at. */
const textsFor = (map, from, to) => {
  const ends = [map.places.get(from), map.places.get(to)].filter((place) => !place.drawn).map((place) => place.cell.more?.box)
  return textsOf(map).filter((box) => !ends.includes(box))
}
const wait = (from, to) => ({ kind: 'wait', from, to })

test('a link between two ants starts and ends beside their boxes, at every width and zoom', () => {
  for (const width of [350, 460, 690, 1070]) {
    for (const zoom of [1, 1.6, 3]) {
      const map = mapAt(width, 7, zoom)
      const lines = colonyLinkLines(map, [wait('Coder-0', 'Reviewer-1'), wait('QA-0', LEAD), wait('Coder-1', 'Coder-0')])
      assert.deepEqual(lines.map((line) => [line.count, line.label]), [[1, null], [1, null], [1, null]])
      for (const [line, a, b] of [[lines[0], boxOf(map, 'Coder-0'), boxOf(map, 'Reviewer-1')], [lines[1], boxOf(map, 'QA-0'), map.hub.ants[0].box], [lines[2], boxOf(map, 'Coder-1'), boxOf(map, 'Coder-0')]]) {
        const at = `${width} px, zoom ${zoom}, ${line.key}`
        for (const [box, point] of [[a, line.start], [b, line.end]]) {
          assert.ok(near(box, point) <= 4 && !within(box, point), `${at}: ${near(box, point)} px from its box`)
        }
        for (const point of points(line)) assert.ok(!within(a, point) && !within(b, point), `${at}: runs through its own ant`)
      }
    }
  }
})

test('links of Members behind +N become one line per pair of cells and kind, with their number', () => {
  const map = mapAt(460)
  const links = [
    ...[8, 9, 10, 11].map((i) => wait(`Coder-${i}`, `Reviewer-${i}`)), // both behind +N
    wait('Coder-12', 'Reviewer-0'), // one end drawn
    wait('Coder-0', 'QA-0'), // both drawn: its own line
    ...[7, 8, 9].map((i) => wait(`Reviewer-${i}`, LEAD)),
    { kind: 'beam', from: 'Coder-9', to: 'Reviewer-20' },
    wait('Reviewer-30', 'Reviewer-31'), // inside one +N: no line
  ]
  const lines = colonyLinkLines(map, links)
  assert.deepEqual(lines.map((line) => [line.kind, line.count, line.label?.text ?? null]), [
    ['wait', 5, '5'], ['wait', 1, null], ['wait', 3, '3'], ['beam', 1, null],
  ])
  const [many, , toLead, beam] = lines
  const more = (title) => cellOf(map, title).more.slot
  assert.ok(near(more('Coder'), many.start) <= 4, 'leaves from +N')
  assert.ok(near(cellOf(map, 'Reviewer').group, many.end) <= 4, 'several ends: the group')
  assert.ok(near(more('Reviewer'), toLead.start) <= 4 && near(map.hub.ants[0].box, toLead.end) <= 4)
  assert.ok(near(more('Coder'), beam.start) <= 4 && near(more('Reviewer'), beam.end) <= 4)
  assert.deepEqual(many.links.length, 5)
})

test('every link is drawn or counted, and unknown names draw nothing', () => {
  const map = mapAt(460)
  const links = Array.from({ length: 40 }, (_, i) => wait(`Reviewer-${i}`, `Coder-${i % 20}`))
  const lines = colonyLinkLines(map, [...links, ...links, wait('nobody', 'Coder-0'), wait('Coder-0', 'nobody')])
  assert.equal(lines.reduce((sum, line) => sum + line.count, 0), 40)
  assert.ok(lines.length <= 6, `${lines.length} lines for 40 links`)
})

test('no line crosses a title, a count or a +N when a curve between the same boxes is free', (t) => {
  let drawn = 0
  let crossing = 0
  for (const [width, jobs] of [[350, 7], [350, 12], [460, 7], [460, 8], [690, 7], [1070, 12]]) {
    for (const zoom of [1, 1.6]) {
      const map = mapAt(width, jobs, zoom)
      const names = [LEAD, ...JOBS.slice(0, jobs).flatMap((title, j) => (SIZES[j] > 6 ? [`${title}-0`, `${title}-4`, `${title}-${SIZES[j] - 1}`] : [`${title}-0`]))]
      for (const from of names) {
        for (const to of names) {
          if (from === to) continue
          const [line] = colonyLinkLines(map, [wait(from, to)])
          if (!line) continue
          drawn += 1
          const texts = textsFor(map, from, to)
          const hits = points(line).some((point) => texts.some((box) => within(box, point)))
          if (!hits) continue
          crossing += 1
          const [ax, ay] = line.start
          const [bx, by] = line.end
          const own = [map.places.get(from), map.places.get(to)].map((place) => place.box)
          for (let bend = -0.8; bend <= 0.8; bend += 0.1) {
            const [cx, cy] = [(ax + bx) / 2 - (by - ay) * bend, (ay + by) / 2 + (bx - ax) * bend]
            const free = !Array.from({ length: 61 }, (_, i) => i / 60).some((u) => {
              const point = [(1 - u) ** 2 * ax + 2 * (1 - u) * u * cx + u * u * bx, (1 - u) ** 2 * ay + 2 * (1 - u) * u * cy + u * u * by]
              return [...texts, ...own].some((box) => near(box, point) < (texts.includes(box) ? CLEAR : 0.5))
            })
            assert.ok(!free, `${width} px, ${jobs} jobs, zoom ${zoom}: ${line.key} crosses a text and bend ${bend.toFixed(1)} is free`)
          }
        }
      }
    }
  }
  t.diagnostic(`${drawn} lines drawn, ${crossing} cross a text because no curve is free`)
  assert.ok(crossing <= drawn * 0.02, `${crossing} of ${drawn}`)
})

test('a line runs through a third cell only when every way without one crosses a title or a count', (t) => {
  let through = 0
  let drawn = 0
  for (const [width, zoom] of [[460, 1], [460, 1.6], [460, 2.56], [690, 1], [1070, 1]]) {
    const map = mapAt(width, 8, zoom)
    const { R } = map.frame
    // Inside by more than `depth` px: a line that only grazes the edge of a cell does not travel through it.
    const insideCell = (cell, [x, y], depth) => Math.abs(y - cell.centre[1]) < (Math.sqrt(3) / 2) * (R - depth) && Math.abs(x - cell.centre[0]) + Math.abs(y - cell.centre[1]) / Math.sqrt(3) < R - depth
    const all = [map.hub, ...map.cells]
    for (const from of ['Coder-0', 'Coder-1', 'Coder-4', 'Coder-19', 'Debugger-0', 'QA-0', 'Reviewer-2', 'Reviewer-39', 'Designer-1']) {
      for (const to of [LEAD, 'Coder-0', 'Reviewer-1', 'Reviewer-39', 'QA-0']) {
        const [line] = from === to ? [] : colonyLinkLines(map, [wait(from, to)])
        if (!line) continue
        drawn += 1
        const texts = [...textsFor(map, from, to), ...namesFor(map, from, to)]
        const own = [map.places.get(from).cell.id, map.places.get(to).cell.id]
        const others = all.filter((cell) => !own.includes(cell.id))
        const crossed = (path, depth) => others.filter((cell) => path.some((point) => insideCell(cell, point, depth))).length
        const used = crossed(points(line), 4)
        if (used === 0) continue
        through += 1
        const [ax, ay] = line.start
        const [bx, by] = line.end
        for (let bend = -0.8; bend <= 0.8; bend += 0.1) {
          const [cx, cy] = [(ax + bx) / 2 - (by - ay) * bend, (ay + by) / 2 + (bx - ax) * bend]
          const path = Array.from({ length: 61 }, (_, i) => i / 60).map((u) => [(1 - u) ** 2 * ax + 2 * (1 - u) * u * cx + u * u * bx, (1 - u) ** 2 * ay + 2 * (1 - u) * u * cy + u * u * by])
          const ownBoxes = [map.places.get(from), map.places.get(to)].map((place) => place.box)
          const free = !path.some((point) => texts.some((box) => near(box, point) < CLEAR) || ownBoxes.some((box) => near(box, point) < 0.5))
          assert.ok(!free || crossed(path, 0) >= used, `${width} px, zoom ${zoom}: ${line.key} crosses ${used} other cells, bend ${bend.toFixed(1)} fewer`)
        }
      }
    }
  }
  t.diagnostic(`${through} of ${drawn} lines run through another cell`)
})

/**
 * Whether any way at all joins two places without a text or a name under it and without a third
 * cell: a flood fill over points `STEP` px apart, which knows nothing of the curves of the engine.
 */
function freeWay(map, from, to) {
  const STEP = 1.5
  const [a, b] = [map.places.get(from), map.places.get(to)]
  const { R } = map.frame
  const cells = [map.hub, ...map.cells]
  const solid = [...textsFor(map, from, to), ...namesFor(map, from, to)]
  const inCell = (cell, x, y, depth) => Math.abs(y - cell.centre[1]) < (Math.sqrt(3) / 2) * (R - depth) && Math.abs(x - cell.centre[0]) + Math.abs(y - cell.centre[1]) / Math.sqrt(3) < R - depth
  const others = cells.filter((cell) => cell !== a.cell && cell !== b.cell)
  const open = (x, y) => !solid.some((box) => near(box, [x, y]) < 2) && !others.some((cell) => inCell(cell, x, y, 3))
  const low = [Math.min(a.cell.centre[0], b.cell.centre[0]) - 1.2 * R, Math.min(a.cell.centre[1], b.cell.centre[1]) - 1.2 * R]
  const [columns, lines] = [0, 1].map((axis) => Math.ceil((Math.abs(a.cell.centre[axis] - b.cell.centre[axis]) + 2.4 * R) / STEP))
  const seen = new Uint8Array(columns * lines)
  const queue = []
  const visit = (i, j) => {
    if (i < 0 || j < 0 || i >= columns || j >= lines || seen[j * columns + i]) return
    seen[j * columns + i] = 1
    if (open(low[0] + i * STEP, low[1] + j * STEP)) queue.push([i, j])
  }
  for (let i = 0; i < columns; i += 1) for (let j = 0; j < lines; j += 1) if (near(a.box, [low[0] + i * STEP, low[1] + j * STEP]) <= 2) visit(i, j)
  while (queue.length) {
    const [i, j] = queue.pop()
    if (near(b.box, [low[0] + i * STEP, low[1] + j * STEP]) <= 2) return true
    visit(i + 1, j)
    visit(i - 1, j)
    visit(i, j + 1)
    visit(i, j - 1)
  }
  return false
}
/** The names that a line between `from` and `to` should not cross: all but its own. It may pass under an ant. */
const namesFor = (map, from, to) =>
  [map.hub, ...map.cells].flatMap((cell) => cell.ants.filter((ant) => ant.label && ant.name !== from && ant.name !== to).map((ant) => ant.label.box))

test('a line passes over a name or a +N only when there is no free way, at Fit and zoomed in', (t) => {
  const missed = []
  let [drawn, over, blocked] = [0, 0, 0]
  for (const width of [350, 460, 690, 1070]) {
    for (const zoom of [1, 1.6, 2.56]) {
      const map = mapAt(width, 8, zoom)
      const names = ['Coder-0', 'Coder-1', 'Coder-2', 'Coder-3', 'Coder-4', 'Coder-19', 'Reviewer-0', 'Reviewer-1', 'Reviewer-2', 'Reviewer-3', 'Reviewer-39', 'Scout-1', 'Converter-3', 'QA-0', LEAD]
      for (const from of names) {
        for (const to of names) {
          const [line] = from === to ? [] : colonyLinkLines(map, [wait(from, to)])
          if (!line) continue
          drawn += 1
          const solid = [...textsFor(map, from, to), ...namesFor(map, from, to)]
          if (!points(line).some((point) => solid.some((box) => within(box, point)))) continue
          over += 1
          if (freeWay(map, from, to)) missed.push(`${width} px, zoom ${zoom}: ${from}->${to}`)
          else blocked += 1
        }
      }
    }
  }
  t.diagnostic(`${drawn} lines, ${over} pass over a name or a text: ${blocked} have no free way, ${missed.length} have one`)
  t.diagnostic(missed.slice(0, 40).join('; '))
  assert.equal(missed.length, 0)
})

test('a line of a Member that is not shown ends beside the number of +N, at every size', (t) => {
  let far = 0
  for (const width of [350, 460, 690, 1070]) {
    for (const zoom of [1, 1.6, 2.56, 4]) {
      const map = mapAt(width, 8, zoom)
      const cell = map.cells.find((one) => one.more)
      const { box } = cell.more
      for (const link of [wait(LEAD, cell.hidden[0].name), wait(cell.hidden[0].name, LEAD)]) {
        const [line] = colonyLinkLines(map, [link])
        const [x, y] = link.from === LEAD ? line.end : line.start
        const gap = Math.hypot(Math.max(box.x1 - x, 0, x - box.x2), Math.max(box.y1 - y, 0, y - box.y2))
        far = Math.max(far, gap)
      }
    }
  }
  t.diagnostic(`farthest from the number: ${far.toFixed(1)} px`)
  assert.ok(far <= 8, `${far} px`)
})

const REACH = 6 // px: a number this near a line, and nearer to no other one, reads as the number of that line
const overlaps = (a, b) => Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > 1e-6 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 1e-6
/** The points of a line, at most 2 px apart. */
const dense = ({ path }) =>
  path.flatMap(([x, y], i) => {
    if (i === 0) return [[x, y]]
    const [px, py] = path[i - 1]
    const n = Math.max(1, Math.ceil(Math.hypot(x - px, y - py) / 2))
    return Array.from({ length: n }, (_, k) => [px + ((x - px) * (k + 1)) / n, py + ((y - py) * (k + 1)) / n])
  })
/** Asserts that no number covers what a map draws, nor the whole of a line. Returns how many lines are joined, how many of them have no number, and both for three or more waits. */
function checkNumbers(map, lines, at) {
  const drawn = [map.hub, ...map.cells].flatMap((cell) => [
    ['title', cell.title?.box], ['count', cell.count?.box], ['+N', cell.more?.box],
    ...cell.ants.flatMap((ant) => [[`ant ${ant.name}`, ant.box], [`mark ${ant.name}`, ant.mark], [`name ${ant.name}`, ant.label?.box]]),
  ]).filter(([, box]) => box)
  const numbered = lines.filter((line) => line.label)
  for (const line of numbered) {
    const { box, text } = line.label
    assert.equal(text, String(line.count), `${at}, ${line.key}: the number`)
    for (const [what, other] of [...drawn, ...numbered.filter((one) => one !== line).map((one) => [`number of ${one.key}`, one.label.box])]) {
      assert.ok(!overlaps(box, other), `${at}, ${line.key}: the number covers ${what}`)
    }
    for (const other of lines) assert.ok(other.path.some((point) => !within(box, point)), `${at}, ${line.key}: the number covers the whole of ${other.key}`)
    const reach = (other) => Math.min(...dense(other).map((point) => near(box, point)))
    const own = reach(line)
    assert.ok(own <= REACH, `${at}, ${line.key}: the number is ${own.toFixed(1)} px from its line`)
    if (own > 0) for (const other of lines) assert.ok(other === line || reach(other) > own, `${at}, ${line.key}: the number is nearer to ${other.key}`)
  }
  const joined = lines.filter((line) => line.count > 1)
  const waits = joined.filter((line) => line.kind === 'wait' && line.count >= 3)
  return [joined, joined.filter((line) => !line.label), waits, waits.filter((line) => !line.label)].map((some) => some.length)
}

test('the number of a joined line inside one cell covers no ant, no +N and not its whole line', () => {
  for (const width of [330, 344, 350, 372, 399, 460, 588, 720, 963]) {
    const map = mapAt(width, 8)
    for (const title of ['Coder', 'Reviewer', 'Converter']) {
      const { hidden, ants } = cellOf(map, title)
      if (hidden.length < 2) continue
      for (const kind of ['wait', 'beam']) {
        const lines = colonyLinkLines(map, hidden.slice(0, 2).map(({ name }) => ({ kind, from: ants[0].name, to: name })))
        assert.deepEqual(lines.map((line) => line.count), [2])
        checkNumbers(map, lines, `${width} px, ${title}, ${kind}`)
      }
    }
  }
})

const JOIN = 2.6 // px: a line ends 1.4 px outside its box on each axis, and a last piece under 0.5 px is not drawn
const FIT = [12, 108] // the smallest and the largest radius at Fit
const ROUTES = [...JOBS, ...'abcdefghijklmnopqrs'].slice(0, 31).map((title, i) => (i < JOBS.length ? title : `route-${title}`))
const CROWDS = [20, 40, 1, 2, 6, 3, 5, 9]
const WORDS = { en: ['Coordinator', 'live', (n) => `${n} more jobs`], 'pt-BR': ['Coordenador', 'ativos', (n) => `mais ${n} funções`] }

/** The map of `jobs` jobs whose cells have the radius `R` after the zoom factor `zoom`, and its width in px. */
function mapOf(R, zoom, jobs, language) {
  const [lead, live, others] = WORDS[language]
  const crew = (j) => Array.from({ length: CROWDS[j % CROWDS.length] }, (_, i) => ({ name: `${ROUTES[j]}-${i}`, label: `${ROUTES[j]} ${i + 1}`, tier: 'active', created_at: 1000 - i }))
  const cells = ROUTES.slice(0, Math.min(jobs, 18)).map((title, j) => ({ id: `job:${title}`, title, members: crew(j) }))
  if (jobs > 18) cells.push({ id: 'other', title: others(jobs - 18), members: Array.from({ length: jobs - 18 }, (_, k) => crew(18 + k)).flat() })
  for (const cell of cells) cell.count = `${cell.members.length}/${cell.members.length} ${live}`
  const ids = ROUTES.slice(0, jobs).map((title) => `job:${title}`)
  const fit = R / zoom
  const span = (1000 - 8) / colonyLayout(ids, 1000).fit
  const width = 8 + span * (fit <= 42.5 ? fit + 1.5 : fit + 3.5)
  const layout = colonyLayout(ids, width, zoom)
  assert.ok(Math.abs(layout.R - R) < 0.01, `${jobs} jobs at ${width} px, zoom ${zoom}: radius ${layout.R}, wanted ${R}`)
  return { map: colonyMapBoxes(layout, { hub: { title: lead, count: '64/67', members: [LEAD] }, cells }, { pixelRatio: 2 }), width }
}

/** One link of each sort: between drawn ants, to the Lead, from and to +N, inside a cell, to the farthest cell. */
function sampleLinks({ cells }) {
  const name = (cell, i) => (cell.ants[i] ?? cell.hidden.at(i - cell.ants.length) ?? cell.hidden.at(-1) ?? cell.ants.at(-1))?.name
  const [a, b, last] = [cells[0], cells[1] ?? cells[0], cells.at(-1)]
  const link = (kind, from, to) => ({ kind, from, to })
  return [
    link('wait', name(a, 0), name(b, 1)), link('wait', name(last, 0), LEAD), link('beam', LEAD, name(last, 0)), link('wait', name(last, 0), name(a, 0)),
    link('beam', name(a, 2), name(a, 0)),
    ...[17, 18, 19].flatMap((i) => [link('wait', name(b, i), name(a, i)), link('wait', name(a, i), LEAD), link('beam', LEAD, name(b, i)), link('beam', name(a, 0), name(a, i))]),
    link('wait', name(a, 18), name(a, 19)), // inside one +N: nothing
  ].filter(({ from, to }) => from && to && from !== to)
}

/** The lines that `links` must give: `kind, cells or Members -> the links it stands for`, and the boxes it joins. */
function wantedLines(map, links) {
  const wanted = new Map()
  const cellsOf = (kind, ends) => `${kind}|${ends[0].cell.id}=>${ends[1].cell.id}`
  const waits = new Map() // from one cell to another -> the different waits
  const known = links.map((link) => ({ ...link, ends: [map.places.get(link.from), map.places.get(link.to)] }))
    .filter(({ ends }) => ends[0] && ends[1] && ends[0].box !== ends[1].box) // no ant is drawn yet, or both behind one +N
  for (const { kind, from, to, ends } of known) {
    if (kind !== 'wait' || ends[0].cell === ends[1].cell) continue
    waits.set(cellsOf(kind, ends), (waits.get(cellsOf(kind, ends)) ?? new Set()).add(`${from}->${to}`))
  }
  for (const { kind, from, to, ends } of known) {
    const key = ends.every((end) => end.drawn) && !(waits.get(cellsOf(kind, ends))?.size >= 3) ? `${kind}|${from}->${to}` : cellsOf(kind, ends)
    if (!wanted.has(key)) wanted.set(key, new Map())
    wanted.get(key).set(`${from}->${to}`, ends)
  }
  return new Map([...wanted].map(([key, pairs]) => {
    const all = [...pairs.values()]
    const boxes = [0, 1].map((side) => (all[0][0].cell === all[0][1].cell || all.every((ends) => ends[side].box === all[0][side].box) ? all[0][side].box : all[0][side].cell.group))
    return [key, { count: pairs.size, boxes }]
  }))
}

/** How far a line is from a calm one: its length over the straight distance of its ends, and all its turning (degrees). */
function shapeOf({ path, length }) {
  const headings = path.slice(1).map(([x, y], i) => [x - path[i][0], y - path[i][1]]).filter(([dx, dy]) => Math.hypot(dx, dy) > 1e-6).map(([dx, dy]) => Math.atan2(dy, dx))
  const turning = headings.slice(1).reduce((sum, heading, i) => sum + Math.abs(Math.atan2(Math.sin(heading - headings[i]), Math.cos(heading - headings[i]))), 0)
  return { detour: length / Math.hypot(path.at(-1)[0] - path[0][0], path.at(-1)[1] - path[0][1]), turning: (turning * 180) / Math.PI }
}

/** Whether one plain curve between two boxes keeps `CLEAR` px to every text, from where it leaves the one to the other. */
function plainCurve([a, b], texts) {
  const [[ax, ay], [bx, by]] = [a, b].map((box) => [(box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2])
  for (let bend = -0.8; bend <= 0.81; bend += 0.05) {
    const [cx, cy] = [(ax + bx) / 2 - (by - ay) * bend, (ay + by) / 2 + (bx - ax) * bend]
    const path = Array.from({ length: 81 }, (_, i) => i / 80).map((u) => [(1 - u) ** 2 * ax + 2 * (1 - u) * u * cx + u * u * bx, (1 - u) ** 2 * ay + 2 * (1 - u) * u * cy + u * u * by])
    const outside = path.filter((point) => !within(a, point) && !within(b, point))
    if (outside.length > 1 && !outside.some((point) => texts.some((box) => near(box, point) < CLEAR))) return true
  }
  return false
}
const DETOUR = 1.45 // the length of the roundest plain curve over the distance of its ends
const TURNING = 120 // degrees, of the same curve

// Every radius from 12 to 324 px in steps of 1 px, in both languages. The job counts 1 to 31 and the zoom steps
// that reach a radius are spread over the radii, not multiplied: each of them is visited, which the end asserts.
test('at every radius, for 1 to 31 jobs in both languages and at every zoom step, lines join their boxes, count right, cross no text and are plain curves', (t) => {
  const seen = { jobs: { en: new Set(), 'pt-BR': new Set() }, zooms: new Set() }
  let [drawn, crossing, joined, left, joinedInPane, leftInPane, waitsInPane, leftWaits, under, around] = Array(10).fill(0)
  const shapes = []
  for (let R = FIT[0]; R <= 3 * FIT[1]; R += 1) {
    const steps = [['1', 1], ['1.6', 1.6], ['2.56', 2.56], ['4.096', 4.096], ['6.5536', 6.5536], ['ceiling', 3]].filter(([step, zoom]) => {
      const fit = R / zoom
      return fit >= FIT[0] && fit <= FIT[1] && (step === 'ceiling' ? R >= FIT[1] : R <= Math.max(FIT[1], 3 * fit))
    })
    for (const [k, language] of ['en', 'pt-BR'].entries()) {
      const jobs = 1 + ((R + 14 * k) % 31)
      const [step, zoom] = steps[(Math.floor(R / 2) + k) % steps.length]
      const { map, width } = mapOf(R, zoom, jobs, language)
      const at = `radius ${R}, ${jobs} jobs, zoom ${step}, ${language}`
      seen.jobs[language].add(jobs)
      seen.zooms.add(step)
      const links = sampleLinks(map)
      const lines = colonyLinkLines(map, links)
      const wanted = wantedLines(map, links)
      assert.deepEqual(lines.map((line) => [line.key, line.count]).sort(), [...wanted].map(([key, { count }]) => [key, count]).sort(), at)
      for (const line of lines) {
        drawn += 1
        for (const [box, point] of wanted.get(line.key).boxes.map((box, side) => [box, side ? line.end : line.start])) {
          assert.ok(near(box, point) <= JOIN && !within(box, point), `${at}, ${line.key}: ${near(box, point).toFixed(1)} px from the box it joins`)
        }
        const { from, to } = line.links[0]
        const texts = textsFor(map, from, to)
        const { boxes } = wanted.get(line.key)
        const crowd = [map.hub, ...map.cells].flatMap((cell) => cell.ants.map((ant) => ant.box)).filter((box) => !boxes.some((end) => overlaps(end, box)))
        if (dense(line).some((point) => crowd.some((box) => within(box, point)))) under += 1
        const shape = { ...shapeOf(line), at: `${at}, ${line.key}` }
        if (line.curves.length > 1 || shape.detour > DETOUR || shape.turning > TURNING) {
          around += 1
          shape.plain = plainCurve(boxes, [...texts, ...namesFor(map, from, to)])
        } else if (line.length > 1e-6) {
          const [a, b] = boxes.map((box) => [(box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2])
          const ahead = ([x, y], from, to) => (x - from[0]) * (to[0] - from[0]) + (y - from[1]) * (to[1] - from[1])
          assert.ok(ahead(line.start, a, b) > 0 && ahead(line.end, b, a) > 0, `${at}, ${line.key}: leaves or arrives on the far side`)
        }
        // Under a radius of 35.5 px an ant can stand for the hidden Members of its own cell: that line is a point.
        if (line.length > 1e-6) shapes.push(shape)
        if (!dense(line).some((point) => texts.some((box) => within(box, point)))) continue
        crossing += 1
        assert.ok(!freeWay(map, from, to), `${at}, ${line.key}: crosses a text although there is a free way`)
      }
      const [all, without, waits, waitsWithout] = checkNumbers(map, lines, at)
      joined += all
      left += without
      if (width >= 330) [joinedInPane, leftInPane, waitsInPane, leftWaits] = [joinedInPane + all, leftInPane + without, waitsInPane + waits, leftWaits + waitsWithout]
    }
  }
  t.diagnostic(`${drawn} lines, ${crossing} cross a text because there is no free way`)
  t.diagnostic(`numbers left out: ${leftInPane} of ${joinedInPane} in the supported pane (a stage of 330 px or more), ${left} of ${joined} in all`)
  t.diagnostic(`of three or more waits: ${leftWaits} of ${waitsInPane} in the supported pane`)
  const share = (test) => `${shapes.filter(test).length} of ${shapes.length}`
  const most = (key) => shapes.reduce((top, shape) => (shape[key] > top[key] ? shape : top))
  t.diagnostic(`length over distance: worst ${most('detour').detour.toFixed(2)} (${most('detour').at}), above 1.3: ${share(({ detour }) => detour > 1.3)}`)
  t.diagnostic(`turning: worst ${most('turning').turning.toFixed(0)} degrees (${most('turning').at}), above 120: ${share(({ turning }) => turning > 120)}`)
  t.diagnostic(`${under} lines pass under an ant; ${around} go around, ${shapes.filter(({ plain }) => plain).length} of them although a plain curve crosses no text`)
  assert.deepEqual(shapes.filter(({ plain }) => plain).map(({ at }) => at).slice(0, 5), [], 'a way around although a plain curve crosses no text')
  assert.deepEqual([seen.jobs.en.size, seen.jobs['pt-BR'].size, [...seen.zooms].sort()], [31, 31, ['1', '1.6', '2.56', '4.096', '6.5536', 'ceiling']])
})

test('the number of a joined line stands on its line and covers no title, count, ant or +N', () => {
  for (const width of [350, 460, 690]) {
    const map = mapAt(width)
    const lines = colonyLinkLines(map, [
      ...[8, 9, 10].flatMap((i) => [wait(`Coder-${i}`, `Reviewer-${i}`), wait(`Reviewer-${i}`, LEAD), wait(`Reviewer-${i}`, `Coder-${i}`), wait(`Coder-${i}`, LEAD)]),
    ])
    assert.equal(lines.length, 4)
    const solid = [...textsOf(map), ...[map.hub, ...map.cells].flatMap((cell) => [...cell.ants.map((ant) => ant.box), ...(cell.more ? [cell.more.box] : [])])]
    for (const { label, key, ...line } of lines) {
      const centre = [(label.box.x1 + label.box.x2) / 2, (label.box.y1 + label.box.y2) / 2]
      assert.ok(points(line, 200).some(([x, y]) => Math.hypot(x - centre[0], y - centre[1]) < 2), `${width} px ${key}: off its line`)
      for (const box of solid) {
        const depth = Math.min(Math.min(box.x2, label.box.x2) - Math.max(box.x1, label.box.x1), Math.min(box.y2, label.box.y2) - Math.max(box.y1, label.box.y1))
        assert.ok(depth <= 0, `${width} px ${key}: the number covers something by ${depth.toFixed(1)} px`)
      }
    }
  }
})
