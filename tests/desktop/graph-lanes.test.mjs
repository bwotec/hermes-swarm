// The Graph by task of a Swarm with Lanes, live and in Replay: the sub-coordinator between the Lead and its Groups. Never pass
// a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, openPane, PLUGIN_PATH, settle, setup, textOf, type } from './harness.mjs'
import { LEAD } from './graph-tasks.mjs'
import { STORIES, laneSwarm, noLane } from './lanes.mjs'

const { colonyTaskBoxes, colonyTaskLayout, colonyTaskSlots, graphTaskCells, graphTasksOf } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const has = (root, sel) => root.querySelector(sel) !== null
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))
const show = (pane, view) => click(req(pane, `[data-graph-view="${view}"]`))
const cells = (pane) => all(pane, '[data-colony-cell]', 'data-colony-cell').filter((id) => id !== 'hub')
const antsIn = (pane, id) => all(pane, `[data-colony-ant-cell="${id}"]`, 'data-colony-ant')
const button = (pane, id) => req(pane, `[data-colony-cell-btn="${id}"]`)
const countOf = (pane, id) => textOf(req(pane, `[data-colony-label="${id}"] [data-colony-count]`))
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((timer) => timer.ms > 1000).fn() }); await settle() }
const LANE = 'lane:orchestrator-1'

async function openGraph(swarm, { language = 'en', view = 'colony', shows = false, width = 380 } = {}) {
  const env = await setup({ storage: { 'graph.byTask': true }, language, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  cleanups.push(() => env.unload())
  const saved = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'clientWidth')
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width })
  cleanups.push(() => (saved ? Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', saved) : delete window.HTMLElement.prototype.clientWidth))
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  await show(pane, view)
  const isHidden = req(pane, '[data-mentions-toggle="hide-retired"]').getAttribute('aria-checked') === 'true'
  if (isHidden === shows) await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  return { env, pane }
}
/** Where each cell stands: its middle, its form and, for a Lane, its ground. */
const places = (pane) => Object.fromEntries([...pane.querySelectorAll('[data-colony-cell]')].map((el) => [el.getAttribute('data-colony-cell'), `${el.getAttribute('transform')} ${el.querySelector('[data-colony-lane]')?.getAttribute('height') ?? ''} ${el.querySelector('polygon').getAttribute('points')}`]))
const antPlaces = (pane) => Object.fromEntries([...pane.querySelectorAll('[data-colony-ant]')].map((el) => [el.getAttribute('data-colony-ant'), el.style.transform]))
function staysPut(before, after, words) {
  for (const [key, place] of Object.entries(before)) if (key in after) assert.equal(after[key], place, `${words}: ${key}`)
}

test('the sub-coordinator has a cell of its own directly before its Groups, then come the others', async () => {
  const { pane } = await openGraph(STORIES.beside())
  assert.deepEqual(cells(pane), [LANE, 'task:coder-1', 'task:coder-2', 'task:coder-5', 'tasks:none'])
  assert.deepEqual(antsIn(pane, LANE), ['orchestrator-1'])
  assert.deepEqual(antsIn(pane, 'tasks:none'), ['scout-1'])
})

for (const [language, role, facts, led] of [
  ['en', 'Sub-coordinator', 'Sub-coordinator · 2 Groups: 1 blocked · 1 running', 'led by Orchestrator'],
  ['pt-BR', 'Subcoordenador', 'Subcoordenador · 2 Grupos: 1 bloqueado · 1 trabalhando', 'liderado por Orchestrator'],
]) {
  test(`the cell of a Lane says who leads and how far its Groups are, for the eye, a screen reader and in its card (${language})`, async () => {
    const { pane } = await openGraph(STORIES.blocked(), { language, width: 720 })
    assert.equal(textOf(req(pane, `[data-colony-label="${LANE}"] [data-colony-title]`)), 'Orchestrator')
    assert.equal(countOf(pane, LANE), facts)
    assert.equal(textOf(button(pane, LANE)), `Orchestrator (${facts})`)
    assert.ok(textOf(button(pane, 'task:coder-1')).endsWith(` · ${led}`), textOf(button(pane, 'task:coder-1')))
    assert.ok(textOf(req(pane, '[data-colony-cell="task:coder-1"] > title')).endsWith(` · ${led}`))
    button(pane, LANE).focus()
    await click(button(pane, LANE))
    const card = req(pane, '[data-colony-card]')
    assert.ok(textOf(card).startsWith(`Orchestrator ${facts}`), textOf(card))
    assert.deepEqual(all(card, '[data-colony-card-row]', 'data-colony-card-row'), ['orchestrator-1'])
    assert.equal(textOf(req(card, '[data-colony-card-role]')), role)
    assert.equal(document.activeElement?.getAttribute('data-colony-cell-btn'), LANE)
    assert.equal(req(pane, '[data-colony-cell="task:coder-2"]').getAttribute('data-colony-tint'), 'must_act')
  })
}

test('in a narrow pane the line of a Lane breaks between two facts and never inside one', async () => {
  const { pane } = await openGraph(STORIES.atWork(), { language: 'pt-BR', width: 340 })
  const lines = [...pane.querySelectorAll(`[data-colony-label="${LANE}"] [data-colony-count]`)].map(textOf)
  assert.deepEqual(lines, ['Subcoordenador · 2 Grupos: 1 trabalhando', '1 concluído'])
})

test('one Lead, two Lanes and what is beside them stand in the order in which they are read, at every width', async () => {
  for (const width of [380, 720, 1000]) {
    const { pane } = await openGraph(STORIES.two(), { width })
    const at = new Map([...pane.querySelectorAll('[data-colony-cell]')].map((el) => [el.getAttribute('data-colony-cell'), el.getAttribute('transform').match(/[\d.]+/g).map(Number)]))
    const read = all(pane, '[data-colony-cell-btn]', 'data-colony-cell-btn')
    assert.deepEqual(read, ['hub', LANE, 'task:coder-1', 'task:coder-2', 'lane:orchestrator-2', 'task:coder-3', 'task:coder-4'])
    const seen = [...read].sort((a, b) => at.get(a)[1] - at.get(b)[1] || at.get(a)[0] - at.get(b)[0])
    assert.deepEqual(read, seen, `${width} px`)
    await cleanup()
  }
})

/** The cells of a story as the live Colony has them. */
function liveCells(swarm, opened = new Set()) {
  const rows = swarm.members.map((entry) => ({ ...entry, last_post_seq: entry.last_post_seq ?? 1 }))
  const tasks = graphTasksOf({ swarm: { state: 'active' }, members: swarm.members, overview: { members: rows }, memberGroups: swarm.member_groups })
  return graphTaskCells(tasks, opened, (key, vars) => (vars ? `${vars.n} ${key.split('.').pop()}` : 'No Group')).map((cell) => ({ ...cell, ...colonyTaskSlots(cell, tasks) }))
}
const boxOf = ({ x, y, w, h }) => ({ x1: x - w / 2, y1: y - h / 2, x2: x + w / 2, y2: y + h / 2 })
const over = (a, b) => Math.min(Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1))

