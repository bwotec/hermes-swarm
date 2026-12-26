// The Graph by task: the checkbox, the cells of the Colony and the grounds of Mentions. Never pass a DOM node, document
// or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, openPane, PLUGIN_PATH, settle, setup, showRetired, textOf } from './harness.mjs'
import { LEAD, large, lead, person, small } from './graph-tasks.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const has = (root, sel) => root.querySelector(sel) !== null
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))
const box = (pane) => req(pane, '[data-graph-by-task] input')
const cells = (pane) => all(pane, '[data-colony-cell]', 'data-colony-cell')
const nodes = (pane) => all(pane, '[data-mentions-node]', 'data-mentions-node')
const show = (pane, view) => click(req(pane, `[data-graph-view="${view}"]`))
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((timer) => timer.ms > 1000).fn() }); await settle() }

async function openGraph(swarm = small(), { language = 'en', ...options } = {}) {
  // Without a choice the Graph stands by job; these tests look at the one by task.
  const env = await setup({ storage: { 'graph.byTask': true }, ...options, language, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  return { env, pane }
}

test('the checkbox is off by default, stands beside the two views and has its words in both languages', async () => {
  for (const [language, words] of [['en', 'Group by task'], ['pt-BR', 'Agrupar por tarefa']]) {
    const { pane } = await openGraph(small(), { language, storage: {} })
    assert.equal(box(pane).type, 'checkbox')
    assert.equal(box(pane).checked, false)
    assert.equal(textOf(req(pane, 'label[data-graph-by-task]')), words)
    assert.ok(req(pane, '[data-graph-view="colony"]').parentElement.parentElement.contains(box(pane)), 'in the line of the two views')
    await cleanup()
  }
})

test('without a choice on this computer both views stand by job, live and in Replay, and a stored one counts for every Swarm', async () => {
  for (const stored of [null, false, true]) {
    const env = await setup({ storage: stored === null ? {} : { 'graph.byTask': stored }, swarms: ['sw1', 'sw2'].map((id) => ({ id, title: id, ...small() })) })
    cleanups.push(() => env.unload())
    const pane = await openPane(env)
    for (const id of ['sw1', 'sw2']) {
      await click(req(pane, `[data-swarm-row="${id}"]`))
      await env.tick()
      await click(req(pane, '[data-tab="graph"]'))
      for (const at of ['live', 'back']) {
        await click(req(pane, `[data-replay-control="${at}"]`))
        await show(pane, 'colony')
        assert.deepEqual([box(pane).checked, cells(pane).includes('job:Coder'), cells(pane).includes('task:coder-1')], [stored === true, stored !== true, stored === true], `${stored} ${id} ${at}`)
        await show(pane, 'mentions')
        assert.deepEqual([box(pane).checked, has(pane, '[data-mentions-task]')], [stored === true, stored === true], `${stored} ${id} ${at}`)
      }
      await click([...pane.querySelectorAll('button')].find((el) => textOf(el) === 'Swarms'))
    }
    assert.equal(env.ctx.storage.get('graph.byTask', null), stored, 'a look stores nothing')
    await cleanup()
  }
})

test('without the mark the Colony has a cell for each job, and the mark brings the cells by task back', async () => {
  const { pane } = await openGraph()
  assert.deepEqual(cells(pane).filter((id) => id.startsWith('job:')), [])
  assert.ok(cells(pane).includes('task:coder-1'))
  await click(box(pane))
  assert.equal(box(pane).checked, false)
  assert.deepEqual(cells(pane), ['hub', 'job:Coder', 'job:Reviewer', 'job:Researcher'])
  await click(box(pane))
  assert.ok(cells(pane).includes('task:coder-1'))
})

test('the choice holds for both views, for each Swarm and after a reload', async () => {
  const { env, pane } = await openGraph()
  await click(box(pane))
  await show(pane, 'mentions')
  assert.equal(box(pane).checked, false)
  assert.equal(has(pane, '[data-mentions-task]'), false)
  assert.equal(env.ctx.storage.get('graph.byTask', null), false)

  await cleanup()
  const again = await openGraph(small(), { storage: { 'graph.byTask': false } })
  assert.equal(box(again.pane).checked, false)
  assert.ok(cells(again.pane).includes('job:Coder'))
})

test('a stored value that is no choice counts as none', async () => {
  const { pane } = await openGraph(small(), { storage: { 'graph.byTask': 'yes' } })
  assert.equal(box(pane).checked, false)
})

test('a Swarm without two Groups of several Members has no checkbox and the cells by job', async () => {
  const one = small()
  one.member_groups = one.member_groups.slice(0, 1)
  for (const swarm of [one, { ...small(), member_groups: undefined }, { ...small(), member_groups: [{ title: 'A', members: ['coder-1'] }, { title: 'B', members: ['coder-2'] }, { title: 'C', members: ['rev-1', 'rev-2'] }] }]) {
    const { pane } = await openGraph(swarm)
    assert.equal(has(pane, '[data-graph-by-task]'), false)
    assert.ok(cells(pane).includes('job:Coder'))
    await cleanup()
  }
})

test('the checkbox and the cells by task appear with the second Group of several Members', async () => {
  const swarm = small()
  const { env, pane } = await openGraph({ ...swarm, member_groups: swarm.member_groups.slice(0, 1) })
  assert.equal(has(pane, '[data-graph-by-task]'), false)
  env.backend.swarm('sw1').member_groups = swarm.member_groups
  env.backend.addPost('sw1', { author: LEAD, text: '@coder-2 go on' })
  await poll(env)
  assert.equal(box(pane).checked, true)
  assert.ok(cells(pane).includes('task:coder-2'))
})

const cellBtn = (pane, id) => req(pane, `[data-colony-cell-btn="${id}"]`)
const antsIn = (pane, id) => [...pane.querySelectorAll(`[data-colony-ant-cell="${id}"]`)].map((el) => el.getAttribute('data-colony-ant')).sort()
const focused = () => { const el = document.activeElement; return ['data-colony-cell-btn', 'data-colony-card-row', 'data-task-row', 'data-mentions-node', 'data-mentions-task-btn'].map((name) => el?.getAttribute(name)).find(Boolean) ?? el?.type ?? null }

test('each Group has one cell with its title and state, its working Members by name, and the retired behind +N', async () => {
  const { pane } = await openGraph()
  await showRetired(pane)
  assert.deepEqual(cells(pane), ['task:coder-1', 'task:coder-2', 'tasks:none', 'task:coder-3', 'hub'])
  assert.deepEqual(antsIn(pane, 'task:coder-1'), ['coder-1', 'rev-1'])
  assert.equal(textOf(req(pane, '[data-colony-label="task:coder-1"] [data-colony-overflow]')), '+1')
  assert.match(req(pane, '[data-colony-overflow-tip="task:coder-1"]').title, /@rev-2 · Retired/)
  assert.deepEqual(antsIn(pane, 'tasks:none'), ['scout-1'])
  assert.deepEqual(antsIn(pane, 'task:coder-3'), [])
  assert.equal(textOf(cellBtn(pane, 'task:coder-1')), 'Read the new format (2 running · 1 retired)')
  assert.equal(textOf(cellBtn(pane, 'task:coder-2')), 'Undo a change (1 blocked · 1 running)')
  assert.equal(textOf(cellBtn(pane, 'task:coder-3')), 'The old reader (2 done)')
  assert.equal(req(pane, '[data-colony-cell="task:coder-2"]').getAttribute('data-colony-tint'), 'must_act')
})

test('a finished Group opens with its card, stays open beside another one, and folds when the card is closed', async () => {
  const { pane } = await openGraph()
  assert.equal(cellBtn(pane, 'task:coder-3').getAttribute('aria-expanded'), 'false')
  cellBtn(pane, 'task:coder-3').focus()
  await click(cellBtn(pane, 'task:coder-3'))
  assert.deepEqual(antsIn(pane, 'task:coder-3'), ['coder-3', 'rev-4'])
  assert.equal(req(pane, '[data-colony-card]').getAttribute('data-colony-card'), 'task:coder-3')
  assert.equal(focused(), 'task:coder-3')
  await click(cellBtn(pane, 'task:coder-1'))
  assert.deepEqual(antsIn(pane, 'task:coder-3'), ['coder-3', 'rev-4'])
  await click(cellBtn(pane, 'task:coder-3'))
  await click(req(pane, '[data-colony-card] button[title="Close details"]'))
  assert.equal(has(pane, '[data-colony-card]'), false)
  assert.deepEqual(antsIn(pane, 'task:coder-3'), [])
  assert.equal(focused(), 'task:coder-3')
})

test('the four newest finished Groups have a cell each, and the older ones share one that opens to a list', async () => {
  const { pane } = await openGraph(large(2, 7))
  assert.deepEqual(cells(pane), ['task:coder-8', 'task:coder-9', 'task:coder-7', 'task:coder-6', 'task:coder-5', 'task:coder-4', 'tasks:older', 'hub'])
  assert.equal(textOf(cellBtn(pane, 'tasks:older')), '3 older Groups (12 Members)')
  await click(cellBtn(pane, 'tasks:older'))
  assert.deepEqual(all(pane, '[data-task-row]', 'data-task-row'), ['coder-3', 'coder-2', 'coder-1'])
  assert.equal(textOf(req(pane, '[data-task-row="coder-2"]')), 'Piece of work 2 4 done')

  req(pane, '[data-task-row="coder-2"]').focus()
  await click(req(pane, '[data-task-row="coder-2"]'))
  assert.equal(req(pane, '[data-colony-card]').getAttribute('data-colony-card'), 'task:coder-2')
  assert.equal(focused(), 'coder-2')
  assert.equal(textOf(cellBtn(pane, 'tasks:older')), '2 older Groups (8 Members)')
  await click(req(pane, '[data-colony-card] button[title="Close details"]'))
  assert.equal(textOf(cellBtn(pane, 'tasks:older')), '3 older Groups (12 Members)')
  assert.equal(focused(), 'tasks:older')
})

test('the title of an older Group is text: a drag over it opens nothing, and a plain click opens the Group', async () => {
  const { pane } = await openGraph(large(2, 7))
  await click(cellBtn(pane, 'tasks:older'))
  const title = req(pane, '[data-task-row="coder-2"]').firstChild
  const mouse = (type, clientX) => act(async () => {
    title.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 10, detail: 1 }))
  })
  assert.equal(title.parentElement.matches('[data-selectable-text]'), true)
  await mouse('pointerdown', 10)
  await mouse('click', 60)
  assert.equal(has(pane, '[data-colony-card="task:coder-2"]'), false)
  await mouse('pointerdown', 10)
  await mouse('click', 10)
  assert.equal(has(pane, '[data-colony-card="task:coder-2"]'), true)
})

