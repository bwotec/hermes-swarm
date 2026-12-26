// The Graph by task in Replay: a Group is there from its first Member on, and nothing that is there moves. Never pass a
// DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { stubReducedMotion } from './colony-port.mjs'
import { captureMotion } from './motion.mjs'
import { act, cleanup, click, openPane, PLUGIN_PATH, settle, setup, showRetired, textOf, type } from './harness.mjs'
import { LEAD, lead, person } from './graph-tasks.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const has = (root, sel) => root.querySelector(sel) !== null
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))
const START = 1_800_000_000
const box = (pane) => req(pane, '[data-graph-by-task] input')
const show = (pane, view) => click(req(pane, `[data-graph-view="${view}"]`))
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const at = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((timer) => timer.ms > 1000).fn() }); await settle() }

// Whoever has the number k joins with post k. rev-2 retires with post 8.
const JOINS = { 'coder-1': 1, 'rev-1': 2, 'scout-1': 3, 'coder-2': 4, 'rev-3': 5, 'rev-2': 6, 'coder-3': 7, 'rev-4': 9 }
const GROUPS = { 'task:coder-1': ['coder-1', 'rev-1', 'rev-2'], 'task:coder-2': ['coder-2', 'rev-3'], 'task:coder-3': ['coder-3', 'rev-4'], 'tasks:none': ['scout-1'] }
const LAST = 10
function story() {
  const names = Object.entries(JOINS)
  const posts = Array.from({ length: LAST }, (_, i) => {
    const joining = names.find(([, k]) => k === i + 1)?.[0]
    return { author: LEAD, text: joining ? `@${joining} start` : 'go on' }
  })
  posts[LAST - 1] = { author: 'coder-3', text: '@rev-4 @coder-1 look' }
  return {
    members: [lead(), ...names.map(([name, k]) => person(name, name === 'rev-2' ? 'retired' : name.endsWith('-3') || name === 'rev-4' ? 'done' : 'working', { created_at: START + k, ...(name === 'rev-2' ? { killed_at: START + 8 } : {}) }))],
    member_groups: [{ title: 'Read the new format', members: [...GROUPS['task:coder-1']] }, { title: 'Undo a change', members: [...GROUPS['task:coder-2']] }, { title: 'The old reader', members: [...GROUPS['task:coder-3']] }],
    posts,
  }
}
async function openReplay({ view = 'colony', swarm = story(), ...options } = {}) {
  const env = await setup({ storage: { 'graph.byTask': true }, ...options, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  await showRetired(pane)
  await show(pane, view)
  await seek(pane, 0)
  return { env, pane }
}
const cellsThere = (k) => Object.keys(GROUPS).filter((id) => GROUPS[id].some((name) => JOINS[name] <= k)).sort()
const namesThere = (k) => Object.keys(JOINS).filter((name) => JOINS[name] <= k).sort()
/** Where each thing with attribute `name` stands. */
function placesOf(pane, name, read) {
  const places = {}
  // A Group with a late Member has two grounds.
  for (const el of pane.querySelectorAll(`[${name}]`)) places[`${el.getAttribute(name)}${el.getAttribute(name) in places ? ' again' : ''}`] = read(el)
  return places
}
const cellPlaces = (pane) => placesOf(pane, 'data-colony-cell', (el) => `${el.getAttribute('transform')} ${el.querySelector('polygon').getAttribute('points')}`)
const antPlaces = (pane) => placesOf(pane, 'data-colony-ant', (el) => el.style.transform)
const boxPlace = (el) => ['left', 'top', 'width', 'height'].map((side) => el.style[side]).join(' ')
const namePlaces = (pane) => placesOf(pane, 'data-mentions-node', boxPlace)
const groundPlaces = (pane) => placesOf(pane, 'data-mentions-task', boxPlace)
/** Compares what is in both. */
function staysPut(before, after, words) {
  for (const [key, place] of Object.entries(before)) if (key in after) assert.equal(after[key], place, `${words}: ${key}`)
}

test('at each post the Colony has the cells whose Group had a Member by then, and nothing moves, on the way and back', async () => {
  const { pane } = await openReplay()
  const [cells, ants] = [{}, {}]
  for (const k of [...Array(LAST + 1).keys(), ...Array(LAST + 1).keys()].map((k, i) => (i > LAST ? LAST - k : k))) {
    await seek(pane, k)
    // The Colony shows a whole second at once, so before the first post it has who came in the second of that post.
    const by = Math.max(k, 1)
    assert.deepEqual(all(pane, '[data-colony-cell]', 'data-colony-cell').filter((id) => id !== 'hub').sort(), cellsThere(by), `post ${k}`)
    assert.deepEqual(all(pane, '[data-colony-ant]', 'data-colony-ant').filter((name) => name !== LEAD).sort(), namesThere(by), `post ${k}`)
    assert.deepEqual(all(pane, '[data-colony-cell-btn]', 'data-colony-cell-btn').filter((id) => id !== 'hub').sort(), cellsThere(by))
    staysPut(cells, cellPlaces(pane), `post ${k}`)
    staysPut(ants, antPlaces(pane), `post ${k}`)
    Object.assign(cells, cellPlaces(pane))
    Object.assign(ants, antPlaces(pane))
  }
  assert.equal(Object.keys(cells).length, 5)
})

test('by task and by job the Colony shows the same Members at each post', async () => {
  const { pane } = await openReplay()
  const shown = async () => {
    const list = []
    for (let k = 0; k <= LAST; k += 1) {
      await seek(pane, k)
      list.push(all(pane, '[data-colony-ant]', 'data-colony-ant').sort().join())
    }
    return list
  }
  const byTask = await shown()
  await click(box(pane))
  assert.deepEqual(byTask, await shown())
})

test('a cell of the past says how its Group stood then, and never folds', async () => {
  const { pane } = await openReplay()
  await seek(pane, 1)
  assert.match(textOf(req(pane, '[data-colony-cell-btn="task:coder-1"]')), /^Read the new format \(1 (running|waiting)\)$/)
  await seek(pane, 7)
  assert.match(textOf(req(pane, '[data-colony-cell-btn="task:coder-1"]')), /^Read the new format \((?!.*retired).*\)$/)
  await seek(pane, LAST)
  assert.match(textOf(req(pane, '[data-colony-cell-btn="task:coder-1"]')), /1 retired\)$/)
  assert.ok(all(pane, '[data-colony-ant-cell="task:coder-3"]', 'data-colony-ant').includes('rev-4'), 'finished today, and still open here')
})

test('at each post Mentions has the grounds whose Group had a Member by then, and nothing moves', async () => {
  const { pane } = await openReplay({ view: 'mentions' })
  const [names, grounds] = [{}, {}]
  const height = req(pane, '[data-mentions-graph]').style.height
  for (let k = 0; k <= LAST; k += 1) {
    await seek(pane, k)
    assert.deepEqual(all(pane, '[data-mentions-node]', 'data-mentions-node').filter((name) => name !== LEAD).sort(), namesThere(k), `post ${k}`)
    assert.deepEqual(all(pane, '[data-mentions-task]', 'data-mentions-task').sort(), cellsThere(k).filter((id) => id !== 'tasks:none'), `post ${k}`)
    assert.deepEqual(all(pane, '[data-mentions-task-title]', 'data-mentions-task-title').sort(), cellsThere(k), `post ${k}`)
    staysPut(names, namePlaces(pane), `post ${k}`)
    staysPut(grounds, groundPlaces(pane), `post ${k}`)
    Object.assign(names, namePlaces(pane))
    Object.assign(grounds, groundPlaces(pane))
    assert.equal(req(pane, '[data-mentions-graph]').style.height, height)
  }
  const last = namePlaces(pane)
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  assert.equal('rev-2' in namePlaces(pane), false)
  // Those who stay close up, as in the live map, and stand where they were once the retired are back.
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  assert.deepEqual(namePlaces(pane), last)
})

test('the next Members have a dimmed place on the map by task, where they then stand', async () => {
  const { pane } = await openReplay({ view: 'mentions' })
  await seek(pane, 1)
  const dimmed = placesOf(pane, 'data-mentions-later', boxPlace)
  assert.ok('rev-1' in dimmed && !('coder-1' in dimmed))
  await seek(pane, 2)
  assert.equal(namePlaces(pane)['rev-1'], dimmed['rev-1'])
})

test('changing the checkbox keeps the post, the view, the card and the focus, and the marks are the ones of the live map', async () => {
  const { env, pane } = await openReplay()
  await seek(pane, 6)
  await click(req(pane, '[data-colony-cell-btn="task:coder-2"]'))
  box(pane).focus()
  await click(box(pane))
  assert.equal(at(pane), '6')
  assert.equal(req(pane, '[data-colony-card]').getAttribute('data-colony-card'), 'job:Coder')
  assert.ok(all(pane, '[data-colony-cell]', 'data-colony-cell').includes('job:Researcher'))
  assert.equal(document.activeElement.type, 'checkbox')
  await click(box(pane))
  assert.equal(at(pane), '6')
  assert.equal(req(pane, '[data-colony-card]').getAttribute('data-colony-card'), 'task:coder-2')
  await click(box(pane))
  await click(req(pane, '[data-replay-control="live"]'))
  assert.equal(box(pane).checked, false)
  assert.equal(env.ctx.storage.get('graph.byTask', null), false)
})

test('the card and the focus of a cell that goes away leave it', async () => {
  const { pane } = await openReplay()
  await seek(pane, 5)
  await click(req(pane, '[data-colony-cell-btn="task:coder-2"]'))
  req(pane, '[data-colony-cell-btn="task:coder-2"]').focus()
  await seek(pane, 3)
  assert.equal(has(pane, '[data-colony-card]'), false)
  assert.equal(document.activeElement.getAttribute('data-colony-cell-btn'), 'hub')
})

for (const [view, places] of [['colony', (pane) => ({ ...cellPlaces(pane), ...antPlaces(pane) })], ['mentions', (pane) => ({ ...namePlaces(pane), ...groundPlaces(pane) })]]) {
  test(`what joins a running Replay comes at the end and moves nothing (${view})`, async () => {
    const { env, pane } = await openReplay({ view })
    await seek(pane, LAST)
    const before = places(pane)
    const swarm = env.backend.swarm('sw1')
    const late = [person('rev-5', 'working', { created_at: START + LAST + 1 }), person('coder-9', 'working', { created_at: START + LAST + 2 }), person('rev-9', 'working', { created_at: START + LAST + 3 })]
    swarm.members.push(...late)
    swarm.member_groups[0].members.push('rev-5')
    swarm.member_groups.push({ title: 'One more thing', members: ['coder-9', 'rev-9'] })
    for (const name of ['rev-5', 'coder-9', 'rev-9']) env.backend.addPost('sw1', { author: LEAD, text: `@${name} start` })
    await poll(env)
    staysPut(before, places(pane), 'with the news')
    await seek(pane, LAST + 3)
    staysPut(before, places(pane), 'at the last post')
    if (view === 'colony') {
      assert.ok('task:coder-9' in cellPlaces(pane))
      assert.match(textOf(req(pane, '[data-colony-cell-btn="task:coder-1"]')), /^Read the new format \((3 \w+|2 \w+ · 1 \w+) · 1 retired\)$/)
      await click(req(pane, '[data-colony-cell-btn="task:coder-1"]'))
      assert.ok(has(pane, '[data-colony-card-row="rev-5"]'))
    } else {
      assert.ok('rev-5' in namePlaces(pane) && 'coder-9' in namePlaces(pane))
      assert.equal([...pane.querySelectorAll('[data-mentions-task-title]')].filter((el) => textOf(el) === 'Read the new format').length, 2)
    }
  })
}

test('a title comes and goes with its own ground, also for a late Member and after several rewinds', async () => {
  const { env, pane } = await openReplay({ view: 'mentions' })
  await seek(pane, LAST)
  const swarm = env.backend.swarm('sw1')
  swarm.members.push(person('rev-5', 'working', { created_at: START + LAST + 1 }))
  swarm.member_groups[1].members.push('rev-5')
  env.backend.addPost('sw1', { author: LEAD, text: '@rev-5 start' })
  await poll(env)
  // A second one, in another answer, has a third ground.
  swarm.members.push(person('rev-6', 'working', { created_at: START + LAST + 2 }))
  swarm.member_groups[1].members.push('rev-6')
  env.backend.addPost('sw1', { author: LEAD, text: '@rev-6 start' })
  await poll(env)
  const tops = (sel, more) => [...pane.querySelectorAll(sel)].map((el) => parseFloat(el.style.top) + more).sort((a, b) => a - b)
  for (let round = 0; round < 3; round += 1) for (const k of [LAST + 2, 5, 0, LAST + 1, 3, LAST, 0]) {
    await seek(pane, k)
    const grounds = tops('[data-mentions-task="task:coder-2"]', 5)
    assert.equal(grounds.length, k < 4 ? 0 : 1 + Math.max(0, k - LAST), `post ${k}, round ${round}`)
    assert.deepEqual(tops('[data-mentions-task-title="task:coder-2"]', 0), grounds, `post ${k}, round ${round}`)
  }
})

for (const isReduced of [false, true]) {
  test(`the cell of a Group that comes ${isReduced ? 'is there at once with reduced motion' : 'lights up once'}`, async () => {
    if (isReduced) stubReducedMotion(true, cleanups)
    const motion = captureMotion(cleanups)
    const { pane } = await openReplay()
    await seek(pane, 3)
    motion.take()
    await click(req(pane, '[data-replay-control="forward"]'))
    assert.ok('task:coder-2' in cellPlaces(pane))
    const lit = motion.take().filter((item) => item.startsWith('join'))
    assert.deepEqual(lit, isReduced ? [] : ['join task:coder-2'])
    await show(pane, 'mentions')
    await show(pane, 'colony')
    assert.deepEqual(motion.take().filter((item) => item.startsWith('join task:')), [], 'not a second time')
  })
}

test('the layout has a place for each cell, whatever a Replay began with and whatever came later', async () => {
  const { colonyTaskLayout } = await import(new URL(`file://${PLUGIN_PATH}`).href)
  const cellOf = (i, isLate) => ({ id: `task:c${i}`, kind: i % 7 === 3 ? 'none' : 'open', title: `Piece of work number ${i} with a title of two lines`, shown: Array.from({ length: (i * 5) % 9 + 1 }, (_, n) => ({ name: `m-${i}-${n}` })), hidden: [], members: [], isLate })
  for (const width of [336, 380, 720, 1000, 1200]) for (let first = 0; first <= 20; first += 1) {
    let known = null
    for (let later = 0; later <= 25; later += 1) {
      const layout = colonyTaskLayout(Array.from({ length: first + later }, (_, i) => cellOf(i, i >= first)), width)
      const words = `${width} px, ${first} at the start, ${later} later`
      assert.equal(layout.cells.length, first + later, words)
      const boxes = layout.cells.map((geo) => ({ id: geo.id, x1: geo.x - geo.w / 2, x2: geo.x + geo.w / 2, y1: geo.y - geo.h / 2, y2: geo.y + geo.h / 2 }))
      for (const b of boxes) assert.ok(b.x1 >= 0 && b.x2 <= layout.width && b.y1 >= 0 && b.y2 <= layout.height, `${words}: ${b.id} is on the map`)
      if (known) known.forEach((b, i) => assert.deepEqual(boxes[i], b, `${words}: ${b.id} stays`))
      const latest = boxes.at(-1)
      for (const b of boxes.slice(0, -1)) assert.ok(latest.x1 >= b.x2 || b.x1 >= latest.x2 || latest.y1 >= b.y2 || b.y1 >= latest.y2, `${words}: ${latest.id} over ${b.id}`)
      known = boxes
    }
  }
})
