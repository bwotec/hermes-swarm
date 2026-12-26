// Three or more waits from one cell of the Colony to another are one line with their number, also when every
// ant is drawn. The first tests ask the layout engine (no DOM), the last ones the mounted pane.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, button, cleanup, click, member, memberRow, settle, textOf } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const { colonyLayout, colonyLinkLines, colonyMapBoxes } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const LEAD = 'coordinator'
const TEAM = [['Coder', 16], ['Reviewer', 14], ['QA', 5], ['Frontend', 4], ['Designer', 3], ['Auditor', 2], ['Debugger', 1]]

/** A map of the cells `team` at `width`. At most the first five Members of a cell are drawn, the others are behind `+N`. */
function mapAt(width, zoom = 1, team = TEAM) {
  const cells = team.map(([title, n]) => ({
    id: `job:${title}`,
    title,
    count: `${n}/${n} live`,
    members: Array.from({ length: n }, (_, i) => ({ name: `${title}-${i}`, label: `${title} ${i + 1}`, tier: 'active', created_at: 1000 - i })),
  }))
  const layout = colonyLayout(cells.map((cell) => cell.id), width, zoom)
  return colonyMapBoxes(layout, { hub: { title: 'Coordinator', count: '33/46', members: [LEAD] }, cells }, { pixelRatio: 2 })
}
const cellOf = (map, title) => map.cells.find((cell) => cell.id === `job:${title}`)
const isDrawn = (map, name) => map.places.get(name).drawn
const link = (kind) => (from, to) => ({ kind, from, to })
const [wait, beam] = [link('wait'), link('beam')]
const keysOf = (lines) => lines.map((line) => [line.key, line.count])
const near = (box, [x, y]) => Math.hypot(Math.max(box.x1 - x, 0, x - box.x2), Math.max(box.y1 - y, 0, y - box.y2))

test('two waits between two cells stay two lines, three become one with their number', () => {
  const map = mapAt(490)
  const waits = [wait('QA-0', 'Frontend-0'), wait('QA-1', 'Frontend-1'), wait('QA-1', 'Frontend-2')]
  for (const { from, to } of waits) assert.ok(isDrawn(map, from) && isDrawn(map, to))
  assert.deepEqual(keysOf(colonyLinkLines(map, waits.slice(0, 2))), [['wait|QA-0->Frontend-0', 1], ['wait|QA-1->Frontend-1', 1]])
  // The same wait twice is one wait.
  assert.deepEqual(colonyLinkLines(map, [...waits.slice(0, 2), ...waits.slice(0, 2)]).map((line) => line.count), [1, 1])

  const lines = colonyLinkLines(map, waits)
  assert.deepEqual(keysOf(lines), [['wait|job:QA=>job:Frontend', 3]])
  assert.equal(lines[0].label.text, '3')
  assert.deepEqual(lines[0].links, waits)
  assert.ok(near(cellOf(map, 'QA').group, lines[0].start) <= 2.6 && near(cellOf(map, 'Frontend').group, lines[0].end) <= 2.6, 'from the one group to the other')
})

test('a joined line ends at the ant that all its waits share, and a single wait beside it keeps its own line', () => {
  const map = mapAt(490)
  const lines = colonyLinkLines(map, [...[0, 1, 2].map((i) => wait(`QA-${i}`, 'Frontend-1')), wait('QA-0', 'Auditor-0')])
  assert.deepEqual(keysOf(lines), [['wait|job:QA=>job:Frontend', 3], ['wait|QA-0->Auditor-0', 1]])
  assert.ok(near(map.places.get('Frontend-1').box, lines[0].end) <= 2.6)
})

test('waits of drawn and of hidden Members count together', () => {
  const map = mapAt(490)
  assert.deepEqual([isDrawn(map, 'Coder-0'), isDrawn(map, 'Coder-14'), isDrawn(map, 'Coder-15')], [true, false, false])
  const [shown, hidden, more] = [wait('Coder-0', 'Reviewer-0'), wait('Coder-14', 'Reviewer-0'), wait('Coder-15', 'Reviewer-1')]
  assert.deepEqual(keysOf(colonyLinkLines(map, [shown, hidden])), [['wait|Coder-0->Reviewer-0', 1], ['wait|job:Coder=>job:Reviewer', 1]])
  assert.deepEqual(keysOf(colonyLinkLines(map, [shown, hidden, more])), [['wait|job:Coder=>job:Reviewer', 3]])
})