test('changing the checkbox keeps the focus on it, and the open card on its Member and back', async () => {
  const { pane } = await openGraph()
  await click(cellBtn(pane, 'task:coder-2'))
  box(pane).focus()
  await click(box(pane))
  assert.equal(req(pane, '[data-colony-card]').getAttribute('data-colony-card'), 'job:Coder')
  assert.equal(focused(), 'checkbox')
  await click(box(pane))
  assert.equal(req(pane, '[data-colony-card]').getAttribute('data-colony-card'), 'task:coder-2')
  assert.equal(focused(), 'checkbox')
})

test('a Group of more Members than a cell draws shows its producer and who must act, and the others behind +N', async () => {
  const swarm = small()
  const more = Array.from({ length: 12 }, (_, i) => person(`rev-${i + 10}`, i === 11 ? 'blocked' : 'working'))
  swarm.members.push(...more)
  swarm.member_groups[0].members.push(...more.map((entry) => entry.name))
  const { pane } = await openGraph(swarm)
  await showRetired(pane)
  const drawn = antsIn(pane, 'task:coder-1')
  assert.equal(drawn.length, 8)
  assert.ok(drawn.includes('coder-1') && drawn.includes('rev-21'))
  assert.equal(textOf(req(pane, '[data-colony-label="task:coder-1"] [data-colony-overflow]')), '+7')
})

