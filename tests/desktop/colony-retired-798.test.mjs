// Hide retired in the Colony: one choice for both views of the Graph, live and in Replay. Never pass a DOM node, document
// or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { mockGraphWidth, stubReducedMotion } from './colony-port.mjs'
import { PLUGIN_PATH, act, cleanup, click, openPane, settle, setup, textOf, type } from './harness.mjs'
import { LEAD, large, lead, person } from './graph-tasks.mjs'

const { replayCellOrders } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const has = (root, sel) => root.querySelector(sel) !== null
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))
const START = 1_800_000_000
const SWITCH = '[data-mentions-toggle="hide-retired"]'
const box = (pane) => req(pane, SWITCH)
const ticked = (pane) => box(pane).getAttribute('aria-checked') === 'true'
const show = (pane, view) => click(req(pane, `[data-graph-view="${view}"]`))
/** The Members `names` retire with a poll, and `more` come. */
const retire = async (env, names, more = []) => {
  const gone = { run_state: 'killed', killed_at: START + 16, state: 'retired', rule: 'member_killed' }
  env.backend.setMembers('sw1', [...env.backend.swarm('sw1').members.map((m) => (names.includes(m.name) ? { ...m, ...gone } : m)), ...more])
  await poll(env)
}
const groups = async (pane, isByTask) => { const mark = req(pane, '[data-graph-by-task] input'); if (mark.checked !== isByTask) await click(mark) }
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const live = (pane) => click(req(pane, '[data-replay-control="live"]'))
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((timer) => timer.ms > 1000).fn() }); await settle() }
const ants = (pane) => all(pane, '[data-colony-ant]', 'data-colony-ant').filter((name) => name !== LEAD).sort()
const cells = (pane) => all(pane, '[data-colony-cell]', 'data-colony-cell').filter((id) => id !== 'hub').sort()
const buttons = (pane) => all(pane, '[data-colony-cell-btn]', 'data-colony-cell-btn').filter((id) => id !== 'hub').sort()
const hiddenLine = (pane) => (has(pane, '[data-colony-hidden]') ? textOf(req(pane, '[data-colony-hidden] span')) : null)
const focused = () => { const el = document.activeElement; return el === document.body ? 'lost' : (['data-colony-cell-btn', 'data-colony-ant', 'data-colony-card-row', 'data-mentions-node', 'data-mentions-task-btn', 'data-mentions-toggle', 'data-replay-control'].map((name) => el.getAttribute(name)).find((value) => value !== null) ?? 'something else') }
const placeOf = (el) => /translate\((-?[\d.]+), (-?[\d.]+)\)/.exec(el.getAttribute('transform')).slice(1).map(Number)
const places = (pane) => Object.fromEntries([...pane.querySelectorAll('[data-colony-cell]')].map((el) => [el.getAttribute('data-colony-cell'), placeOf(el).join(' ')]))

async function openGraph(swarm, { view = 'colony', width = 380, more = [], ...options } = {}) {
  const stage = mockGraphWidth(width, cleanups)
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }, ...more] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  await stage.resize(width)
  if (view !== 'colony') await show(pane, view)
  return { env, pane, stage }
}