test('at every width and zoom the ground of a Lane has its cells and no other, nothing overlaps, and the Lead is on top', () => {
  for (const [story, make] of Object.entries(STORIES)) {
    const list = liveCells(make())
    if (story === 'retired') { assert.equal(list.some((cell) => cell.lane), false); continue }
    for (let width = 336; width <= 1200; width += 24) for (const zoom of [1, 1.6, 3]) {
      const layout = colonyTaskLayout(list, width, zoom)
      const where = `${story}, ${width} px, zoom ${zoom}`
      const lanes = layout.cells.filter((cell) => cell.kind === 'lane')
      assert.ok(lanes.length > 0, where)
      const hubFoot = layout.hub.y + (Math.sqrt(3) / 2) * layout.hub.r
      for (const lane of lanes) {
        const ground = boxOf(lane.ground)
        assert.ok(ground.y1 >= hubFoot - 0.5, `${where}: below the Lead`)
        assert.ok(ground.x1 >= 0 && ground.x2 <= layout.width && ground.y2 <= layout.height + 0.5, `${where}: on the map`)
        for (const cell of layout.cells) {
          const box = boxOf(cell)
          if (cell.lane === lane.id) assert.ok(box.x1 >= ground.x1 && box.x2 <= ground.x2 && box.y1 >= ground.y1 && box.y2 <= ground.y2, `${where}: ${cell.id} in its Lane`)
          else assert.ok(over(box, ground) <= 0, `${where}: ${cell.id} outside`)
          if (cell.lane === lane.id && cell !== lane) assert.ok(box.y1 >= boxOf(lane).y2, `${where}: ${cell.id} below its sub-coordinator`)
        }
      }
      layout.cells.forEach((a, i) => { for (const b of layout.cells.slice(i + 1)) assert.ok(over(boxOf(a), boxOf(b)) <= 0.01, `${where}: ${a.id} and ${b.id}`) })
      const map = colonyTaskBoxes(layout, { hub: { title: 'Coordinator', count: '3/12', members: [LEAD] }, cells: list.map((cell) => ({ id: cell.id, title: cell.title, count: cell.kind === 'lane' ? 'Subcoordenador · 5 Grupos: 1 bloqueado · 2 trabalhando · 1 aguardando · 1 concluído' : '1 blocked · 2 running', members: cell.members.map(({ name }) => ({ name, label: name })) })) })
      const boxes = [map.hub, ...map.cells].flatMap((cell) => [...(cell.title?.lines ?? []).map((line) => line.box), cell.count?.box, ...cell.ants.flatMap((ant) => [ant.box, ant.label?.box]), cell.more?.box].filter(Boolean))
      boxes.forEach((a, i) => {
        assert.ok(a.x1 >= -0.5 && a.x2 <= layout.width + 0.5 && a.y1 >= -0.5 && a.y2 <= layout.height + 0.5, `${where}: text on the map`)
        for (const b of boxes.slice(i + 1)) assert.ok(over(a, b) < 2.5, `${where}: texts overlap, ${JSON.stringify([a, b])}`)
      })
    }
  }
})

test('a finished Group of a Lane is folded in its place, and opening it moves no cell', async () => {
  for (const width of [380, 720]) {
    const { pane } = await openGraph(STORIES.two(), { width })
    const before = places(pane)
    assert.deepEqual([antsIn(pane, 'task:coder-2'), button(pane, 'task:coder-2').getAttribute('aria-expanded')], [[], 'false'])
    await click(button(pane, 'task:coder-2'))
    assert.deepEqual(antsIn(pane, 'task:coder-2'), ['coder-2', 'rev-2'])
    assert.deepEqual(places(pane), before, `${width} px`)
    await cleanup()
  }
})

test('the finished Groups of a Lane stay in it and never join the older ones', async () => {
  const done = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => [`Piece ${from + i}`, { [`coder-${from + i}`]: 'accepted', [`rev-${from + i}`]: 'done' }])
  const { pane } = await openGraph(laneSwarm({ lanes: [{ name: 'orchestrator-1', state: 'done', pieces: done(1, 3) }], lone: done(4, 9) }))
  assert.deepEqual(cells(pane), [LANE, 'task:coder-1', 'task:coder-2', 'task:coder-3', 'task:coder-9', 'task:coder-8', 'task:coder-7', 'task:coder-6', 'tasks:older'])
  assert.equal(textOf(button(pane, 'tasks:older')), '2 older Groups (4 Members)')
})

test('Hide retired takes a Group without anybody out of its Lane, whose cell still counts it', async () => {
  const swarm = () => laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'retired', 'rev-1': 'retired' }], ['Search', { 'coder-2': 'working', 'rev-2': 'retired' }], ['Export', { 'coder-3': 'working', 'rev-3': 'working' }]] }] })
  const { pane } = await openGraph(swarm(), { width: 720 })
  assert.deepEqual(cells(pane), [LANE, 'task:coder-2', 'task:coder-3'])
  const words = 'Sub-coordinator · 3 Groups: 2 running · 1 retired'
  assert.equal(countOf(pane, LANE), words)
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  assert.deepEqual(cells(pane), [LANE, 'task:coder-1', 'task:coder-2', 'task:coder-3'])
  assert.equal(countOf(pane, LANE), words)
})

test('a retired sub-coordinator has no cell of a Lane, and its Groups stand as any others', async () => {
  const { pane } = await openGraph(STORIES.retired(), { shows: true })
  assert.deepEqual(cells(pane), ['task:coder-1', 'tasks:none', 'task:coder-2'])
  assert.equal(textOf(button(pane, 'tasks:none')), 'No Group (1 Member)')
})