test('a cut title is whole in the tip of its cell, over the cell with the focus, for a screen reader and in the card', async () => {
  const title = 'Send a reminder by mail to each customer whose payment is late, in the language of the customer'
  const swarm = small()
  swarm.member_groups[0].title = title
  const { pane } = await openGraph(swarm)
  const shown = [...pane.querySelectorAll('[data-colony-label="task:coder-1"] [data-colony-title]')].map(textOf)
  assert.equal(shown.length, 2)
  assert.match(shown[1], /…$/)
  assert.ok(textOf(req(pane, '[data-colony-cell="task:coder-1"] title')).startsWith(title))
  assert.ok(textOf(cellBtn(pane, 'task:coder-1')).startsWith(title))
  await act(async () => cellBtn(pane, 'task:coder-1').focus())
  assert.equal(textOf(req(pane, '[data-colony-title-tip]')), title)
  await act(async () => cellBtn(pane, 'task:coder-2').focus())
  assert.equal(has(pane, '[data-colony-title-tip]'), false)
  await click(cellBtn(pane, 'task:coder-1'))
  assert.ok(textOf(req(pane, '[data-colony-card]')).startsWith(title))
})

test('nothing that a cell draws overlaps or leaves it, at every width and zoom', async () => {
  const { colonyTaskBoxes, colonyTaskLayout, colonyTaskSlots, graphTaskCells, graphTasksOf } = await import(new URL(`file://${PLUGIN_PATH}`).href)
  const t = (key, vars) => (vars ? `${vars.n} ${key.split('.').pop()}` : 'No Group')
  for (const swarm of [small(), large(2, 0), large(5, 7), large(9, 1, 1), large(3, 2, 8)]) {
    const rows = swarm.members.map((entry) => ({ ...entry, last_post_seq: entry.last_post_seq ?? 1 }))
    const detail = { swarm: { state: 'active' }, members: swarm.members, overview: { members: rows }, memberGroups: swarm.member_groups }
    const tasks = graphTasksOf(detail)
    const list = graphTaskCells(tasks, new Set(), t).map((cell) => ({ ...cell, ...colonyTaskSlots(cell, tasks) }))
    for (let width = 336; width <= 1200; width += 24) {
      for (const zoom of [1, 1.6, 3]) {
        const layout = colonyTaskLayout(list, width, zoom)
        const map = colonyTaskBoxes(layout, { hub: { title: 'Coordinator', count: '3/12', members: [LEAD] }, cells: list.map((cell) => ({ id: cell.id, title: cell.title, count: '1 blocked · 2 running', members: cell.members.map(({ name }) => ({ name, label: name })) })) })
        const at = `${width} px, zoom ${zoom}`
        const boxes = [map.hub, ...map.cells].flatMap((cell) => [...(cell.title?.lines ?? []).map((line) => line.box), cell.count?.box, ...cell.ants.flatMap((ant) => [ant.box, ant.label?.box]), cell.more?.box].filter(Boolean))
        boxes.forEach((a, i) => {
          assert.ok(a.x1 >= -0.5 && a.x2 <= layout.width + 0.5 && a.y1 >= -0.5 && a.y2 <= layout.height + 0.5, `${at}: on the map`)
          for (const b of boxes.slice(i + 1)) {
            const over = Math.min(Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1))
            assert.ok(over < 2.5, `${at}: overlap of ${over.toFixed(1)} px, ${JSON.stringify([a, b])}`)
          }
        })
      }
    }
  }
})

const edges = (pane) => new Map([...pane.querySelectorAll('[data-mentions-edge]')].map((el) => [el.getAttribute('data-mentions-edge'), el.getAttribute('data-mentions-ink')]))
const said = (pane) => [...pane.querySelectorAll('[data-mentions-alt] li')].map(textOf)
const boxOf = (el) => { const [x, y, w, hh] = ['left', 'top', 'width', 'height'].map((side) => parseFloat(el.style[side])); return { x1: x, y1: y, x2: x + w, y2: y + hh } }
async function openMentions(swarm = small(), options) {
  const opened = await openGraph(swarm, options)
  await show(opened.pane, 'mentions')
  return opened
}