// Each Member of the story: the post with which it joins and the one with which it retires. rev-1 writes the post with
// which it retires.
const STAYS = { 'coder-1': [1, 8], 'rev-1': [2, 9], 'coder-2': [3], 'rev-2': [4, 11], 'coder-3': [5], 'rev-3': [6], 'scout-1': [7, 13], 'coder-4': [10], 'rev-4': [12] }
const GROUPS = { 'task:coder-1': ['coder-1', 'rev-1'], 'task:coder-2': ['coder-2', 'rev-2'], 'task:coder-3': ['coder-3', 'rev-3'], 'task:coder-4': ['coder-4', 'rev-4'], 'tasks:none': ['scout-1'] }
const JOB = { coder: 'job:Coder', rev: 'job:Reviewer', scout: 'job:Researcher' }
const LAST = 15
function story(over = {}) {
  const names = Object.entries(STAYS)
  const posts = Array.from({ length: LAST }, (_, i) => {
    const joining = names.find(([, [from]]) => from === i + 1)?.[0]
    return { author: LEAD, text: joining ? `@${joining} start` : 'go on' }
  })
  posts[8] = { author: 'rev-1', text: `@${LEAD} @coder-1 @coder-2 done` }
  return {
    members: [lead(), ...names.map(([name, [from, to]]) => person(name, to ? 'retired' : 'working', { created_at: START + from, ...(to ? { killed_at: START + to } : {}) }))],
    member_groups: [
      { title: 'Read the new format', members: [...GROUPS['task:coder-1']] },
      { title: 'Undo a change', members: [...GROUPS['task:coder-2']] },
      { title: 'The old reader', members: [...GROUPS['task:coder-3']] },
      { title: 'A last look', members: [...GROUPS['task:coder-4']] },
    ],
    posts,
    ...over,
  }
}
/** Who is in the Swarm at post `k`, and who wrote that post. */
const there = (k) => Object.keys(STAYS).filter((name) => STAYS[name][0] <= Math.max(k, 1) && ((STAYS[name][1] ?? Infinity) > k || (k === 9 && name === 'rev-1'))).sort()
const gone = (k) => Object.values(STAYS).filter(([, to]) => to <= k).length
const cellsOf = (names, isByTask) => [...new Set(names.map((name) => (isByTask ? Object.keys(GROUPS).find((id) => GROUPS[id].includes(name)) : JOB[name.split('-')[0]])))].sort()
/** `n` Members who retired and `at` who work, in no Group. */
const crowd = (n, at, over = {}) => ({
  members: [lead(), ...Array.from({ length: n + at }, (_, i) => person(`${i % 2 ? 'rev' : 'coder'}-${i + 1}`, i < n ? 'retired' : 'working'))],
  posts: [{ author: LEAD, text: 'go' }],
  ...over,
})

// ---- the switch ----

for (const [language, words, line, button] of [['en', 'Hide retired · 4', '4 retired are hidden.', 'Show retired'], ['pt-BR', 'Ocultar encerrados · 4', '4 encerrados estão ocultos.', 'Mostrar encerrados']]) {
  test(`the Colony has the switch of Mentions in the same place, by task and by job, live and in Replay (${language})`, async () => {
    const { pane } = await openGraph(story(), { language })
    const look = () => {
      const el = box(pane)
      const row = el.closest('div')
      return [textOf(el), el.getAttribute('role'), row.getAttribute('style'), row.previousElementSibling.hasAttribute('data-replay-options'), row.querySelector(SWITCH) === row.querySelector('button')]
    }
    const seen = []
    for (const isLive of [true, false]) {
      if (!isLive) await seek(pane, LAST)
      for (const isByTask of [false, true]) {
        await groups(pane, isByTask)
        seen.push(look())
        await show(pane, 'mentions')
        seen.push(look())
        await show(pane, 'colony')
      }
    }
    assert.equal(seen.length, 8)
    for (const one of seen) assert.deepEqual(one, [words, 'switch', seen[1][2], true, true])
    assert.deepEqual([hiddenLine(pane), textOf(req(pane, '[data-colony-show-retired]'))], [line, button])
  })
}

test('the switch starts ticked in an active Swarm where somebody besides the Lead works, also in Replay, and else not', async () => {
  for (const [what, swarm, starts] of [
    ['a large Swarm', crowd(14, 5), true],
    ['a Swarm that fits the ring of Mentions', crowd(2, 2), true],
    ['only the Lead left', crowd(14, 0), false],
    ['a closed Swarm', crowd(14, 5, { state: 'closed' }), false],
    ['nobody retired', crowd(0, 14), true],
  ]) {
    const { env, pane } = await openGraph(swarm)
    const seen = [ticked(pane)]
    await show(pane, 'mentions')
    seen.push(ticked(pane))
    await seek(pane, 0)
    seen.push(ticked(pane))
    await show(pane, 'colony')
    seen.push(ticked(pane))
    assert.deepEqual(seen, [starts, starts, starts, starts], what)
    await cleanup(); env.unload(); cleanups.splice(0).reverse().forEach((fn) => fn())
  }
})