test('the cell of the Coordinator counts as a cell, in both directions', () => {
  const map = mapAt(490)
  const [asks, answers] = [[0, 1, 2].map((i) => wait(`QA-${i}`, LEAD)), [0, 1, 2].map((i) => wait(LEAD, `Frontend-${i}`))]
  const lines = colonyLinkLines(map, [...asks, ...answers])
  assert.deepEqual(keysOf(lines), [['wait|job:QA=>hub', 3], ['wait|hub=>job:Frontend', 3]])
  assert.ok(near(map.hub.ants[0].box, lines[0].end) <= 2.6 && near(map.hub.ants[0].box, lines[1].start) <= 2.6)
  assert.deepEqual(colonyLinkLines(map, [...asks.slice(1), ...answers.slice(1)]).map((line) => line.count), [1, 1, 1, 1])
})

test('the two directions between two cells are counted apart', () => {
  const map = mapAt(490)
  const back = [wait('Frontend-0', 'QA-0'), wait('Frontend-1', 'QA-1')]
  const lines = colonyLinkLines(map, [...[0, 1, 2].map((i) => wait(`QA-${i}`, `Frontend-${i}`)), ...back])
  assert.deepEqual(keysOf(lines), [['wait|job:QA=>job:Frontend', 3], ['wait|Frontend-0->QA-0', 1], ['wait|Frontend-1->QA-1', 1]])
})

test('waits inside one cell and messages keep a line for each pair of drawn ants, and messages do not count as waits', () => {
  const map = mapAt(490)
  const ones = (lines) => lines.every((line) => line.count === 1 && line.label === null)
  const inside = colonyLinkLines(map, [1, 2, 3, 4].map((i) => wait(`QA-${i}`, 'QA-0')))
  assert.ok(inside.length === 4 && ones(inside))
  const messages = [0, 1, 2, 3].map((i) => beam('QA-0', `Frontend-${i}`))
  const mixed = colonyLinkLines(map, [...messages, wait('QA-0', 'Frontend-0'), wait('QA-0', 'Frontend-1')])
  assert.ok(mixed.length === 6 && ones(mixed))
})

test('the counts of the lines add up to the waits', () => {
  for (const width of [330, 360, 490, 720, 1100]) {
    const map = mapAt(width)
    const names = [LEAD, ...TEAM.flatMap(([title, n]) => Array.from({ length: n }, (_, i) => `${title}-${i}`))]
    // A wait inside one `+N` has no line, as before.
    const waits = names.flatMap((from, i) => [1, 2, 7, 19].map((step) => wait(from, names[(i * 3 + step) % names.length]))).filter(({ from, to }) => map.places.get(from).box !== map.places.get(to).box)
    const lines = colonyLinkLines(map, waits)
    assert.equal(lines.reduce((sum, line) => sum + line.count, 0), new Set(waits.map(({ from, to }) => `${from}->${to}`)).size, `${width} px`)
    const pairs = lines.filter((line) => line.links.length === 1).map(({ links: [{ from, to }] }) => [from, to].map((name) => map.places.get(name).cell.id)).filter(([from, to]) => from !== to).map(String)
    for (const pair of pairs) assert.ok(pairs.filter((other) => other === pair).length < 3, `${width} px: three lines ${pair}`)
  }
})