test('in Mentions the names of a Group stand on one ground with its title, and nobody else does', async () => {
  const { pane } = await openMentions()
  // Those who are in no Group do not work together: they have a title and no ground.
  assert.deepEqual(all(pane, '[data-mentions-task]', 'data-mentions-task'), ['task:coder-1', 'task:coder-2'])
  assert.equal(textOf(req(pane, '[data-mentions-task-title="tasks:none"]')), 'No Group')
  assert.equal(textOf(req(pane, '[data-mentions-task-title="task:coder-1"]')), 'Read the new format')
  await showRetired(pane)
  const ground = req(pane, '[data-mentions-task="task:coder-1"]')
  const area = boxOf(ground)
  const inside = nodes(pane).filter((name) => { const b = boxOf(req(pane, `[data-mentions-node="${name}"]`)); return b.x1 < area.x2 && b.x2 > area.x1 && b.y1 < area.y2 && b.y2 > area.y1 })
  assert.deepEqual(inside.sort(), ['coder-1', 'rev-1', 'rev-2'])
})

test('arrows between Groups, with the Lead and inside a Group have three inks', async () => {
  const { pane } = await openMentions()
  const ink = edges(pane)
  assert.equal(ink.get('coder-2->coder-1'), 'between')
  assert.equal(ink.get('coder-1->rev-1'), 'inside')
  assert.equal(ink.get(`${LEAD}->coder-1`), 'lead')
  assert.equal(all(pane, '[data-mentions-legend] [data-mentions-legend-ink]', 'data-mentions-legend-ink').join(), 'between,lead,inside')
})

test('a finished Group is one name with its number of Members and of the Mentions between them, and its arrows are added', async () => {
  const swarm = small()
  swarm.posts.push({ author: LEAD, text: '@rev-4 thank you' })
  const { pane } = await openMentions(swarm)
  const folded = req(pane, '[data-mentions-task-btn="task:coder-3"]')
  assert.equal(textOf(folded), 'The old reader 2 done · 2 Mentions between them')
  assert.equal(folded.getAttribute('aria-expanded'), 'false')
  assert.equal(nodes(pane).includes('coder-3'), false)
  const ink = edges(pane)
  assert.equal(ink.has('coder-3->rev-4'), false)
  assert.equal(ink.get(`${LEAD}->task:coder-3`), 'lead')
  assert.equal(ink.get('task:coder-3->coder-1'), 'between')
  assert.equal(textOf(req(pane, `[data-mentions-count="${LEAD}->task:coder-3"]`)), '2')
})

test('no arrow is lost: the list for a screen reader is the one of the old view, and an opened Group draws its own', async () => {
  const { pane } = await openMentions()
  await showRetired(pane)
  const byTask = said(pane)
  await click(box(pane))
  const byJob = [said(pane), [...edges(pane).keys()].sort()]
  assert.deepEqual(byTask, byJob[0])
  await click(box(pane))

  req(pane, '[data-mentions-task-btn="task:coder-3"]').focus()
  await click(req(pane, '[data-mentions-task-btn="task:coder-3"]'))
  assert.deepEqual([...edges(pane).keys()].sort(), byJob[1])
  assert.equal(edges(pane).get('coder-3->rev-4'), 'inside')
  assert.equal(focused(), 'task:coder-3')
  assert.equal(req(pane, '[data-mentions-task-btn="task:coder-3"]').getAttribute('aria-expanded'), 'true')
  assert.equal(req(pane, '[data-mentions-task-btn="task:coder-3"]').title, 'The old reader · 2 done · 2 Mentions between them')

  await show(pane, 'colony')
  assert.deepEqual(antsIn(pane, 'task:coder-3'), ['coder-3', 'rev-4'], 'open in both views')
  await show(pane, 'mentions')
  await click(req(pane, '[data-mentions-task-btn="task:coder-3"]'))
  assert.equal(nodes(pane).includes('coder-3'), false)
  assert.equal(focused(), 'task:coder-3')
})

test('the older finished Groups share one name in Mentions, and its list opens one of them', async () => {
  const { pane } = await openMentions(large(2, 7))
  assert.deepEqual(all(pane, '[data-mentions-task-btn]', 'data-mentions-task-btn'), ['task:coder-7', 'task:coder-6', 'task:coder-5', 'task:coder-4', 'tasks:older'])
  assert.equal(textOf(req(pane, '[data-mentions-task-btn="tasks:older"]')), '3 older Groups 12 Members · 11 Mentions between them')
  await click(req(pane, '[data-mentions-task-btn="tasks:older"]'))
  req(pane, '[data-task-row="coder-1"]').focus()
  await click(req(pane, '[data-task-row="coder-1"]'))
  assert.ok(nodes(pane).includes('coder-1'))
  assert.equal(focused(), 'task:coder-1')
})

test('with Expand @all a post to everyone has an arrow to each name and one, counted, to a folded Group', async () => {
  const swarm = small()
  swarm.posts.push({ author: 'coder-1', text: '@all the format is ready' })
  const { pane } = await openMentions(swarm)
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  const ink = edges(pane)
  assert.equal(ink.get('coder-1->coder-2'), 'between')
  assert.equal(ink.get('coder-1->task:coder-3'), 'between')
  assert.equal(textOf(req(pane, '[data-mentions-count="coder-1->task:coder-3"]')), '2')
})