test('one choice holds in both views, live and in Replay, by task and by job, through posts, new Members and retirements', async () => {
  const other = { id: 'sw2', title: 'Other', ...crowd(14, 5) }
  const { env, pane } = await openGraph(story(), { more: [other] })
  const everywhere = async () => {
    const seen = []
    for (const move of [() => live(pane), () => seek(pane, 10)]) for (const view of ['colony', 'mentions']) {
      await move(); await show(pane, view)
      for (const isByTask of [false, true]) { await groups(pane, isByTask); seen.push(ticked(pane)) }
    }
    await show(pane, 'colony')
    return [...new Set(seen)]
  }
  // Chosen in the live Colony.
  await click(box(pane))
  assert.deepEqual(await everywhere(), [false])
  // Chosen in Replay.
  await click(box(pane))
  assert.deepEqual(await everywhere(), [true])
  await seek(pane, 5); await show(pane, 'mentions'); await click(box(pane))
  assert.deepEqual(await everywhere(), [false])

  env.backend.addPost('sw1', { author: 'coder-2', text: `@${LEAD} news` })
  await retire(env, ['coder-3'], [person('rev-9', 'working', { created_at: START + 16 })])
  assert.deepEqual(await everywhere(), [false])
  const back = () => click([...pane.querySelectorAll('button')].find((el) => textOf(el) === 'Swarms'))
  await back(); await click(req(pane, '[data-swarm-row="sw2"]')); await env.tick(); await click(req(pane, '[data-tab="graph"]'))
  assert.equal(ticked(pane), true, 'the other Swarm has its own')
  await back(); await click(req(pane, '[data-swarm-row="sw1"]')); await env.tick(); await click(req(pane, '[data-tab="graph"]'))
  assert.equal(ticked(pane), false)
  // A tick that was chosen stays, also when only the Lead is left.
  await live(pane); await click(box(pane))
  await retire(env, env.backend.swarm('sw1').members.map((m) => m.name).filter((name) => name !== LEAD))
  assert.deepEqual([ticked(pane), cells(pane), ants(pane)], [true, [], []])
})

// ---- who is drawn ----

test('live by task no cell, ant, +N or list holds a retired Member, and the older Groups are those with somebody there', async () => {
  const swarm = large(2, 12)
  // Of the finished Groups all but 1, 3, 5, 7, 9 and 11 have left; of those only the coder is still there.
  for (const m of swarm.members) {
    const g = m.name.startsWith('coder-') ? Number(m.name.slice(6)) : Math.ceil(Number(m.name.slice(4)) / 3)
    if (g <= 12 && (g % 2 === 0 || !m.name.startsWith('coder-'))) Object.assign(m, { run_state: 'killed', killed_at: START, state: 'retired', rule: 'member_killed' })
  }
  Object.assign(swarm.members.find((m) => m.name === 'rev-38'), { run_state: 'killed', killed_at: START, state: 'retired', rule: 'member_killed' })
  const { pane } = await openGraph(swarm)
  assert.equal(ticked(pane), true)
  await groups(pane, true)
  assert.deepEqual(cells(pane), ['task:coder-11', 'task:coder-13', 'task:coder-14', 'task:coder-5', 'task:coder-7', 'task:coder-9', 'tasks:older'].sort())
  assert.deepEqual(buttons(pane), cells(pane))
  assert.equal(ants(pane).includes('rev-38'), false)
  assert.equal(has(pane, '[data-colony-overflow-tip="task:coder-13"]'), false, 'no +N for who retired')
  assert.match(textOf(req(pane, '[data-colony-cell-btn="tasks:older"]')), /^2 older Groups/)
  await click(req(pane, '[data-colony-cell-btn="tasks:older"]'))
  assert.deepEqual(all(pane, '[data-task-row]', 'data-task-row').sort(), ['coder-1', 'coder-3'])
  // A Group that is opened shows who is there, on the map and on its card.
  await click(req(pane, '[data-colony-cell-btn="task:coder-5"]'))
  assert.deepEqual(all(pane, '[data-colony-ant-cell="task:coder-5"]', 'data-colony-ant'), ['coder-5'])
  assert.deepEqual(all(pane, '[data-colony-card-row]', 'data-colony-card-row'), ['coder-5'])
  // Mentions groups the same way.
  await show(pane, 'mentions')
  assert.match(textOf(req(pane, '[data-mentions-task-btn="tasks:older"]')), /^2 older Groups/)
})

