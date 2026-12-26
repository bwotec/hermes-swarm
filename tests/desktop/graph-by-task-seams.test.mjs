// The Graph by task beside what else can change while it is on screen: the end of a Run that is taken back, the state of
// the Lead, and a read that an event caused. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { stubReducedMotion } from './colony-port.mjs'
import { act, cleanup, click, openPane, settle, setup, textOf, type } from './harness.mjs'
import { LEAD, large, person, small } from './graph-tasks.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const has = (root, sel) => root.querySelector(sel) !== null
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))
const show = (pane, view) => click(req(pane, `[data-graph-view="${view}"]`))
const box = (pane) => req(pane, '[data-graph-by-task] input')
const summary = (pane) => req(pane, '[data-graph-summary]')
const isFocused = (name, value) => document.activeElement?.getAttribute(name) === value

async function openGraph(swarm = small(), view = 'colony') {
  const env = await setup({ storage: { 'graph.byTask': true }, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  await show(pane, view)
  return { env, pane }
}
/** The engine stores the state of `name` and tells the pane, which reads at once. */
async function becomes(env, name, state) {
  const found = env.backend.swarm('sw1').members.find((member) => member.name === name)
  for (const key of Object.keys(found)) delete found[key]
  Object.assign(found, person(name, state))
  env.backend.addPost('sw1', { author: LEAD, text: 'go on' })
  await env.news()
}
/** The next poll, whose answer has nothing new. */
const poll = (env) => env.fireIntervals(1500)
/** Holds the next answer about the Swarm until the returned function is called. */
function holdNext(env) {
  const { handle } = env.backend
  let release
  const gate = new Promise((resolve) => { release = resolve })
  env.backend.handle = (path, options) => {
    if (!/^\/swarms\/sw1(\?|$)/.test(path)) return handle(path, options)
    env.backend.handle = handle
    return gate.then(() => handle(path, options))
  }
  return async () => { await act(async () => release()); await settle() }
}
/** What stands where in the view, without the words of a state. */
const places = (pane) => Object.fromEntries(['data-colony-cell', 'data-mentions-node', 'data-mentions-task', 'data-mentions-task-title', 'data-mentions-task-btn'].flatMap((name) => [...pane.querySelectorAll(`[${name}]`)].map((el) => [`${name} ${el.getAttribute(name)}`, el.getAttribute('transform') ?? `${el.style.left} ${el.style.top}`])))

// == An end that is taken back ====================================================================

/** `small`, where only rev-3 still works in the Group of coder-2. */
const nearlyDone = () => {
  const swarm = small()
  Object.assign(swarm.members.find((member) => member.name === 'coder-2'), person('coder-2', 'accepted'))
  return swarm
}

for (const [view, isOpen] of [
  ['colony', (pane) => has(pane, '[data-colony-ant="rev-3"]')],
  ['mentions', (pane) => has(pane, '[data-mentions-node="rev-3"]')],
]) {
  test(`a Group whose last Run ends and goes on again neither folds nor moves, and one that stays finished folds after 3 s (${view})`, async () => {
    const { env, pane } = await openGraph(nearlyDone(), view)
    const before = places(pane)
    for (let turn = 0; turn < 3; turn += 1) {
      await becomes(env, 'rev-3', 'done')
      assert.equal(isOpen(pane), true, 'its end')
      assert.deepEqual(places(pane), before)
      await env.advance(1500)
      await becomes(env, 'rev-3', 'working')
      assert.deepEqual(places(pane), before)
      await env.advance(10_000)
      assert.equal(isOpen(pane), true, 'it works again')
    }
    await becomes(env, 'rev-3', 'done')
    if (view === 'colony') assert.match(textOf(req(pane, '[data-colony-cell-btn="task:coder-2"]')), /\(2 done\)$/, 'its words tell the end at once')
    await poll(env)
    await env.advance(2900)
    assert.equal(isOpen(pane), true)
    await env.advance(200)
    assert.equal(isOpen(pane), false)
  })
}

test('a Group folds only when a whole later read says the same, however slow the engine answers', async () => {
  const { env, pane } = await openGraph(nearlyDone())
  const before = places(pane)
  const isOpen = () => has(pane, '[data-colony-ant="rev-3"]')
  await becomes(env, 'rev-3', 'done')
  const release = holdNext(env)
  await becomes(env, 'rev-3', 'working')
  await env.advance(20_000)
  assert.equal(isOpen(), true, 'the answer that takes the end back is still on its way')
  await release()
  await poll(env)
  await env.advance(20_000)
  assert.deepEqual(places(pane), before)
  await becomes(env, 'rev-3', 'done')
  await env.advance(20_000)
  assert.equal(isOpen(), true, 'no read since then')
  await poll(env)
  await env.advance(3000)
  assert.equal(isOpen(), false)
})

test('what was finished before the Graph opened is folded from the start, and a Swarm that is closed folds at once', async () => {
  const { env, pane } = await openGraph()
  assert.equal(has(pane, '[data-colony-ant="coder-3"]'), false)
  env.backend.setState('sw1', 'closed')
  await env.news()
  assert.deepEqual(all(pane, '[data-colony-ant-cell^="task:"]', 'data-colony-ant'), [])
})

test('two Groups that end one after the other are both folded 3 s after the second', async () => {
  const swarm = nearlyDone()
  Object.assign(swarm.members.find((member) => member.name === 'coder-1'), person('coder-1', 'accepted'))
  const { env, pane } = await openGraph(swarm)
  await becomes(env, 'rev-3', 'done')
  await env.advance(2000)
  await becomes(env, 'rev-1', 'done')
  await poll(env)
  await env.advance(3100)
  assert.deepEqual([has(pane, '[data-colony-ant="rev-3"]'), has(pane, '[data-colony-ant="rev-1"]')], [false, false])
})

// == The state of the Lead ========================================================================

test('the centre of the Colony says the same of the Lead by task and by job, in each of its states', async () => {
  const { env, pane } = await openGraph()
  let facts = {}
  const { detail } = env.backend
  env.backend.detail = (swarm, query) => ({ ...detail(swarm, query), ...facts })
  // By task the centre has no room for its name.
  const hub = () => [textOf(req(pane, '[data-colony-label="hub"]')).replace(/^Coordinator/, ''), req(pane, '[data-colony-cell-btn="hub"]').getAttribute('aria-label') ?? textOf(req(pane, '[data-colony-cell-btn="hub"]')), req(pane, `[data-colony-ant="${LEAD}"]`).getAttribute('aria-label'), req(pane, `[data-colony-ant="${LEAD}"] [data-ant]`).getAttribute('data-ant-pose')]
  const seen = new Set()
  for (const [state, stall] of [['working', false], ['waiting', false], ['idle', false], ['idle', true]]) {
    facts = { lead_activity: { state, since: 1_800_000_000 } }
    env.backend.setStall('sw1', stall ? { stalled: true, reason: 'stopped_with_handoff', next_actor: LEAD, needs_you: true } : { stalled: false })
    await env.tick()
    const byTask = hub()
    await click(box(pane))
    assert.deepEqual(byTask, hub(), `${state}${stall ? ' in a Stall' : ''}`)
    await click(box(pane))
    seen.add(byTask.join())
  }
  assert.equal(seen.size, 4, 'each state looks different')
})

// == A read that an event caused ==================================================================

const news = async (env) => { env.backend.addPost('sw1', { author: LEAD, text: '@coder-9 go on' }); await env.news() }

test('an event leaves the open list of older Groups, the focus in it and an opened Group alone', async () => {
  const { env, pane } = await openGraph(large(2, 7), 'mentions')
  await click(req(pane, '[data-mentions-task-btn="task:coder-7"]'))
  await click(req(pane, '[data-mentions-task-btn="tasks:older"]'))
  const row = req(pane, '[data-task-row="coder-2"]')
  await act(async () => row.focus())
  const before = [all(pane, '[data-task-row]', 'data-task-row'), places(pane)]
  await news(env)
  assert.match(textOf(summary(pane)), new RegExp(`${env.backend.swarm('sw1').posts.length} posts`), 'the read is on screen')
  assert.equal(req(pane, '[data-task-row="coder-2"]') === row, true, 'the same row, not a new one')
  assert.equal(isFocused('data-task-row', 'coder-2'), true)
  assert.deepEqual([all(pane, '[data-task-row]', 'data-task-row'), places(pane)], before)
})

test('an event leaves the zoom, the open card and the focus of the Colony by task alone', async () => {
  const { env, pane } = await openGraph(large(3, 2))
  await click(pane.querySelectorAll('[data-colony-zoom] button')[1])
  await click(req(pane, '[data-colony-cell-btn="task:coder-4"]'))
  await act(async () => req(pane, '[data-colony-cell-btn="task:coder-4"]').focus())
  const seen = () => [req(pane, '[data-colony-scroll]').getAttribute('data-zoomed'), req(pane, '[data-colony-map]').style.width, req(pane, '[data-colony-card]').getAttribute('data-colony-card'), isFocused('data-colony-cell-btn', 'task:coder-4'), places(pane)]
  const before = seen()
  assert.equal(before[0], 'true')
  await news(env)
  assert.deepEqual(seen(), before)
})

test('a Replay by task hears no event, and the poll that brings the news moves nothing', async () => {
  stubReducedMotion(true, cleanups)
  const { env, pane } = await openGraph(large(3, 2), 'mentions')
  await type(req(pane, '[data-replay-slider]'), '9')
  const seen = () => [summary(pane).getAttribute('data-replay-position'), places(pane)]
  const before = seen()
  const last = () => req(pane, '[data-replay-slider]').max
  const end = last()
  await news(env)
  assert.deepEqual([seen(), last()], [before, end])
  await env.tick()
  assert.deepEqual([seen(), last()], [before, String(Number(end) + 1)])
})