test('no line of the map by task runs behind a name or a title, and none between Groups runs over a third one', async () => {
  const { graphFoldEdges, graphTaskCells, graphTasksOf, mentionsFold, mentionsLines, mentionsTaskLayout, mentionsVisible } = await import(new URL(`file://${PLUGIN_PATH}`).href)
  const t = (key) => key
  let looked = 0
  for (const swarm of [small(), large(5, 1), large(4, 6), large(3, 2, 8), large(8, 1, 1)]) {
    const posts = swarm.posts.map((post, i) => ({ seq: i + 1, author: post.author, text: post.text, mentions: [...post.text.matchAll(/@([\w-]+)/g)].map((m) => m[1]) }))
    const detail = { swarm: { state: 'active' }, members: swarm.members, overview: { members: swarm.members }, memberGroups: swarm.member_groups }
    const cells = graphTaskCells(graphTasksOf(detail), new Set(), t)
    const visible = graphFoldEdges(mentionsVisible(mentionsFold(null, posts, swarm.members), swarm.members, {}), cells)
    for (let width = 336; width <= 1100; width += 24) {
      const layout = mentionsTaskLayout(cells, width, { lead: LEAD, shown: new Set(visible.visibleNames), labelOf: (name) => name })
      const { lines } = mentionsLines(layout, visible.edges)
      assert.equal(lines.length, visible.edges.length, `${width} px: each arrow has a line`)
      const [names, titles] = [layout.nodes.map((node) => ({ name: node.name, x1: node.x, y1: node.y, x2: node.x + node.w, y2: node.y + node.h })), layout.titles.map(({ id, x, y, w, h: hh }) => ({ name: id, x1: x, y1: y, x2: x + w, y2: y + hh }))]
      const grounds = layout.grounds.map(({ id, x, y, w, h: hh }) => ({ id, x1: x + 2, y1: y + 2, x2: x + w - 2, y2: y + hh - 2 }))
      for (const { edge, points } of lines) {
        const meets = (b) => points.slice(1).some(([x, y], i) => Math.min(x, points[i][0]) < b.x2 && Math.max(x, points[i][0]) > b.x1 && Math.min(y, points[i][1]) < b.y2 && Math.max(y, points[i][1]) > b.y1)
        for (const b of [...names, ...titles]) if (b.name !== edge.from && b.name !== edge.to) assert.ok(!meets(b), `${width} px: ${edge.key} over ${b.name}`)
        const own = [edge.from, edge.to].map((name) => layout.bandOf.get(name)?.id)
        for (const b of grounds) if (!own.includes(b.id)) assert.ok(!meets(b), `${width} px: ${edge.key} over the ground ${b.id}`)
        looked += 1
      }
    }
  }
  assert.ok(looked > 5000)
})

test('a Group at work is not green although its plan task is done, and only its blocked part warns', async () => {
  const swarm = small()
  swarm.plan = { goal: 'Ship', threads: [{ title: 'Reader', tasks: [{ title: 'Write the reader', owner: 'coder-1', status: 'done' }, { title: 'Undo', owner: 'coder-2', status: 'done' }] }] }
  const { pane } = await openGraph(swarm)
  assert.equal(req(pane, '[data-colony-cell="task:coder-1"]').hasAttribute('data-colony-tint'), false)
  assert.equal(has(pane, '[data-colony-progress^="task"]'), false)
  assert.equal(req(pane, '[data-colony-cell="task:coder-3"]').getAttribute('data-colony-tint'), 'done')
  assert.equal(textOf(req(pane, '[data-colony-label="task:coder-1"] [data-colony-count]')), '2 running', 'the retired are in +N')
  const count = req(pane, '[data-colony-label="task:coder-2"] [data-colony-count]')
  assert.equal(textOf(count), '1 blocked · 1 running')
  assert.equal(textOf(req(count, 'tspan[data-colony-warn]')), '1 blocked')
  // The Lead stands over the corners of the cells around it.
  assert.equal(cells(pane).at(-1), 'hub')
})

test('the producer of a Group has the bold name in both views', async () => {
  const { pane } = await openGraph()
  const bold = (sel, name) => [...pane.querySelectorAll(sel)].filter((el) => Number(el.style.fontWeight) >= 600).map((el) => el.closest('button').getAttribute(name))
  assert.deepEqual(bold('[data-colony-handle]', 'data-colony-ant').sort(), ['coder-1', 'coder-2'])
  await show(pane, 'mentions')
  assert.deepEqual(bold('[data-mentions-node] span', 'data-mentions-node').sort(), ['coder-1', 'coder-2'])
})

test('without the mark Tab goes through the ants as in a Graph that never had it', async () => {
  const antOrder = (pane) => all(pane, '[data-colony-ant]', 'data-colony-ant')
  const never = await openGraph(small(), { storage: { 'graph.byTask': false } })
  const expected = antOrder(never.pane)
  await cleanup()
  const { pane } = await openGraph()
  await click(box(pane))
  assert.deepEqual(antOrder(pane), expected)
})

/** A panel of `height` px that has scrolled by `at.top` px, for the parts of a map that ask where they stand. */
function captureView(at, height = 800) {
  const proto = window.Element.prototype
  const saved = proto.getBoundingClientRect
  proto.getBoundingClientRect = function rect() {
    const isMap = this.matches('[data-colony-map], [data-mentions-graph]')
    const top = isMap ? 200 - at.top : 0
    const tall = isMap ? parseFloat(this.style.height) : height
    return { left: 0, right: 400, width: 400, x: 0, y: top, top, bottom: top + tall, height: tall }
  }
  const inner = Object.getOwnPropertyDescriptor(window, 'innerHeight')
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
  cleanups.push(() => { proto.getBoundingClientRect = saved; Object.defineProperty(window, 'innerHeight', inner) })
}
const scrollTo = async (at, top) => { at.top = top; await act(async () => { document.dispatchEvent(new window.Event('scroll')) }); await settle() }