test('live by job a job whose Members have all retired has no cell, and +N counts only who is there', async () => {
  const swarm = crowd(0, 0)
  swarm.members.push(...Array.from({ length: 30 }, (_, i) => person(`coder-${i + 1}`, i < 20 ? 'retired' : 'working')), ...Array.from({ length: 4 }, (_, i) => person(`rev-${i + 1}`, 'retired')), person('scout-1', 'working'))
  const { pane } = await openGraph(swarm)
  assert.deepEqual([cells(pane), buttons(pane)], [['job:Coder', 'job:Researcher'], ['job:Coder', 'job:Researcher']])
  const drawn = ants(pane).filter((name) => name.startsWith('coder-'))
  const tip = req(pane, '[data-colony-overflow-tip="job:Coder"]').getAttribute('title')
  assert.equal(drawn.length + tip.split('\n').length, 10)
  assert.deepEqual([...drawn, ...tip.match(/@[\w-]+/g).map((name) => name.slice(1))].filter((name) => Number(name.split('-')[1]) <= 20), [])
  const [a, b] = [places(pane)['job:Researcher'], (await click(box(pane)), places(pane)['job:Researcher'])]
  assert.notEqual(a, b, 'the cells close up')
})

for (const isByTask of [true, false]) {
  test(`in Replay a Member is there from its joining to its retirement, on the way and back, with the author of the post (${isByTask ? 'by task' : 'by job'})`, async () => {
    const { pane } = await openGraph(story())
    await groups(pane, isByTask)
    for (const k of [...Array(LAST + 1).keys(), ...[...Array(LAST + 1).keys()].reverse(), 9, 2, 14, 9, 0]) {
      await seek(pane, k)
      const names = there(k)
      assert.deepEqual([ants(pane), cells(pane), buttons(pane)], [names, cellsOf(names, isByTask), cellsOf(names, isByTask)], `post ${k}`)
      assert.equal(textOf(box(pane)), `Hide retired · ${gone(k)}`, `post ${k}`)
      const hidden = gone(k) - (k === 9 ? 1 : 0)
      assert.equal(hiddenLine(pane), hidden === 0 ? null : hidden === 1 ? '1 retired is hidden.' : `${hidden} retired are hidden.`, `post ${k}`)
    }
  })
}

test('in Replay the cell of an author who retires with the post on screen still stands in its place', async () => {
  const { pane } = await openGraph(story())
  await groups(pane, true)
  await seek(pane, 8)
  const before = places(pane)
  await seek(pane, 9)
  assert.deepEqual(places(pane), before)
  await seek(pane, 10)
  assert.equal('task:coder-1' in places(pane), false)
})

test('in Mentions too the author of the post on screen is drawn at the post with which it retires', async () => {
  const { pane } = await openGraph(story(), { view: 'mentions' })
  if (!ticked(pane)) await click(box(pane))
  for (const isByTask of [true, false]) {
    await groups(pane, isByTask)
    for (const k of [8, 9, 10]) {
      await seek(pane, k)
      assert.deepEqual(all(pane, '[data-mentions-node]', 'data-mentions-node').filter((name) => name !== LEAD).sort(), there(k), `post ${k}`)
    }
  }
})

test('in Mentions by task a Replay leaves no hole for those who have retired or are still to come', async () => {
  const { pane } = await openGraph(story(), { view: 'mentions' })
  if (!ticked(pane)) await click(box(pane))
  await groups(pane, true)
  await seek(pane, 14)
  const boxes = [...pane.querySelectorAll('[data-mentions-task]')].map((el) => [parseFloat(el.style.top), parseFloat(el.style.height)]).sort((a, b) => a[0] - b[0])
  assert.equal(boxes.length, 3)
  boxes.slice(1).forEach(([top], i) => assert.equal(top - boxes[i][0] - boxes[i][1], 18, 'one ground follows the other'))
})

test('in the ring of Mentions those who stay keep their places when somebody retires, and no arrow ends at nobody', async () => {
  const names = ['coder-1', 'rev-1', 'rev-2', 'coder-2', 'rev-3']
  const swarm = { members: [lead(), ...names.map((name) => person(name, 'working', { created_at: START - 5 }))], posts: names.flatMap((name, i) => [{ author: LEAD, text: `@${name} go` }, { author: name, text: `@${names[(i + 1) % 5]} look` }]) }
  const { env, pane } = await openGraph(swarm, { view: 'mentions' })
  const nodes = () => Object.fromEntries([...pane.querySelectorAll('[data-mentions-node]')].map((el) => [el.getAttribute('data-mentions-node'), `${el.style.left} ${el.style.top}`]))
  const endless = () => all(pane, '[data-mentions-edge]', 'data-mentions-edge').flatMap((key) => key.split('->')).filter((name) => !(name in nodes()))
  assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'ring')
  const before = nodes()
  await retire(env, ['rev-1', 'coder-2'])
  const now = nodes()
  assert.deepEqual([ticked(pane), Object.keys(now).sort()], [true, ['coder-1', LEAD, 'rev-2', 'rev-3']])
  for (const [name, place] of Object.entries(now)) assert.equal(place, before[name], name)
  assert.deepEqual([endless(), pane.querySelectorAll('[data-mentions-edge]').length], [[], 4])
  // In Replay the same: rev-1 and coder-2 retire with a post of the past.
  env.backend.setMembers('sw1', env.backend.swarm('sw1').members.map((m) => (m.killed_at ? { ...m, killed_at: START + (m.name === 'rev-1' ? 5 : 8) } : m)))
  await poll(env)
  const seen = {}
  for (const k of [10, 7, 4, 6, 9]) {
    await seek(pane, k)
    for (const [name, place] of Object.entries(nodes())) assert.equal(place, (seen[name] ??= place), `${name} at post ${k}`)
    assert.deepEqual(endless(), [], `post ${k}`)
  }
  assert.equal(Object.keys(seen).length, 6)
})