test('without the mark the Colony stays by job, and a Swarm without a Lane has none of it', async () => {
  const { pane } = await openGraph(STORIES.atWork())
  await click(req(pane, '[data-graph-by-task] input'))
  assert.deepEqual([...cells(pane)].sort(), ['job:Coder', 'job:Orchestrator', 'job:Reviewer'])
  assert.equal(has(pane, '[data-colony-lane]'), false)
  await cleanup()
  const plain = await openGraph(noLane())
  assert.deepEqual([has(plain.pane, '[data-colony-lane]'), cells(plain.pane)], [false, ['task:coder-1', 'tasks:none', 'task:coder-2']])
})

test('the older a Lane, the higher it stands, and one that starts later moves none', async () => {
  const { env, pane } = await openGraph(STORIES.atWork(), { width: 720 })
  const before = places(pane)
  const record = env.backend.swarm('sw1')
  const more = STORIES.two()
  Object.assign(record, { members: more.members, member_groups: more.member_groups })
  env.backend.addPost('sw1', { author: LEAD, text: '@coder-3 start' })
  await poll(env)
  assert.ok(cells(pane).includes('lane:orchestrator-2'))
  staysPut(before, places(pane), 'after the second Lane')
})

// == Replay =======================================================================================

const START = 1_800_000_000
/** `swarm` where the Member with the number k in `order` joins with post k. `left` are posts with which somebody retires. */
function told(swarm, order, left = {}) {
  const joins = new Map(order.map((name, i) => [name, i + 1]))
  const last = order.length + Object.keys(left).length + 1
  const posts = Array.from({ length: last }, (_, i) => ({ author: LEAD, text: order[i] ? `@${order[i]} start` : 'go on' }))
  const members = swarm.members.map((entry) => ({ ...entry, created_at: joins.has(entry.name) ? START + joins.get(entry.name) : START, ...(entry.killed_at ? { killed_at: START + left[entry.name] } : {}) }))
  return { ...swarm, members, posts, last, joins }
}
const twoTold = () => told(STORIES.two(), ['coder-1', 'rev-1', 'coder-2', 'rev-2', 'orchestrator-1', 'coder-3', 'rev-3', 'coder-4', 'rev-4', 'orchestrator-2'])
const HOME = { 'coder-1': 'task:coder-1', 'rev-1': 'task:coder-1', 'coder-2': 'task:coder-2', 'rev-2': 'task:coder-2', 'coder-3': 'task:coder-3', 'rev-3': 'task:coder-3', 'coder-4': 'task:coder-4', 'rev-4': 'task:coder-4', 'orchestrator-1': LANE, 'orchestrator-2': 'lane:orchestrator-2' }

for (const width of [380, 720]) for (const shows of [false, true]) {
  test(`in Replay a Lane comes where the live view has it, and no cell moves on the way or back (${width} px, ${shows ? 'with' : 'without'} the retired)`, async () => {
    const story = twoTold()
    const { pane } = await openGraph(story, { width, shows })
    const live = places(pane)
    const [seen, ants] = [{}, {}]
    for (const k of [...Array(story.last + 1).keys(), ...[...Array(story.last).keys()].reverse()]) {
      await seek(pane, k)
      const there = new Set([...story.joins].filter(([, at]) => at <= Math.max(k, 1)).map(([name]) => HOME[name]))
      assert.deepEqual([...cells(pane)].sort(), [...there].sort(), `post ${k}`)
      const now = places(pane)
      staysPut(seen, now, `post ${k}`)
      staysPut(ants, antPlaces(pane), `post ${k}`)
      Object.assign(seen, now)
      Object.assign(ants, antPlaces(pane))
    }
    assert.deepEqual(seen, live)
  })
}

test('Replay has the places of the live map also where a finished Group is folded or retired Members stand behind +N', async () => {
  const swarm = laneSwarm({
    lanes: [
      { name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'working' }], ['Search', { 'coder-2': 'accepted', ...Object.fromEntries([2, 3, 4, 5].map((n) => [`rev-${n}`, 'done'])) }], ['Export', { 'coder-3': 'working', ...Object.fromEntries([6, 7, 8, 9, 10, 11].map((n) => [`rev-${n}`, 'retired'])) }], ['Import', { 'coder-4': 'working', 'rev-12': 'working' }]] },
      { name: 'orchestrator-2', pieces: [['Mail', { 'coder-5': 'working', 'rev-13': 'working' }], ['Texts', { 'coder-6': 'working', 'rev-14': 'working' }]] },
    ],
  })
  const order = swarm.members.slice(1).map(({ name }) => name)
  const left = Object.fromEntries([6, 7, 8, 9, 10, 11].map((n, i) => [`rev-${n}`, order.length + 1 + i]))
  for (const shows of [true, false]) {
    const story = told(swarm, order, left)
    const { pane } = await openGraph(story, { shows })
    const live = places(pane)
    await click(button(pane, 'task:coder-2'))
    assert.deepEqual(places(pane), live, 'opened')
    await seek(pane, story.last)
    assert.deepEqual(places(pane), live, `Replay at its end, ${shows ? 'with' : 'without'} the retired`)
    await cleanup()
  }
})

test('the cell of a Lane speaks of the Groups that were there at the post on screen', async () => {
  const story = twoTold()
  const { pane } = await openGraph(story, { width: 720 })
  await seek(pane, 5)
  assert.match(countOf(pane, LANE), /^Sub-coordinator · 2 Groups: /)
  await seek(pane, story.last)
  for (const id of [LANE, 'lane:orchestrator-2']) assert.match(countOf(pane, id), /^Sub-coordinator · 2 Groups: /, `${id} counts its own only`)
  const early = told(STORIES.two(), ['orchestrator-1', 'coder-1', 'rev-1', 'coder-2', 'rev-2', 'coder-3', 'rev-3', 'coder-4', 'rev-4', 'orchestrator-2'])
  await cleanup()
  const { pane: again } = await openGraph(early, { width: 720 })
  await seek(again, 1)
  assert.equal(countOf(again, LANE), 'Sub-coordinator')
  await seek(again, 2)
  assert.match(countOf(again, LANE), /^Sub-coordinator · 1 Group: 1 (running|waiting)$/)
})