for (const [view, sel, name, wrap] of [['colony', '[data-colony-ant]', 'data-colony-ant', (pane) => req(pane, '[data-colony-map]')], ['mentions', '[data-mentions-node]', 'data-mentions-node', (pane) => req(pane, '[data-mentions-graph]')]]) {
  test(`a long map draws the names near the view only, and all of them once they come near (${view})`, async () => {
    const at = { top: 0 }
    captureView(at)
    const swarm = large(60, 0)
    const { pane } = await openGraph(swarm)
    await show(pane, view)
    const total = swarm.members.length
    const seen = new Set(all(pane, sel, name))
    assert.ok(seen.has('coder-1') && !seen.has('coder-60'), 'the first are drawn, the last are not')
    assert.ok(seen.size < total / 2, `${seen.size} of ${total} names`)
    const height = parseFloat(wrap(pane).style.height)
    assert.equal(all(pane, '[data-colony-cell-btn]', 'data-colony-cell-btn').length, view === 'colony' ? 61 : 0, 'each cell keeps its button for the keyboard')
    // The name with the focus stays, also far out of sight.
    req(pane, `[${name}="coder-1"]`).focus()
    for (let top = 0; top < height; top += 300) {
      await scrollTo(at, top)
      for (const one of all(pane, sel, name)) seen.add(one)
      assert.equal(document.activeElement?.getAttribute(name), 'coder-1')
    }
    assert.equal(seen.size, total)
    assert.ok(all(pane, sel, name).length < total / 2)
  })
}

test('on a host whose ctx has no listeners a long map draws every name at once, and scrolling changes nothing', async () => {
  const at = { top: 0 }
  captureView(at)
  const swarm = large(60, 0)
  const { pane } = await openGraph(swarm, { without: ['addEventListener'] })
  for (const [view, sel, name] of [['colony', '[data-colony-cell]', 'data-colony-cell'], ['mentions', '[data-mentions-node]', 'data-mentions-node']]) {
    await show(pane, view)
    const drawn = all(pane, sel, name)
    assert.equal(drawn.length, view === 'colony' ? 61 : swarm.members.length)
    await scrollTo(at, 3000)
    assert.deepEqual(all(pane, sel, name), drawn)
  }
})

test('an arrow is drawn when it passes the view, wherever its ends are', async () => {
  const at = { top: 0 }
  captureView(at)
  const { pane } = await openMentions(large(60, 0))
  const before = edges(pane)
  assert.ok(before.has(`${LEAD}->coder-60`), 'it starts at the Lead')
  assert.equal(before.has('coder-60->coder-59'), false)
  await scrollTo(at, parseFloat(req(pane, '[data-mentions-graph]').style.height) - 500)
  assert.ok(edges(pane).has('coder-60->coder-59'))
  assert.equal(edges(pane).has('coder-2->coder-1'), false)
  assert.equal(said(pane).length, before.size > 0 ? new Set(said(pane)).size : 0, 'the list for a screen reader is whole')
  assert.ok(said(pane).some((line) => line.includes('coder-2') && line.includes('coder-1')))
})

test('a drag of the pane draws the map by task once in 8 px, and the map by job at each px, also after a change', async () => {
  const saved = window.ResizeObserver
  let resize = null
  globalThis.ResizeObserver = window.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} disconnect() {} }
  cleanups.push(() => { globalThis.ResizeObserver = window.ResizeObserver = saved })
  const { pane } = await openGraph()
  const to = async (width) => { await act(async () => resize([{ contentRect: { width } }])); await settle() }
  const mapWidth = () => parseFloat(req(pane, '[data-colony-map]').style.width)
  await to(400)
  // Whoever draws the map reads the pixel ratio of the screen, so its reads count the drawings.
  let reads = 0
  const ratio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => { reads += 1; return 1 } })
  cleanups.push(() => { if (ratio) Object.defineProperty(window, 'devicePixelRatio', ratio); else delete window.devicePixelRatio })
  for (const width of [401, 403, 405, 407]) await to(width)
  assert.deepEqual([mapWidth(), reads], [400, 0])
  await to(408)
  assert.equal(mapWidth(), 408)
  assert.ok(reads > 0)
  await to(413)
  assert.equal(mapWidth(), 408)
  await click(box(pane))
  assert.equal(mapWidth(), 413)
  await to(414)
  assert.equal(mapWidth(), 414)
})