// ---- the numbers ----

test('the counts of tasks and the numbers of the Swarm are the same with and without the tick', async () => {
  const swarm = large(3, 20)
  swarm.members.forEach((m, i) => { if (m.name !== LEAD && i % 3) Object.assign(m, { run_state: 'killed', killed_at: START, state: 'retired', rule: 'member_killed' }) })
  swarm.plan = { threads: [{ title: 'All', tasks: swarm.member_groups.map(({ title, members }) => ({ title, owner: members[0] })) }] }
  const { pane } = await openGraph(swarm)
  const numbers = () => {
    const words = {}
    for (const el of pane.querySelectorAll('[data-colony-label]')) if (!['tasks:older', 'tasks:none'].includes(el.getAttribute('data-colony-label'))) words[el.getAttribute('data-colony-label')] = textOf(req(el, '[data-colony-count]'))
    return { words, tally: has(pane, '[data-colony-tally]') ? textOf(req(pane, '[data-colony-tally]')) : null, tabs: textOf(req(pane, '[role="tablist"]')), hub: textOf(req(pane, '[data-colony-cell-btn="hub"]')) }
  }
  for (const isReplay of [false, true]) for (const isByTask of [true, false]) {
    if (isReplay) await seek(pane, 60)
    await groups(pane, isByTask)
    assert.equal(ticked(pane), true)
    const [on, off] = [numbers(), (await click(box(pane)), numbers())]
    await click(box(pane))
    const what = `${isReplay ? 'Replay' : 'live'}, ${isByTask ? 'by task' : 'by job'}`
    assert.deepEqual([on.tally, on.tabs, on.hub], [off.tally, off.tabs, off.hub], what)
    if (isReplay && isByTask) assert.match(on.tally, /^2\d Groups/, 'the line above the map counts every Group')
    const shared = Object.keys(on.words).filter((id) => id in off.words)
    assert.ok(shared.length > 1, what)
    // In a Replay by task the words leave out the retired, as those of a live Group at work do.
    for (const id of shared) assert.equal(on.words[id], isReplay && isByTask ? off.words[id].replace(/ · \d+ retired$/, '') : off.words[id], `${what}: ${id}`)
  }
})

// ---- how the cells move ----

test('cells that come with the post with which others go take their places, in the order of their start', () => {
  const at = replayCellOrders([['a', 0, 5], ['b', 0, 5], ['c', 0, Infinity], ['d', 5, Infinity], ['e', 5, Infinity], ['f', 5, 8]].map(([id, from, to]) => ({ id, from, to })))
  assert.deepEqual(at, [{ k: 0, ids: ['a', 'b', 'c'] }, { k: 5, ids: ['d', 'e', 'c', 'f'] }, { k: 8, ids: ['d', 'e', 'c'] }])
})

/** A long Replay: Groups of three that come and go, with at most `most` at a time. */
function recording(groups = 40, most = 5) {
  const [members, member_groups, posts] = [[lead()], [], []]
  const [open, ends] = [[], new Map()]
  let k = 0
  const say = (text) => { k += 1; posts.push({ author: LEAD, text }) }
  for (let g = 1; g <= groups; g += 1) {
    const names = [`coder-${g}`, `rev-${2 * g - 1}`, `rev-${2 * g}`]
    for (const name of names) { say(`@${name} start`); members.push(person(name, 'retired', { created_at: START + k })) }
    member_groups.push({ title: `Piece ${g}${g % 3 ? ' of the work, with a longer title' : ''}`, members: names })
    open.push(names)
    for (let i = 0; i < (g * 7) % 4; i += 1) say('go on')
    // Not the oldest first.
    if (open.length >= most) { say('one is done'); for (const name of open.splice((g * 3) % open.length, 1)[0]) ends.set(name, k) }
  }
  for (const m of members) if (m.name !== LEAD) Object.assign(m, ends.has(m.name) ? { killed_at: START + ends.get(m.name) } : { run_state: 'running', killed_at: null, state: 'working', status: 'working', rule: 'active_run' })
  return { members, member_groups, posts }
}