test('a joined line of waits crosses no title, count, name or +N, and its number covers nothing', (t) => {
  const overlaps = (a, b) => Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > 1e-6 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 1e-6
  const inside = (box, [x, y]) => x > box.x1 && x < box.x2 && y > box.y1 && y < box.y2
  const crossing = []
  const left = []
  let joined = 0
  const check = (map, links, at) => {
    const cells = [map.hub, ...map.cells]
    const texts = cells.flatMap((cell) => [cell.title?.box, cell.count?.box, cell.more?.box, ...cell.ants.map((ant) => ant.label?.box)]).filter(Boolean)
    const drawn = [...texts, ...cells.flatMap((cell) => cell.ants.flatMap((ant) => [ant.box, ant.mark]))]
    for (const line of colonyLinkLines(map, links)) {
      if (line.kind !== 'wait' || line.count < 3) continue
      joined += 1
      const points = Array.from({ length: 241 }, (_, i) => line.pointAt(i / 240))
      if (points.some((point) => texts.some((box) => inside(box, point)))) crossing.push(`${at}: ${line.key}`)
      if (!line.label) left.push(`${at}: ${line.key}`)
      else assert.equal(drawn.some((box) => overlaps(line.label.box, box)), false, `${at}: the number of ${line.key} covers something`)
    }
  }
  for (const zoom of [1, 1.6, 2.56]) {
    for (let width = 330; width <= 1100; width += 35) {
      const map = mapAt(width, zoom)
      const at = `${width} px, zoom ${zoom}`
      const cells = [[LEAD], ...TEAM.map(([title, n]) => Array.from({ length: n }, (_, i) => `${title}-${i}`))]
      const three = (from, to) => [0, 1, 2].map((i) => wait(from[i % from.length], to[Math.floor(i / from.length) % to.length]))
      const pairs = cells.flatMap((from) => cells.filter((to) => to !== from && from.length * to.length >= 3).map((to) => three(from, to)))
      for (const links of pairs) check(map, links, at)
      // Many at once, beside a last post: Coder and QA on Reviewer, Reviewer and Frontend on the Lead, QA on Coder.
      const [lead, coder, reviewer, qa, frontend] = cells
      check(map, [...coder.slice(1, 8).flatMap((from) => reviewer.slice(-3).map((to) => wait(from, to))), ...three(qa, reviewer), ...three(reviewer, lead), ...three(frontend, lead), ...three(qa, coder), beam(reviewer[0], coder[0]), beam(reviewer[0], frontend[0])], `${at}, all`)
    }
  }
  t.diagnostic(`${joined} joined lines of waits on a stage of 330 px or more: ${left.length} without their number, ${crossing.length} cross a text`)
  t.diagnostic([...left.slice(0, 20), ...crossing.slice(0, 20)].join('; '))
  assert.ok(joined > 3000, `${joined} joined lines`)
  assert.deepEqual(crossing, [])
  assert.ok(left.length <= 0.03 * joined, `${left.length} of ${joined} without their number`)
})

const T = 1_800_000_000
const waiting = (name, waitingOn, extra) => member(name, { created_at: T, run_state: 'stopped', status: 'review', state: 'waiting', waiting_on: waitingOn, ...extra })
const working = (name, extra) => member(name, { created_at: T, state: 'working', ...extra })

test('the pane draws three waits of drawn ants as one line with the number 3, and the Members tab names each', async () => {
  const reviewers = ['rev-1', 'rev-2']
  const roster = (last) => [
    member(LEAD, { role: 'coordinator', status: 'idle' }),
    waiting('coder-1', reviewers, { option_hint: 'code' }),
    last,
    ...reviewers.map((name) => working(name, { option_hint: 'review' })),
  ]
  const { env, pane } = await openGraph({ members: roster(working('coder-2', { option_hint: 'code' })) }, cleanups, { width: 490 })
  const links = () => [...pane.querySelectorAll('[data-waiting-link]')].map((el) => [el.getAttribute('data-waiting-link'), el.getAttribute('data-link-count')])
  const numbers = () => [...pane.querySelectorAll('[data-colony-line-count]')].map((el) => [el.getAttribute('data-colony-line-count'), textOf(el)])
  assert.deepEqual([links(), numbers()], [[['coder-1->rev-1', '1'], ['coder-1->rev-2', '1']], []])

  env.backend.setMembers('sw1', roster(waiting('coder-2', ['rev-2'], { option_hint: 'code' })))
  await act(async () => env.liveIntervals().find((timer) => timer.ms !== 250).fn())
  await settle()
  assert.equal(pane.querySelectorAll('[data-colony-ant]').length, 5, 'every ant is drawn')
  assert.deepEqual([links(), numbers()], [[['job:Coder=>job:Reviewer', '3']], [['job:Coder=>job:Reviewer', '3']]])

  await click(req(pane, '[data-tab="members"]'))
  assert.match(textOf(memberRow(pane, 'coder-1')), /@rev-1, @rev-2/)
  assert.match(textOf(memberRow(pane, 'coder-2')), /@rev-2/)
})