for (const width of [380, 720]) {
  test(`with Hide retired a Group that retires leaves its Lane without a hole, and the Lanes end where the live view has them (${width} px)`, async () => {
    const swarm = laneSwarm({
      lanes: [
        { name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'retired', 'rev-1': 'retired' }], ['Search', { 'coder-2': 'working', 'rev-2': 'working' }], ['Export', { 'coder-3': 'working', 'rev-3': 'working' }]] },
        { name: 'orchestrator-2', pieces: [['Import', { 'coder-4': 'working', 'rev-4': 'working' }], ['Mail', { 'coder-5': 'working', 'rev-5': 'working' }]] },
      ],
      lone: [['Notes', { 'coder-6': 'working', 'rev-6': 'working' }]],
    })
    const order = ['coder-1', 'rev-1', 'coder-2', 'rev-2', 'coder-3', 'rev-3', 'orchestrator-1', 'coder-4', 'rev-4', 'coder-5', 'rev-5', 'orchestrator-2', 'coder-6', 'rev-6']
    const story = told(swarm, order, { 'coder-1': 15, 'rev-1': 16 })
    const { pane } = await openGraph(story, { width })
    const live = places(pane)
    const seen = {}
    for (let k = 0; k < 16; k += 1) {
      await seek(pane, k)
      staysPut(seen, places(pane), `post ${k}`)
      Object.assign(seen, places(pane))
    }
    assert.ok('task:coder-1' in seen)
    await seek(pane, story.last)
    const now = places(pane)
    assert.equal('task:coder-1' in now, false)
    for (const id of [LANE, 'task:coder-2', 'task:coder-3', 'lane:orchestrator-2', 'task:coder-4', 'task:coder-5']) assert.equal(now[id], live[id], id)
    await seek(pane, 15)
    staysPut(seen, places(pane), 'back')
  })
}

for (const shows of [false, true]) for (const view of ['colony', 'mentions']) {
  test(`a Lane that joins a running Replay comes below all that was there and moves nothing (${view}, ${shows ? 'with' : 'without'} the retired)`, async () => {
    const full = told(laneSwarm({
      lanes: [{ name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'working' }], ['Search', { 'coder-2': 'working', 'rev-2': 'working' }]] }, { name: 'orchestrator-2', pieces: [['Export', { 'coder-3': 'working', 'rev-3': 'working' }], ['Import', { 'coder-4': 'working', 'rev-4': 'working' }]] }],
      lone: [['Notes', { 'coder-5': 'working', 'rev-5': 'working' }]],
    }), ['coder-1', 'rev-1', 'coder-2', 'rev-2', 'orchestrator-1', 'coder-5', 'rev-5', 'coder-3', 'rev-3', 'coder-4', 'rev-4', 'orchestrator-2'])
    const isEarly = (name) => !['coder-3', 'rev-3', 'coder-4', 'rev-4', 'orchestrator-2'].includes(name)
    const { env, pane } = await openGraph({ ...full, members: full.members.filter(({ name }) => isEarly(name)), member_groups: full.member_groups.filter(({ members }) => isEarly(members[0])), posts: full.posts.slice(0, 7) }, { view, width: 720, shows })
    const read = () => (view === 'colony' ? places(pane) : Object.fromEntries([...pane.querySelectorAll('[data-mentions-node], [data-mentions-lane]')].map((el) => [el.getAttribute('data-mentions-node') ?? el.getAttribute('data-mentions-lane'), `${el.style.left} ${el.style.top}`])))
    await seek(pane, 7)
    const before = read()
    Object.assign(env.backend.swarm('sw1'), { members: full.members, member_groups: full.member_groups })
    for (const post of full.posts.slice(7)) env.backend.addPost('sw1', post)
    await poll(env)
    assert.deepEqual(read(), before, 'at the post on screen')
    await seek(pane, full.last)
    const after = read()
    staysPut(before, after, 'at the end')
    assert.ok((view === 'colony' ? 'lane:orchestrator-2' : 'orchestrator-2') in after)
    const yOf = (id) => Number(after[id].match(/[\d.]+/g)[1])
    if (view === 'colony') assert.ok(yOf('lane:orchestrator-2') > yOf('task:coder-5'))
  })
}

test('a Group that comes after a late Lane moves it as little as anybody else, also without the retired', async () => {
  const swarm = laneSwarm({
    lanes: [{ name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'working' }], ['Search', { 'coder-2': 'working', 'rev-2': 'working' }]] }],
    lone: [['Notes', { 'coder-3': 'working', 'rev-3': 'working' }], ['Mail', { 'coder-4': 'working', 'rev-4': 'working' }], ...['Export', 'Import', 'Texts', 'Icons'].map((title, i) => [title, { [`coder-${i + 5}`]: 'working', [`rev-${i + 5}`]: 'working' }])],
  })
  const order = ['coder-3', 'rev-3', 'coder-4', 'rev-4', 'coder-1', 'rev-1', 'coder-2', 'rev-2', 'orchestrator-1', ...[5, 6, 7, 8].flatMap((n) => [`coder-${n}`, `rev-${n}`])]
  const full = told(swarm, order)
  const first = (n) => new Set(order.slice(0, n))
  for (const shows of [false, true]) {
    const has = (n) => ({ members: full.members.filter(({ name }) => name === LEAD || first(n).has(name)), member_groups: full.member_groups.filter(({ members }) => first(n).has(members[0])), posts: full.posts.slice(0, n) })
    const { env, pane } = await openGraph({ ...full, ...has(4) }, { shows })
    await seek(pane, 4)
    for (const n of [9, 17]) {
      Object.assign(env.backend.swarm('sw1'), { members: has(n).members, member_groups: has(n).member_groups })
      for (const post of full.posts.slice(n === 9 ? 4 : 9, n)) env.backend.addPost('sw1', post)
      await poll(env)
    }
    const seen = {}
    for (let k = 1; k <= 17; k += 1) {
      await seek(pane, k)
      staysPut(seen, places(pane), `post ${k}`)
      Object.assign(seen, places(pane))
    }
    assert.ok(LANE in seen && 'task:coder-8' in seen)
    await cleanup()
  }
})

/** A Swarm that is told by `events`, one post for each: a name joins, `-name` retires. `upTo(n)` is what the engine has
 *  after the first n of them. */