for (const width of [360, 720]) for (const isByTask of [true, false]) {
  test(`in Replay the cells leave no hole and only the last one moves when another goes (${width} px, ${isByTask ? 'by task' : 'by job'})`, async () => {
    const { pane } = await openGraph(recording(), { width })
    await groups(pane, isByTask)
    let before = null
    let moves = 0
    const seen = []
    for (let k = 0; k <= 140; k += 1) {
      await seek(pane, k)
      const now = places(pane)
      seen.push(JSON.stringify(now))
      assert.equal(now.hub, before?.hub ?? now.hub, `post ${k}: the Lead stays`)
      if (before) {
        const went = Object.keys(before).filter((id) => !(id in now))
        const moved = Object.keys(now).filter((id) => id in before && before[id] !== now[id])
        moves += moved.length
        assert.ok(moved.length <= went.length, `post ${k}: ${moved.length} moved, ${went.length} went`)
        for (const id of moved) assert.ok(went.some((other) => before[other] === now[id]), `post ${k}: ${id} is not in the place of one that went`)
      }
      before = now
    }
    if (isByTask) assert.ok(moves > 5, `only ${moves} moves`)
    // The way back shows the same maps.
    for (const k of [139, 60, 138, 3, 77]) { await seek(pane, k); assert.equal(JSON.stringify(places(pane)), seen[k], `post ${k} again`) }
  })
}

test('a cell that moves glides once with its words, and with reduced motion nothing moves', async () => {
  for (const isReduced of [false, true]) {
    if (isReduced) stubReducedMotion(true, cleanups)
    const proto = window.Element.prototype
    const orig = proto.animate
    const calls = []
    proto.animate = function animate(frames, options) { calls.push([this.getAttribute('data-colony-cell') ?? this.getAttribute('data-colony-label'), frames, options]); return { cancel() {}, finish() {} } }
    cleanups.push(() => { if (orig === undefined) delete proto.animate; else proto.animate = orig })
    const { env, pane } = await openGraph(recording())
    await groups(pane, true)
    let [before, now, moved] = [null, null, []]
    for (let k = 1; moved.length === 0 && k <= 140; k += 1) {
      before = places(pane)
      calls.splice(0)
      await seek(pane, k)
      now = places(pane)
      if (k > 1) moved = Object.keys(now).filter((id) => id in before && before[id] !== now[id])
    }
    const glides = calls.filter(([id, frames]) => id && frames[0].transform)
    assert.deepEqual(glides.map(([id]) => id), isReduced ? [] : moved.flatMap((id) => [id, id]), 'the cell and its words')
    if (!isReduced) {
      const [x, y] = [0, 1].map((i) => Number((Number(before[moved[0]].split(' ')[i]) - Number(now[moved[0]].split(' ')[i])).toFixed(2)))
      const from = glides[0][1][0].transform.match(/-?[\d.]+/g).map(Number)
      assert.ok(Math.abs(from[0] - x) < 0.02 && Math.abs(from[1] - y) < 0.02, 'from where it stood')
      calls.splice(0)
      await click(box(pane)); await click(box(pane))
      assert.deepEqual(calls.filter(([id, frames]) => id && frames[0].transform), [], 'the switch moves nothing')
    }
    await cleanup(); env.unload(); cleanups.splice(0).reverse().forEach((fn) => fn())
  }
})

