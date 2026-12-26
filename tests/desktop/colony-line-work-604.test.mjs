// How much work the search for the Colony lines is, counted and not timed: how often it looks at a box or at the
// centre of a cell. The counters sit on the map that the test hands over, so the plugin has nothing to switch on.
// The limits are a little above the present counts. Before #604 the counts were 19,630, 459,896 and 38,378,123.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const { colonyLayout, colonyLinkLines, colonyMapBoxes } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const LEAD = 'coordinator'
const wait = (from, to) => ({ kind: 'wait', from, to })
const crew = (title, n) => ({ id: `job:${title}`, title, count: `${n - 1}/${n}`, members: Array.from({ length: n }, (_, i) => ({ name: `${title}-${i + 1}`, label: `${title} ${i + 1}`, tier: 'active', created_at: i })) })
const mapOf = (cells, width) =>
  colonyMapBoxes(colonyLayout(cells.map((cell) => cell.id), width), { hub: { title: 'Coordinator', count: '33/46', members: [LEAD] }, cells }, { pixelRatio: 2 })

/** The lines of `links`, and how often the search read the left edge of a box or the place of a cell. */
function countWork(map, links) {
  let looks = 0
  const count = (object, key) => {
    const value = object[key]
    Object.defineProperty(object, key, { enumerable: true, configurable: true, get: () => { looks += 1; return value } })
  }
  const boxes = new Set()
  for (const cell of [map.hub, ...map.cells]) {
    for (const box of [cell.title?.box, cell.count?.box, cell.more?.box, ...cell.ants.flatMap((ant) => [ant.box, ant.mark, ant.label?.box])]) if (box) boxes.add(box)
    count(cell.centre, 0)
  }
  for (const box of boxes) count(box, 'x1')
  const lines = colonyLinkLines(map, links)
  return { lines, looks }
}

test('the lines of 46 Members with 24 waits need few looks at the boxes of the map', (t) => {
  const cells = [['Coder', 16], ['Reviewer', 14], ['QA', 5], ['Frontend', 4], ['Designer', 1], ['Auditor', 2], ['Scout', 2], ['Debugger', 2]].map(([title, n]) => crew(title, n))
  const links = [
    ...['Coder-2', 'Coder-3', 'Coder-4', 'Coder-5', 'Coder-6', 'Coder-7', 'Coder-8', 'QA-2'].flatMap((from) => [12, 13, 14].map((i) => wait(from, `Reviewer-${i}`))),
    { kind: 'beam', from: 'Reviewer-1', to: 'Coder-1' }, { kind: 'beam', from: 'Reviewer-1', to: 'Frontend-1' },
  ]
  for (const [width, most] of [[490, 5_000], [1070, 65_000]]) {
    const { lines, looks } = countWork(mapOf(cells, width), links)
    t.diagnostic(`${width} px: ${lines.length} lines, ${looks} looks`)
    assert.ok(looks <= most, `${width} px: ${looks} looks, at most ${most}`)
  }
})

test('120 lines between 18 jobs need few looks at the boxes of the map', (t) => {
  const jobs = Array.from({ length: 18 }, (_, j) => crew(`Job${j}`, [20, 40, 1, 2, 6, 3, 5, 9][j % 8]))
  // The newest Member of a cell is drawn, whatever its size.
  const first = ({ id, members }) => `${id.slice(4)}-${members.length}`
  const links = [...jobs.flatMap((from) => jobs.filter((to, j) => j % 3 === 0 && to !== from).map((to) => wait(first(from), first(to)))), ...jobs.map((from) => wait(first(from), LEAD))]
  assert.equal(links.length, 120)
  const { lines, looks } = countWork(mapOf(jobs, 1070), links)
  t.diagnostic(`${lines.length} lines, ${looks} looks`)
  assert.equal(lines.length, 120)
  assert.ok(looks <= 5_200_000, `${looks} looks, at most 5200000`)
})
