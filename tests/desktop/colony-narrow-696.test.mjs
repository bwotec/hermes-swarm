// The Colony in a narrow pane: the number of a joined line keeps clear of the titles, and a long state leaves room for the
// task on the card. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, cleanup, click, member } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const { colonyLayout, colonyLinkLines, colonyMapBoxes } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const LEAD = 'coordinator'
const TEAM = [['Coder', 8], ['Security', 1], ['Frontend', 3], ['QA', 2], ['Reviewer', 3], ['Researcher', 2], ['Writer', 1]]

test('the number of a joined line is 2 px or more from every title and count', (t) => {
  const cells = TEAM.map(([title, n]) => ({ id: `job:${title}`, title, count: `0/${n}`, members: Array.from({ length: n }, (_, i) => ({ name: `${title}-${i}`, label: `${title} ${i + 1}`, tier: 'active', created_at: 1000 - i })) }))
  let [numbers, least] = [0, Infinity]
  for (const title of ['Coordinator', 'Coordenador']) for (let width = 330; width <= 760; width += 2) {
    const map = colonyMapBoxes(colonyLayout(cells.map((cell) => cell.id), width), { hub: { title, count: '4/20', members: [LEAD] }, cells }, { pixelRatio: 2 })
    const texts = [map.hub, ...map.cells].flatMap((cell) => [cell.title, cell.count]).filter(Boolean)
    for (const [title, n] of TEAM) {
      const hidden = Array.from({ length: n }, (_, i) => `${title}-${i}`).filter((name) => !map.places.get(name).drawn)
      if (hidden.length < 2) continue
      const [line] = colonyLinkLines(map, hidden.slice(0, 2).map((from) => ({ kind: 'wait', from, to: LEAD })))
      if (!line.label) continue
      numbers += 1
      const box = line.label.box
      for (const text of texts) least = Math.min(least, Math.max(box.x1 - text.box.x2, text.box.x1 - box.x2, box.y1 - text.box.y2, text.box.y1 - box.y2))
    }
  }
  t.diagnostic(`${numbers} numbers, the nearest ${least.toFixed(2)} px from a text`)
  assert.ok(numbers >= 100, `${numbers} numbers`)
  assert.ok(least >= 2, `${least.toFixed(2)} px`)
})

test('beside a long state the task has a line of its own on the card, and a short state changes nothing', async () => {
  const stopped = { option_hint: 'code', run_state: 'stopped', status: 'idle', state: 'must_act', state_reason: 'stopped_without_done' }
  const { pane } = await openGraph({
    members: [member(LEAD, { role: 'coordinator' }), member('code-1', { option_hint: 'code', state: 'working' }), member('code-2', stopped), member('code-3', { option_hint: 'code', run_state: 'stopped', status: 'done', state: 'accepted', verdict: { kind: 'accepted', seq: 25, by: ['x'], pending: [] } })],
    plan: { goal: 'Ship', threads: [{ title: 'Shop', tasks: [{ title: 'Write the parser', owner: 'code-1' }, { title: 'Fix the time zone', owner: 'code-2' }] }] },
  }, cleanups, { width: 360 })
  await click(req(pane, '[data-colony-cell-btn="job:Coder"]'))
  const stylesOf = (name) => {
    const row = req(pane, `[data-colony-card-row="${name}"]`)
    const [state, top] = [row.lastElementChild.style, req(row, '[data-colony-card-handle]').parentElement.style]
    return { state: [state.maxWidth, state.whiteSpace], top: top.flexWrap }
  }
  assert.deepEqual(stylesOf('code-2'), { state: ['45%', ''], top: 'wrap' })
  for (const name of ['code-1', 'code-3']) assert.deepEqual(stylesOf(name), { state: ['', 'nowrap'], top: '' }, name)
})