test('posts that join a Replay change nothing at the post on screen', async () => {
  const { env, pane } = await openGraph(recording(12))
  for (const isByTask of [true, false]) {
    await groups(pane, isByTask)
    const { posts } = env.backend.swarm('sw1')
    await seek(pane, posts.length - 3)
    const before = [places(pane), req(pane, '[data-colony-map]').style.height, req(pane, '[data-colony-map]').getAttribute('data-colony-radius')]
    const names = Array.from({ length: 4 }, (_, i) => `${isByTask ? 'coder' : 'scout'}-9${i}`)
    const swarm = env.backend.swarm('sw1')
    for (const name of names) {
      swarm.members.push(person(name, 'working', { created_at: START + swarm.posts.length + 1 }))
      swarm.member_groups.push({ title: `More of ${name}`, members: [name] })
      env.backend.addPost('sw1', { author: LEAD, text: `@${name} start` })
    }
    await poll(env)
    assert.deepEqual([places(pane), req(pane, '[data-colony-map]').style.height, req(pane, '[data-colony-map]').getAttribute('data-colony-radius')], before)
    await seek(pane, swarm.posts.length)
    assert.ok(names.every((name) => ants(pane).includes(name)))
  }
})

// ---- lines, cards and focus ----

test('no line ends at a Member who is hidden, and Show retired brings them back with the focus on the map', async () => {
  const swarm = crowd(0, 0)
  swarm.members.push(person('coder-1', 'working'), person('rev-1', 'retired'), person('rev-2', 'waiting', { waiting_on: ['rev-1'] }), person('rev-3', 'waiting', { waiting_on: ['coder-1'] }))
  const { env, pane } = await openGraph(swarm)
  const waits = () => all(pane, '[data-waiting-link]', 'data-waiting-link')
  assert.deepEqual(waits(), ['rev-3->coder-1'])
  env.backend.addPost('sw1', { author: 'coder-1', text: '@rev-1 @rev-2 look' })
  await poll(env)
  assert.deepEqual(all(pane, '[data-beam]', 'data-beam'), ['coder-1->rev-2'])
  const button = req(pane, '[data-colony-show-retired]')
  button.focus()
  await click(button)
  assert.deepEqual([ticked(pane), hiddenLine(pane), focused()], [false, null, 'hub'])
  assert.deepEqual(waits().sort(), ['rev-2->rev-1', 'rev-3->coder-1'])
})

test('the card and the focus of a Member or a cell that is hidden go on to a place that is there', async () => {
  const { env, pane } = await openGraph(story())
  // An ant: its cell has the focus.
  await groups(pane, true)
  req(pane, '[data-colony-ant="rev-4"]').focus()
  await retire(env, ['rev-4'])
  assert.equal(focused(), 'task:coder-4')
  // The row of a card whose cell goes: the card closes, and the focus goes to the Lead.
  await click(req(pane, '[data-colony-cell-btn="task:coder-4"]'))
  req(pane, '[data-colony-card-row="coder-4"]').focus()
  await retire(env, ['coder-4'])
  assert.deepEqual([has(pane, '[data-colony-card]'), focused()], [false, 'hub'])
  // The switch itself takes a card away.
  await click(box(pane))
  await click(req(pane, '[data-colony-cell-btn="task:coder-1"]'))
  assert.equal(has(pane, '[data-colony-card]'), true)
  box(pane).focus()
  await click(box(pane))
  assert.deepEqual([has(pane, '[data-colony-card]'), focused()], [false, 'hide-retired'])
  await click(box(pane))
  assert.equal(has(pane, '[data-colony-card]'), false, 'it does not open again with the retired')
  await click(box(pane))
  // In Replay a cell goes with its last Member.
  await seek(pane, 9)
  req(pane, '[data-colony-cell-btn="task:coder-1"]').focus()
  await click(req(pane, '[data-colony-cell-btn="task:coder-1"]'))
  await seek(pane, 10)
  assert.deepEqual([has(pane, '[data-colony-card]'), focused()], [false, 'hub'])
  await seek(pane, 9)
  assert.equal(has(pane, '[data-colony-card]'), false, 'it does not open again with its cell')
})

/** What a program focuses from now on, and whether it asks not to scroll. */
function watchFocus() {
  const proto = window.HTMLElement.prototype
  const { focus } = proto
  const calls = []
  proto.focus = function watched(options) { calls.push(options?.preventScroll === true); return focus.call(this, options) }
  cleanups.push(() => { proto.focus = focus })
  return calls
}