function growing(swarm, events) {
  const at = new Map(events.map((name, i) => [name, START + i + 1]))
  const upTo = (n) => {
    const there = new Set([LEAD, ...events.slice(0, n)])
    const members = swarm.members.filter(({ name }) => there.has(name)).map((entry) => ({ ...entry, created_at: at.get(entry.name) ?? START, ...(there.has(`-${entry.name}`) ? { killed_at: at.get(`-${entry.name}`), run_state: 'killed' } : {}) }))
    const member_groups = swarm.member_groups.map((group) => ({ ...group, members: group.members.filter((name) => there.has(name)) })).filter(({ members: names }) => names.length)
    return { members, member_groups, posts: events.slice(0, n).map((name) => ({ author: LEAD, text: name[0] === '-' ? 'go on' : `@${name} start` })) }
  }
  return { upTo, last: events.length }
}
/** Everything that has a place in the view on screen. A Group can have more than one ground in Mentions. */
const placesIn = (pane, view) => {
  if (view === 'colony') return { ...places(pane), ...antPlaces(pane) }
  const found = {}
  const times = new Map()
  for (const el of pane.querySelectorAll('[data-mentions-node], [data-mentions-task], [data-mentions-lane]')) {
    const id = el.getAttribute('data-mentions-node') ?? el.getAttribute('data-mentions-task') ?? el.getAttribute('data-mentions-lane')
    times.set(id, (times.get(id) ?? 0) + 1)
    found[times.get(id) > 1 ? `${id}, ground ${times.get(id)}` : id] = ['left', 'top', 'width', 'height'].map((side) => el.style[side]).join(' ')
  }
  return found
}
/** `placesIn` without the ants of the Groups in no Lane, which stand closer together for a new one, as in a Swarm without Lanes. */
const placesOfLanes = (pane, view) => {
  const now = placesIn(pane, view)
  for (const el of pane.querySelectorAll('[data-colony-ant]')) if (['task:coder-5', 'task:coder-8', 'tasks:none'].includes(el.getAttribute('data-colony-ant-cell'))) delete now[el.getAttribute('data-colony-ant')]
  return now
}
const step = (pane, control) => click(req(pane, `[data-replay-control="${control}"]`))
const retiredSwitch = (pane) => click(req(pane, '[data-mentions-toggle="hide-retired"]'))
async function grow(env, story, from, to) {
  const { posts, ...now } = story.upTo(to)
  Object.assign(env.backend.swarm('sw1'), now)
  for (const post of posts.slice(from)) env.backend.addPost('sw1', post)
  await poll(env)
}

const BEGUN = ['coder-1', 'rev-1', 'rev-2', 'coder-2', 'rev-3', 'orchestrator-1', 'coder-5', 'rev-7', 'coder-3', 'rev-4', 'coder-4', 'rev-5', 'orchestrator-2']
const begunWith = ({ login = {}, search = {}, exports = {}, notes = {}, lanes = [], lone = [], direct = {} } = {}) => laneSwarm({
  lanes: [
    { name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'working', 'rev-2': 'working', ...login }], ['Search', { 'coder-2': 'accepted', 'rev-3': 'done', ...search }]] },
    { name: 'orchestrator-2', pieces: [['Export', { 'coder-3': 'working', 'rev-4': 'working', ...exports }], ['Import', { 'coder-4': 'working', 'rev-5': 'working' }]] },
    ...lanes.filter(({ isMore }) => !isMore),
  ].map((lane) => ({ ...lane, pieces: [...lane.pieces, ...lanes.filter(({ isMore, name }) => isMore && name === lane.name).flatMap(({ pieces }) => pieces)] })),
  lone: [['Notes', { 'coder-5': 'working', 'rev-7': 'working', ...notes }], ...lone],
  direct,
})
const MAIL = { name: 'orchestrator-3', pieces: [['Mail', { 'coder-6': 'working', 'rev-8': 'working' }], ['Texts', { 'coder-7': 'working', 'rev-9': 'working' }]] }
const MAIL_JOINS = ['coder-6', 'rev-8', 'coder-7', 'rev-9', 'orchestrator-3']
/** What can join a paused Replay: the Swarm at its end, and the posts of each poll. */
const JOINS = {
  'a verifier in a Group of three': [begunWith({ login: { 'rev-6': 'working' } }), [['rev-6']]],
  'a verifier in a Group of two': [begunWith({ exports: { 'rev-6': 'working' } }), [['rev-6']]],
  'a scout': [begunWith({ login: { 'scout-1': 'working' } }), [['scout-1']]],
  'two at once': [begunWith({ login: { 'rev-6': 'working' }, search: { 'scout-1': 'working' } }), [['rev-6', 'scout-1']]],
  'two, one after the other': [begunWith({ login: { 'rev-6': 'working', 'scout-1': 'working' } }), [['rev-6'], ['scout-1']]],
  'a verifier in a finished Group': [begunWith({ search: { 'rev-6': 'working', 'rev-8': 'done' } }), [['rev-6', 'rev-8']]],
  'a new Lane, then a verifier in it': [begunWith({ lanes: [{ ...MAIL, pieces: [['Mail', { ...MAIL.pieces[0][1], 'scout-2': 'working', 'rev-6': 'working' }], MAIL.pieces[1]] }] }), [MAIL_JOINS, ['scout-2'], ['rev-6']]],
  'a new Lane, then a lone Group and a verifier in that': [begunWith({ lanes: [MAIL], lone: [['Icons', { 'coder-8': 'working', 'rev-6': 'working', 'scout-1': 'working', 'scout-2': 'working' }]] }), [MAIL_JOINS, ['coder-8', 'rev-6'], ['scout-1', 'scout-2']]],
  'a lone Group, then a new Lane': [begunWith({ lanes: [MAIL], lone: [['Icons', { 'coder-8': 'working', 'rev-6': 'working' }]] }), [['coder-8', 'rev-6'], MAIL_JOINS]],
  'a verifier in a Lane, then a lone Group': [begunWith({ exports: { 'rev-6': 'working' }, lone: [['Icons', { 'coder-8': 'working', 'rev-8': 'working' }]] }), [['rev-6'], ['coder-8', 'rev-8']]],
  'a Group for a Lane that is there': [begunWith({ lanes: [{ name: 'orchestrator-1', isMore: true, pieces: [['Mail', { 'coder-6': 'working', 'rev-6': 'working' }]] }] }), [['coder-6', 'rev-6']]],
  'two Members in no Group': [begunWith({ direct: { 'scout-1': 'working', 'scout-2': 'working' } }), [['scout-1'], ['scout-2']]],
  'a lone Group before a new Lane, in one poll': [begunWith({ lanes: [MAIL], lone: [['Icons', { 'coder-8': 'working', 'rev-6': 'working' }]] }), [['coder-8', 'rev-6', ...MAIL_JOINS]]],
}