test('where a drag stops, both maps stand as in a Graph that is opened at that width', async () => {
  const saved = window.ResizeObserver
  let resize = null
  globalThis.ResizeObserver = window.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} disconnect() {} }
  cleanups.push(() => { globalThis.ResizeObserver = window.ResizeObserver = saved })
  const to = async (width) => { await act(async () => resize([{ contentRect: { width } }])); await settle() }
  // The ids that React makes for the arrowheads differ from pane to pane.
  const drawn = (pane, view) => req(pane, view === 'colony' ? '[data-colony-map]' : '[data-mentions-graph]').outerHTML.replace(/_r_\w+_|«r\w+»|:r\w+:/g, 'ID').replace(/ ?transition: [^;"]+;?/g, '').replace(/ style=""/g, '')
  const swarm = large(3, 2, 2)
  for (const view of ['colony', 'mentions']) {
    const dragged = await openGraph(swarm)
    await show(dragged.pane, view)
    const ends = []
    // Out and back, with stops at the first, a middle and the last px of a step. The way between them does not matter.
    for (const width of [336, 341, 343, 420, 541, 641, 760, 719, 600, 541, 380, 343]) {
      await to(width)
      if ([341, 343, 541, 719].includes(width)) ends.push([width, drawn(dragged.pane, view)])
    }
    await cleanup()
    const fresh = new Map()
    for (const [width, map] of ends) {
      if (!fresh.has(width)) {
        const { pane } = await openGraph(swarm)
        await to(width)
        await show(pane, view)
        fresh.set(width, drawn(pane, view))
        await cleanup()
      }
      const other = fresh.get(width)
      const from = [...map].findIndex((letter, i) => letter !== other[i])
      assert.equal(map.slice(Math.max(0, from - 90), from + 60), other.slice(Math.max(0, from - 90), from + 60), `${view} at ${width} px`)
      assert.equal(map.length, other.length)
    }
    assert.equal(ends.length, 6)
  }
})

test('taking the mark away draws the map by job at the exact width at once, so Tab has the order of a Graph that never had it', async () => {
  const saved = window.ResizeObserver
  let resize = null
  globalThis.ResizeObserver = window.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} disconnect() {} }
  cleanups.push(() => { globalThis.ResizeObserver = window.ResizeObserver = saved })
  const to = async (width) => { await act(async () => resize([{ contentRect: { width } }])); await settle() }
  const order = (pane) => all(pane, '[data-colony-ant]', 'data-colony-ant').join(' ')
  // Seven jobs, so that the cells are small and a few px decide whether an ant has room.
  const crew = ['code', 'review', 'qa', 'design', 'research', 'writing', 'security'].flatMap((job, i) => [1, 2, 3, 4, 5].slice(0, i % 2 ? 5 : 3).map((n) => `${job}-${n}`))
  const swarm = { members: [lead(), ...crew.map((name) => person(name, 'working', { option_hint: name.split('-')[0] }))], member_groups: [1, 2, 3, 4].map((n) => ({ title: `Piece of work ${n}`, members: crew.filter((name) => name.endsWith(`-${n}`)) })) }
  const wrong = []
  // The last px of a step, where the width of the step is the farthest from the exact one. At 343 px an ant has room and at 336 not.
  for (const width of [343, 375, 535, 719]) {
    const never = await openGraph(swarm, { storage: { 'graph.byTask': false } })
    await to(width)
    const expected = order(never.pane)
    await cleanup()
    const { pane } = await openGraph(swarm)
    await to(width)
    await click(box(pane))
    if (order(pane) !== expected) wrong.push(width)
    await cleanup()
  }
  assert.deepEqual(wrong, [])
})

test('a name that Mentions has no room for is cut in its word and keeps its number', async () => {
  const saved = window.ResizeObserver
  let resize = null
  globalThis.ResizeObserver = window.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} disconnect() {} }
  cleanups.push(() => { globalThis.ResizeObserver = window.ResizeObserver = saved })
  const { pane } = await openMentions(large(5, 0))
  const nameOf = (name) => textOf(req(pane, `[data-mentions-node="${name}"] > span:last-child`))
  await act(async () => resize([{ contentRect: { width: 306 } }]))
  await settle()
  assert.match(nameOf('rev-12'), /^Rev\w*… 12$/)
  assert.match(nameOf('rev-13'), /^Rev\w*… 13$/)
  assert.match(req(pane, '[data-mentions-node="rev-12"]').title, /Reviewer 12/)
  await act(async () => resize([{ contentRect: { width: 350 } }]))
  await settle()
  assert.equal(nameOf('rev-12'), 'Reviewer 12')
})

test('a name that has room in Mentions by task is whole, at the widths of the pane that operators use', async () => {
  const saved = window.ResizeObserver
  let resize = null
  globalThis.ResizeObserver = window.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} disconnect() {} }
  cleanups.push(() => { globalThis.ResizeObserver = window.ResizeObserver = saved })
  const swarm = large(5, 0)
  swarm.members.push(person('scout-1', 'working'), person('scout-2', 'working'))
  const { pane } = await openMentions(swarm)
  for (const width of [330, 350, 460, 690]) {
    await act(async () => resize([{ contentRect: { width } }]))
    await settle()
    for (const [name, whole] of [['rev-12', 'Reviewer 12'], ...(width < 350 ? [] : [['scout-2', 'Researcher 2']])]) assert.equal(textOf(req(pane, `[data-mentions-node="${name}"] > span:last-child`)), whole, `${width} px`)
  }
})

for (const state of ['working', 'done']) {
  test(`a Group without a worker is drawn as every other one, in both views and in Replay (${state})`, async () => {
    const swarm = small()
    swarm.members.push(person('rev-8', state), person('rev-9', state))
    swarm.member_groups.push({ title: 'docs', members: ['rev-8', 'rev-9'] })
    const { pane } = await openGraph(swarm)
    assert.match(textOf(req(pane, '[data-colony-cell-btn="task:rev-8"]')), /^docs/)
    await click(req(pane, '[data-colony-cell-btn="task:rev-8"]'))
    assert.deepEqual(all(pane, '[data-colony-card-row]', 'data-colony-card-row'), ['rev-8', 'rev-9'])
    await show(pane, 'mentions')
    assert.ok(all(pane, '[data-mentions-node]', 'data-mentions-node').includes('rev-9'))
    await click(req(pane, '[data-replay-control="start"]'))
    assert.ok(has(pane, '[data-mentions-graph]'))
    await show(pane, 'colony')
    assert.ok(has(pane, '[data-colony-map]'))
  })
}