for (const isByTask of [false, true]) for (const view of ['colony', 'mentions']) {
  const what = `${view}, ${isByTask ? 'by task' : 'by job'}`
  test(`the focus on a Member who retires goes on without scrolling, and nothing else loses it (${what})`, async () => {
    const { env, pane } = await openGraph(story(), { view })
    await groups(pane, isByTask)
    const name = (who) => req(pane, view === 'colony' ? `[data-colony-ant="${who}"]` : `[data-mentions-node="${who}"]`)
    // The Colony goes to the cell of the Member while it is there.
    const next = (cell) => (view === 'mentions' ? LEAD : cell)
    const calls = watchFocus()
    // In Replay: scout-1 leaves alone in its cell, rev-2 where others stay.
    await seek(pane, 12)
    name('scout-1').focus()
    calls.splice(0)
    await click(req(pane, '[data-replay-control="forward"]'))
    assert.deepEqual([focused(), calls], [next('hub'), [true]], 'Replay, the last one of a cell')
    await seek(pane, 10)
    name('rev-2').focus()
    calls.splice(0)
    await click(req(pane, '[data-replay-control="forward"]'))
    assert.deepEqual([focused(), calls], [next(isByTask ? 'task:coder-2' : 'job:Reviewer'), [true]], 'Replay')
    // Live.
    await live(pane)
    name('rev-4').focus()
    calls.splice(0)
    await retire(env, ['rev-4'])
    assert.deepEqual([focused(), calls], [next(isByTask ? 'task:coder-4' : 'job:Reviewer'), [true]], 'live')
    // Another control keeps the focus, on the map and beside it.
    name('coder-2').focus()
    calls.splice(0)
    await retire(env, ['rev-3'])
    assert.deepEqual([focused(), calls], ['coder-2', []])
    box(pane).focus()
    calls.splice(0)
    await retire(env, ['coder-4'])
    assert.deepEqual([focused(), calls], ['hide-retired', []])
    // A pane that is not in front takes no focus.
    await click(box(pane))
    // By task the Colony has a cell for a Group whose Members have all retired, and no ant.
    const gone = () => (view === 'colony' && isByTask ? req(pane, '[data-colony-cell-btn="task:coder-4"]') : name('coder-4'))
    gone().focus()
    await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
    calls.splice(0)
    await click(box(pane))
    assert.throws(gone, /missing element/)
    assert.deepEqual(calls, [])
  })
}

test('in Mentions by task the focus on a name goes to the Group that folds over it, and on a Group that goes to the Lead', async () => {
  const swarm = large(3, 6)
  const { env, pane } = await openGraph(swarm, { view: 'mentions' })
  await groups(pane, true)
  const node = (who) => req(pane, `[data-mentions-node="${who}"]`)
  const button = (id) => req(pane, `[data-mentions-task-btn="${id}"]`)
  // The Group of coder-7 finishes; rev-19 has the focus.
  const [producer, checker] = swarm.member_groups.find(({ members }) => members.includes('coder-7')).members
  node(checker).focus()
  const done = person('any-1', 'done')
  env.backend.setMembers('sw1', env.backend.swarm('sw1').members.map((m) => (swarm.member_groups.find(({ members }) => members.includes(producer)).members.includes(m.name) ? { ...m, run_state: done.run_state, status: done.status, state: done.state, rule: done.rule } : m)))
  await poll(env)
  for (let i = 0; i < 4 && has(pane, `[data-mentions-node="${checker}"]`); i += 1) { await env.advance(3100); await poll(env) }
  assert.equal(has(pane, `[data-mentions-node="${checker}"]`), false, 'the Group is folded')
  assert.equal(focused(), `task:${producer}`)
  // All of the Group retire.
  button(`task:${producer}`).focus()
  await retire(env, swarm.member_groups.find(({ members }) => members.includes(producer)).members)
  assert.equal(has(pane, `[data-mentions-task-btn="task:${producer}"]`), false)
  assert.equal(focused(), LEAD)
})

test('in the list of the older Groups the focus on a row goes on when all of that Group retire', async () => {
  for (const view of ['colony', 'mentions']) {
    const swarm = large(2, 12)
    const { env, pane } = await openGraph(swarm, { view })
    await groups(pane, true)
    await click(req(pane, view === 'colony' ? '[data-colony-cell-btn="tasks:older"]' : '[data-mentions-task-btn="tasks:older"]'))
    const row = req(pane, '[data-task-row]')
    const id = row.getAttribute('data-task-row')
    row.focus()
    await retire(env, swarm.member_groups.find(({ members }) => members.includes(id)).members)
    assert.equal(has(pane, `[data-task-row="${id}"]`), false, view)
    assert.notEqual(focused(), 'lost', view)
    await cleanup(); env.unload(); cleanups.splice(0).reverse().forEach((fn) => fn())
  }
})