for (const [what, [swarm, polls]] of Object.entries(JOINS)) for (const view of ['colony', 'mentions']) {
  test(`${what}: a join never moves a paused Replay, nor a Lane on the way there and back (${view})`, async () => {
    const runs = [[380, BEGUN.length, false], [720, 9, true], [720, BEGUN.length, false], [380, 9, true]]
    for (const [width, paused, shows] of runs.slice(0, what.startsWith('a verifier in a Group') ? 4 : 2)) {
      const story = growing(swarm, [...BEGUN, ...polls.flat()])
      const where = `${width} px, ${shows ? 'with' : 'without'} the retired, post ${paused}`
      const { env, pane } = await openGraph(story.upTo(BEGUN.length), { view, width, shows })
      await seek(pane, paused)
      const before = placesIn(pane, view)
      let n = BEGUN.length
      for (const some of polls) {
        await grow(env, story, n, n + some.length)
        n += some.length
        assert.deepEqual(placesIn(pane, view), before, `${where}, after ${some}`)
      }
      await retiredSwitch(pane)
      await retiredSwitch(pane)
      assert.deepEqual(placesIn(pane, view), before, `${where}, Hide retired switched twice`)
      const seen = placesOfLanes(pane, view)
      for (const control of ['forward', 'back']) for (let k = 0; k < n - paused; k += 1) {
        await step(pane, control)
        const now = placesOfLanes(pane, view)
        staysPut(seen, now, `${where}, ${control} ${k}`)
        Object.assign(seen, now)
      }
      assert.deepEqual(placesIn(pane, view), before, `${where}, back`)
      await cleanup()
    }
  })
}

test('a verifier that joined a Lane during a Replay counts in its Group, and has an ant after Follow and in a new Replay', async () => {
  const [swarm] = JOINS['a verifier in a Group of three']
  const story = growing(swarm, [...BEGUN, 'rev-6'])
  for (const shows of [false, true]) {
    const { env, pane } = await openGraph(story.upTo(BEGUN.length), { shows })
    await seek(pane, BEGUN.length)
    await grow(env, story, BEGUN.length, story.last)
    await seek(pane, story.last)
    assert.equal(antsIn(pane, 'task:coder-1').includes('rev-6'), false)
    assert.equal(textOf(button(pane, 'task:coder-1')).startsWith('Login (4 '), true, textOf(button(pane, 'task:coder-1')))
    await click(button(pane, 'task:coder-1'))
    assert.equal(all(pane, '[data-colony-card-row]', 'data-colony-card-row').includes('rev-6'), true)
    await step(pane, 'live')
    assert.deepEqual(antsIn(pane, 'task:coder-1'), ['coder-1', 'rev-1', 'rev-2', 'rev-6'])
    const live = places(pane)
    await seek(pane, story.last)
    assert.equal(antsIn(pane, 'task:coder-1').includes('rev-6'), true)
    for (const id of [LANE, 'task:coder-1', 'task:coder-2', 'lane:orchestrator-2', 'task:coder-3']) assert.equal(places(pane)[id], live[id], id)
    await cleanup()
  }
})

test('in Mentions a verifier that joined a Lane during a Replay stands below all others from its own post on', async () => {
  const [swarm] = JOINS['a verifier in a Group of three']
  const story = growing(swarm, [...BEGUN, 'rev-6'])
  for (const shows of [false, true]) {
    const { env, pane } = await openGraph(story.upTo(BEGUN.length), { view: 'mentions', shows })
    await seek(pane, BEGUN.length)
    await grow(env, story, BEGUN.length, story.last)
    await seek(pane, story.last)
    assert.deepEqual([...nodes(pane)].sort(), [LEAD, ...BEGUN, 'rev-6'].sort(), 'each Member once')
    const topOf = (name) => styled(req(pane, `[data-mentions-node="${name}"]`)).y1
    for (const name of BEGUN) assert.ok(topOf('rev-6') > topOf(name), name)
    await cleanup()
  }
})

for (const view of ['colony', 'mentions']) {
  test(`a retirement moves no paused Replay, and at its own post a Lane closes up only without the retired (${view})`, async () => {
    const story = growing(begunWith({ login: { 'rev-6': 'working' } }), [...BEGUN, 'rev-6', '-rev-1', '-rev-2', '-rev-6'])
    for (const width of [380, 720]) for (const shows of [false, true]) {
      const { env, pane } = await openGraph(story.upTo(14), { view, width, shows })
      await seek(pane, 14)
      const before = placesIn(pane, view)
      await grow(env, story, 14, story.last)
      assert.deepEqual(placesIn(pane, view), before, `${width} px, paused`)
      await seek(pane, story.last)
      const after = placesIn(pane, view)
      if (shows) assert.deepEqual(after, before, `${width} px, at the end`)
      else {
        const below = view === 'colony' ? 'lane:orchestrator-2' : 'coder-3'
        const topOf = (all_) => (view === 'colony' ? Number(all_[below].match(/[\d.]+/g)[1]) : parseFloat(all_[below].split(' ')[1]))
        assert.ok(topOf(after) < topOf(before), `${width} px: ${after[below]} above ${before[below]}`)
        assert.equal('rev-6' in after, false)
      }
      await seek(pane, 14)
      assert.deepEqual(placesIn(pane, view), before, `${width} px, back`)
      await cleanup()
    }
  })
}

test('a Group in no Lane that needs a second row of ants moves a new Lane below it, at the post of the join and only without the retired', async () => {
  const more = ['rev-10', 'rev-11']
  const swarm = begunWith({ notes: Object.fromEntries(more.map((name) => [name, 'working'])), lanes: [MAIL] })
  const story = growing(swarm, [...BEGUN, ...MAIL_JOINS, ...more])
  const joined = BEGUN.length + MAIL_JOINS.length
  for (const shows of [false, true]) {
    const { env, pane } = await openGraph(story.upTo(BEGUN.length), { shows })
    await seek(pane, BEGUN.length)
    await grow(env, story, BEGUN.length, joined)
    await seek(pane, joined)
    const before = placesIn(pane, 'colony')
    await grow(env, story, joined, story.last)
    assert.deepEqual(placesIn(pane, 'colony'), before, 'paused')
    await seek(pane, story.last)
    const after = placesIn(pane, 'colony')
    for (const id of [LANE, 'task:coder-1', 'lane:orchestrator-2', 'task:coder-4']) assert.equal(after[id], before[id], id)
    assert.equal(after['lane:orchestrator-3'] === before['lane:orchestrator-3'], shows)
    await seek(pane, joined)
    assert.deepEqual(placesIn(pane, 'colony'), before, 'back')
    await cleanup()
  }
})