test('changing the checkbox keeps the zoom of the Colony', async () => {
  const { pane } = await openGraph()
  const isZoomed = () => req(pane, '[data-colony-scroll]').getAttribute('data-zoomed')
  const zoomIn = () => pane.querySelectorAll('[data-colony-zoom] button')[1]
  await click(zoomIn())
  assert.equal(isZoomed(), 'true')
  await click(box(pane))
  assert.equal(isZoomed(), 'true')
  await click(box(pane))
  assert.equal(isZoomed(), 'true')
})

test('a Member who joins a live Group takes the next place in it, and the names and Groups before it stay', async () => {
  const { env, pane } = await openGraph()
  const swarm = env.backend.swarm('sw1')
  const placesOf = (sel, name, read) => new Map([...pane.querySelectorAll(sel)].map((el) => [el.getAttribute(name), read(el)]))
  const cells = () => placesOf('[data-colony-cell]', 'data-colony-cell', (el) => el.getAttribute('transform'))
  const boxes = () => placesOf('[data-mentions-node]', 'data-mentions-node', (el) => `${el.style.left} ${el.style.top}`)
  const orderOfCells = [...cells().keys()]
  await show(pane, 'mentions')
  const before = boxes()
  const last = swarm.member_groups.findLast((group) => group.members.some((name) => before.has(name)))
  swarm.members.push(person('rev-77', 'working', { created_at: 1_799_990_500 }))
  last.members.push('rev-77')
  env.backend.addPost('sw1', { author: LEAD, text: '@rev-77 start' })
  await act(async () => { await env.liveIntervals().find((timer) => timer.ms > 1000).fn() })
  await settle()
  const now = boxes()
  assert.ok(now.has('rev-77'))
  const names = [...before.keys()]
  const upTo = names.indexOf(last.members[0])
  for (const name of [...names.slice(0, upTo), ...last.members.filter((name) => before.has(name))]) assert.equal(now.get(name), before.get(name), name)
  assert.deepEqual([...now.keys()].filter((name) => name !== 'rev-77'), names)
  await show(pane, 'colony')
  assert.deepEqual([...cells().keys()], orderOfCells)
})

test('in Mentions each finished Group says how many Mentions its own Members exchanged, also zero and in the list of older ones', async () => {
  const facts = (pane, id) => textOf(req(pane, `[data-mentions-task-btn="${id}"]`))
  const quiet = large(2, 1, 1)
  quiet.posts = quiet.posts.filter((post) => post.author !== 'rev-1')
  for (const [language, words] of [['en', 'Piece of work 1 2 done · 0 Mentions between them'], ['pt-BR', 'Piece of work 1 2 concluídos · 0 menções entre eles']]) {
    const { pane } = await openMentions(quiet, { language })
    assert.equal(facts(pane, 'task:coder-1'), words)
    await cleanup()
  }
  // Seven finished: the three oldest share a name, whose arrows to each other are in no row.
  const swarm = large(2, 7, 1)
  swarm.posts = swarm.posts.filter((post) => post.author !== 'rev-2')
  swarm.posts.push({ author: 'coder-3', text: '@rev-3 again' })
  const { pane } = await openMentions(swarm)
  assert.equal(facts(pane, 'task:coder-7'), 'Piece of work 7 2 done · 1 Mention between them')
  await click(req(pane, '[data-mentions-task-btn="tasks:older"]'))
  const rows = Object.fromEntries([...pane.querySelectorAll('[data-task-row]')].map((el) => [el.getAttribute('data-task-row'), textOf(el)]))
  assert.deepEqual(rows, {
    'coder-3': 'Piece of work 3 2 done · 2 Mentions between them',
    'coder-2': 'Piece of work 2 2 done · 0 Mentions between them',
    'coder-1': 'Piece of work 1 2 done · 1 Mention between them',
  })
})

test('the number of a finished Group counts its retired Members too, also while they are hidden', async () => {
  const swarm = small()
  Object.assign(swarm.members.find((member) => member.name === 'rev-4'), person('rev-4', 'retired'))
  const { pane } = await openMentions(swarm)
  const folded = () => textOf(req(pane, '[data-mentions-task-btn="task:coder-3"]'))
  const toggle = req(pane, '[data-mentions-toggle="hide-retired"]')
  const before = folded()
  assert.match(before, /· 2 Mentions between them$/)
  await click(toggle)
  assert.equal(folded(), before)
})

test('in a Swarm that ended every Group opens and folds again, also one with unfinished work', async () => {
  const { pane } = await openMentions({ ...small(), state: 'closed' })
  const button = (id) => req(pane, `[data-mentions-task-btn="${id}"]`)
  for (const id of ['task:coder-2', 'task:coder-3']) {
    button(id).focus()
    await click(button(id))
    assert.equal(button(id).getAttribute('aria-expanded'), 'true', id)
    assert.ok(nodes(pane).includes(id.slice(5)))
    assert.equal(focused(), id)
    await click(button(id))
    assert.equal(button(id).getAttribute('aria-expanded'), 'false', id)
    assert.equal(nodes(pane).includes(id.slice(5)), false)
    assert.equal(focused(), id)
  }
})