test('a retired Member leaves a new Lane where it is, and the map does not get shorter above it some posts later', async () => {
  const quiet = Array.from({ length: 30 }, (_, i) => `scout-${i + 10}`)
  const notes = Object.fromEntries(['rev-10', 'rev-11', 'rev-12'].map((name) => [name, 'working']))
  const swarm = begunWith({ notes, lanes: [{ ...MAIL, pieces: MAIL.pieces }], direct: Object.fromEntries(quiet.map((name) => [name, 'working'])) })
  // Only the quiet ones that this story needs as posts: they are known to nobody.
  swarm.members = swarm.members.filter(({ name }) => !quiet.includes(name))
  const story = growing(swarm, [...BEGUN, 'rev-10', 'rev-11', 'rev-12', ...MAIL_JOINS, '-rev-10', '-rev-11', '-rev-12', ...quiet])
  const begun = BEGUN.length + 3
  for (const width of [380, 720]) {
    const { env, pane } = await openGraph(story.upTo(begun), { width })
    await seek(pane, begun)
    await grow(env, story, begun, story.last)
    await seek(pane, begun + MAIL_JOINS.length)
    const before = places(pane)
    for (let k = begun + MAIL_JOINS.length; k <= story.last; k += k < story.last - 12 ? 4 : 1) {
      await seek(pane, k)
      assert.equal(places(pane)['lane:orchestrator-3'], before['lane:orchestrator-3'], `${width} px, post ${k}`)
    }
    await cleanup()
  }
})

test('without a new Lane the map still gets shorter some posts after a retirement, and not with it', async () => {
  const more = ['rev-10', 'rev-11', 'rev-12']
  const story = growing(begunWith({ notes: Object.fromEntries(more.map((name) => [name, 'working'])) }), [...BEGUN, ...more, ...more.map((name) => `-${name}`), ...Array.from({ length: 26 }, (_, i) => `quiet-${i}`)])
  const { pane } = await openGraph(story.upTo(story.last))
  const formAt = async (k) => { await seek(pane, k); return places(pane)['task:coder-5'] }
  const high = await formAt(BEGUN.length + 3)
  assert.equal(await formAt(BEGUN.length + 6), high)
  assert.notEqual(await formAt(story.last), high)
})

test('somebody who joins a Group of a Lane that has retired as a whole gets a place at the end, and moves nobody', async () => {
  const story = growing(begunWith({ login: { 'rev-6': 'working' } }), [...BEGUN, '-coder-1', '-rev-1', '-rev-2', 'rev-6', '-coder-2'])
  for (const view of ['colony', 'mentions']) {
    const { env, pane } = await openGraph(story.upTo(BEGUN.length), { view })
    await seek(pane, BEGUN.length)
    await grow(env, story, BEGUN.length, story.last)
    await seek(pane, 16)
    const before = placesIn(pane, view)
    assert.equal('task:coder-1' in before, false)
    await seek(pane, 17)
    const after = placesIn(pane, view)
    staysPut(before, after, view)
    const topOf = (id) => (view === 'colony' ? Number(after[id].match(/[\d.]+/g)[1]) : parseFloat(after[id].split(' ')[1]))
    const [own, others] = view === 'colony' ? ['task:coder-1', ['lane:orchestrator-2', 'task:coder-4', 'task:coder-5']] : ['rev-6', ['coder-4', 'coder-5']]
    for (const id of others) assert.ok(topOf(own) > topOf(id), `${view}: ${own} below ${id}`)
    await cleanup()
  }
})

test('a pane that gets another width while a Replay is paused lays out once more, and then a join moves nothing', async () => {
  const saved = window.ResizeObserver
  let resize = null
  globalThis.ResizeObserver = window.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} disconnect() {} }
  cleanups.push(() => { globalThis.ResizeObserver = window.ResizeObserver = saved })
  const to = async (width) => { await act(async () => resize([{ contentRect: { width } }])); await settle() }
  const [swarm] = JOINS['a verifier in a Group of three']
  const story = growing(swarm, [...BEGUN, 'rev-6'])
  for (const view of ['colony', 'mentions']) for (const shows of [false, true]) {
    const { env, pane } = await openGraph(story.upTo(BEGUN.length), { view, shows, width: 720 })
    await to(720)
    await seek(pane, BEGUN.length)
    const wide = placesIn(pane, view)
    await to(380)
    const narrow = placesIn(pane, view)
    assert.notDeepEqual(narrow, wide)
    await grow(env, story, BEGUN.length, story.last)
    assert.deepEqual(placesIn(pane, view), narrow, view)
    await cleanup()
  }
})

// == Mentions =====================================================================================

const nodes = (pane) => all(pane, '[data-mentions-node]', 'data-mentions-node')
const styled = (el) => { const [x, y, w, hh] = ['left', 'top', 'width', 'height'].map((side) => parseFloat(el.style[side])); return { x1: x, y1: y, x2: x + w, y2: y + hh } }

for (const [language, word] of [['en', 'Sub-coordinator'], ['pt-BR', 'Subcoordenador']]) {
  test(`in Mentions the sub-coordinator stands under its word above its Groups, on one ground with them (${language})`, async () => {
    for (const width of [380, 720]) {
      const { pane } = await openGraph(STORIES.two(), { view: 'mentions', language, width })
      assert.deepEqual(nodes(pane), [LEAD, 'orchestrator-1', 'coder-1', 'rev-1', 'orchestrator-2', 'coder-3', 'rev-3', 'coder-4', 'rev-4'])
      assert.equal(textOf(req(pane, `[data-mentions-task-title="${LANE}"]`)), word)
      assert.deepEqual(all(pane, '[data-mentions-lane]', 'data-mentions-lane'), [LANE, 'lane:orchestrator-2'])
      const ground = styled(req(pane, `[data-mentions-lane="${LANE}"]`))
      const inside = [...pane.querySelectorAll('[data-mentions-node], [data-mentions-task-btn], [data-mentions-task]')].filter((el) => over(styled(el), ground) > 0).map((el) => el.getAttribute('data-mentions-node') ?? el.getAttribute('data-mentions-task-btn') ?? el.getAttribute('data-mentions-task'))
      assert.deepEqual([...new Set(inside)].sort(), ['coder-1', 'orchestrator-1', 'rev-1', 'task:coder-1', 'task:coder-2'], `${width} px`)
      assert.equal(styled(req(pane, '[data-mentions-node="orchestrator-1"]')).y1 < styled(req(pane, '[data-mentions-node="coder-1"]')).y1, true)
      await cleanup()
    }
  })
}

test('in Mentions a lone Group never stands on the ground of a Lane, also where there is room beside its last Group', async () => {
  const { pane } = await openGraph(laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [1, 2, 3].map((n) => [`Piece ${n}`, { [`coder-${n}`]: 'working', [`rev-${n}`]: 'working' }]) }], lone: [['Notes', { 'coder-4': 'working', 'rev-4': 'working' }]] }), { view: 'mentions', width: 720 })
  const ground = styled(req(pane, `[data-mentions-lane="${LANE}"]`))
  const boxOfNode = (name) => styled(req(pane, `[data-mentions-node="${name}"]`))
  assert.ok(over(boxOfNode('coder-3'), ground) > 0)
  assert.ok(boxOfNode('coder-4').y1 >= ground.y2)
})

for (const shows of [true, false]) {
  test(`in Mentions a Lane comes in Replay with its first post, and nobody in it moves on the way or back (${shows ? 'with' : 'without'} the retired)`, async () => {
    const lone = () => told(STORIES.beside(), ['coder-1', 'rev-1', 'coder-2', 'rev-2', 'orchestrator-1', 'coder-5', 'rev-5', 'scout-1'])
    for (const width of [380, 720]) for (const make of [twoTold, lone]) {
      const story = make()
      const { pane } = await openGraph(story, { view: 'mentions', width, shows })
      const read = () => Object.fromEntries([...pane.querySelectorAll('[data-mentions-node], [data-mentions-task], [data-mentions-lane]')].map((el) => [el.getAttribute('data-mentions-node') ?? el.getAttribute('data-mentions-task') ?? el.getAttribute('data-mentions-lane'), ['left', 'top', 'width', 'height'].map((side) => el.style[side]).join(' ')]))
      const live = read()
      const inLane = new Set([LEAD, ...story.members.filter(({ name, manager }) => /^orch/.test(name) || manager).flatMap(({ name }) => [name, `task:${name}`, `lane:${name}`])])
      if (make === lone) for (const id of ['rev-5', 'task:rev-5']) inLane.delete(id) // led by a producer of no Lane
      const seen = {}
      for (const k of [...Array(story.last + 1).keys(), ...[...Array(story.last).keys()].reverse()]) {
        await seek(pane, k)
        const now = shows ? read() : Object.fromEntries(Object.entries(read()).filter(([id]) => inLane.has(id)))
        assert.equal(LANE in now, k >= 1, `post ${k}`)
        if (make === twoTold) assert.equal('lane:orchestrator-2' in now, k >= 6, `post ${k}`)
        staysPut(seen, now, `${width} px, post ${k}`)
        Object.assign(seen, now)
      }
      for (const id of [LEAD, LANE, 'orchestrator-1', 'coder-1', 'rev-1', 'task:coder-1']) assert.equal(seen[id].split(' ').slice(0, 2).join(), live[id].split(' ').slice(0, 2).join(), id)
      await cleanup()
    }
  })
}

test('in Mentions without the retired a Replay keeps a place only in the Lanes: a lone Group closes up when somebody retires', async () => {
  const crew = { 'coder-5': 'working', 'rev-5': 'retired', 'rev-6': 'working' }
  const swarm = laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'working' }], ['Search', { 'coder-2': 'working', 'rev-2': 'working' }]] }], lone: [['Notes', crew]] })
  const story = told(swarm, ['coder-1', 'rev-1', 'coder-2', 'rev-2', 'orchestrator-1', 'coder-5', 'rev-5', 'rev-6'], { 'rev-5': 9 })
  const { pane } = await openGraph(story, { view: 'mentions' })
  const topOf = (name) => styled(req(pane, `[data-mentions-node="${name}"]`)).y1
  await seek(pane, 8)
  assert.deepEqual([topOf('rev-5') === topOf('coder-5'), topOf('rev-6') > topOf('coder-5')], [true, true])
  await seek(pane, story.last)
  assert.equal(has(pane, '[data-mentions-node="rev-5"]'), false)
  assert.equal(topOf('rev-6'), topOf('coder-5'))
})

test('no arrow runs behind a name or a title of a Lane', async () => {
  const swarm = STORIES.two()
  swarm.posts = [{ author: LEAD, text: '@orchestrator-1 @orchestrator-2 start' }, ...['coder-1', 'coder-2'].map((name) => ({ author: 'orchestrator-1', text: `@${name} start` })), ...['coder-3', 'coder-4'].map((name) => ({ author: 'orchestrator-2', text: `@${name} start` })), { author: 'coder-1', text: '@rev-1 look' }, { author: 'coder-4', text: '@orchestrator-2 @coder-1 done' }, { author: 'orchestrator-2', text: `@${LEAD} done` }]
  for (const width of [380, 720]) {
    const { pane } = await openGraph(swarm, { view: 'mentions', width })
    const things = [...pane.querySelectorAll('[data-mentions-node], [data-mentions-task-title], [data-mentions-task-btn]')].map((el) => [el.getAttribute('data-mentions-node') ?? el.getAttribute('data-mentions-task-title') ?? el.getAttribute('data-mentions-task-btn'), styled(el)])
    const edges = [...pane.querySelectorAll('[data-mentions-edge]')]
    assert.ok(edges.length >= 8, `${width} px: ${edges.length} arrows`)
    for (const edge of edges) {
      const [from, to] = edge.getAttribute('data-mentions-edge').split('->')
      const points = edge.getAttribute('d').match(/-?[\d.]+/g).map(Number)
      for (let i = 0; i + 3 < points.length; i += 2) for (let step = 0; step <= 20; step += 1) {
        const [x, y] = [points[i] + ((points[i + 2] - points[i]) * step) / 20, points[i + 1] + ((points[i + 3] - points[i + 1]) * step) / 20]
        for (const [name, box] of things) if (name !== from && name !== to) assert.ok(!(x > box.x1 + 1 && x < box.x2 - 1 && y > box.y1 + 1 && y < box.y2 - 1), `${width} px: ${from} to ${to} behind ${name}`)
      }
    }
    await cleanup()
  }
})
