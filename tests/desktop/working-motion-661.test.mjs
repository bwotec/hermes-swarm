// What moves without end: the ant of a Member that works, in the chip of the task that runs and in the All tile, the dashes
// of the wait lines, and the ring of a running task. One timer steps the ants and the lines, and everything stands still with
// reduced motion, off screen, at a past point of Replay and in an ended Swarm. Never pass a DOM node, a document or a window
// to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

// React tells this hook about each commit, so a test can say which parts were drawn again. It must stand before React DOM loads.
const commits = []
globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber: true,
  inject: () => 1,
  onCommitFiberRoot: (_id, root) => commits.push(partsDrawn(root.current)),
  onCommitFiberUnmount() {},
  onPostCommitFiberRoot() {},
}
/** The names of the function components that this commit drew again. */
function partsDrawn(root) {
  const names = []
  const visit = (next) => {
    const prev = next.alternate
    if (typeof next.type === 'function' && (!prev || next.flags & 1)) names.push(next.type.name)
    if (prev && next.child === prev.child) return
    for (let child = next.child; child; child = child.sibling) visit(child)
  }
  visit(root)
  return names
}

const { act, button, cleanup, click, member, openPane, run, setDocumentHidden, settle, setup, unmount } = await import('./harness.mjs')
const { openGraph, req, stubReducedMotion } = await import('./colony-port.mjs')

const PANE_ID = 'plugin-workspace:swarm-board'
const T = 1_800_000_000
const undo = []
const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) env.unload()
  for (const fn of undo.splice(0).reverse()) fn()
})

const LEAD = member('coordinator', { role: 'coordinator', status: 'idle', state: 'lead' })
const WORKS = { status: 'working', rule: 'run_active', state: 'working', last_post_seq: 1 }
const worker = (name, over = {}) => member(name, { created_at: T, ...WORKS, ...over })
const task = (owner, title = `Task of ${owner}`, over = {}) => ({ title, owner, ...over })

async function openOverview(spec, options = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Ship', posts: [{ text: 'Go.' }], ...spec }] })
  envs.push(env)
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  const progress = pane.querySelector('[data-overview-section="progress"] button[aria-expanded="false"]')
  if (progress) await click(progress)
  return { env, pane }
}
const timers = (env) => env.liveIntervals().filter((timer) => timer.ms === 250)
const beat = (env) => env.fireIntervals(250)
/** What the feet of a small ant look like: the drawing of the whole sprite. */
const drawingOf = (ant) => [...ant.querySelectorAll('path')].map((path) => path.getAttribute('d')).join('|')
const chipAnts = (pane, name) => [...pane.querySelectorAll(`[data-owner-chip="${name}"] [data-ant]`)]
const allAnts = (pane) => [...req(pane, '[data-team-tile="all"]').querySelectorAll('[data-ant]')]
const chipsOf = (pane, name) => chipAnts(pane, name).map(drawingOf)
const setTab = async (env, isInFront) => {
  await act(async () => env.fake.pane(PANE_ID).set(isInFront))
  await settle()
}
const WAYS = {
  'another tab in front': [(env) => setTab(env, false), (env) => setTab(env, true)],
  'the window hidden': [() => setDocumentHidden(true), () => setDocumentHidden(false)],
}
/** The setting of the system for reduced motion, which a test can switch while the pane is open. */
function motionSetting(isReduced = false) {
  const own = window.matchMedia
  undo.push(() => { window.matchMedia = own })
  const listeners = new Set()
  const setting = { isReduced, reads: 0 }
  window.matchMedia = (query) => ({
    get matches() { setting.reads += 1; return setting.isReduced && query === '(prefers-reduced-motion: reduce)' },
    media: query,
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
  })
  return {
    listeners: () => listeners.size,
    reads: () => setting.reads,
    async set(value) {
      setting.isReduced = value
      await act(async () => { for (const fn of [...listeners]) fn({ matches: value }) })
      await settle()
    },
  }
}
/** The turns of the rings that run now. */
function captureTurns() {
  const proto = window.Element.prototype
  const own = proto.animate
  undo.push(() => { if (own === undefined) delete proto.animate; else proto.animate = own })
  const running = new Set()
  const started = []
  proto.animate = function animate(frames) {
    const isRing = /rotate/.test(JSON.stringify(frames))
    const turn = {}
    if (isRing) { running.add(turn); started.push(turn) }
    return { cancel: () => running.delete(turn), finish() {}, onfinish: null }
  }
  return { running: () => running.size, started: () => started.length }
}

const STOPPED = { run_state: 'stopped' }
const waits = (name, on, over = {}) => worker(name, { ...STOPPED, status: 'needs_attention', rule: 'unanswered_question', state: 'waiting', waiting_on: on, ...over })
const code = { option_hint: 'code' }
const review = { option_hint: 'review' }
const LINES = [LEAD, waits('coder-1', ['reviewer-1'], code), worker('reviewer-1', review)]

// == Who moves ======================================================================================

const STANDS = {
  stopped: { ...STOPPED, status: 'idle', rule: 'run_ended', state: 'must_act', state_reason: 'stopped_without_done' },
  delivered: { ...STOPPED, status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict', waiting_on: ['coordinator'] },
  stuck: { status: 'needs_attention', rule: 'run_unconfirmed', reason: 'run_unconfirmed', state: 'must_act', state_reason: 'silent_run' },
  'unconfirmed, from an engine without states': { status: 'needs_attention', rule: 'run_unconfirmed', reason: 'run_unconfirmed', state: null },
  retired: { run_state: 'killed', killed_at: T + 9, status: 'done', rule: 'member_killed', state: 'retired' },
  interrupted: { status: 'idle', rule: 'run_interrupted', state: 'interrupted', state_reason: null },
  failed: { ...STOPPED, status: 'needs_attention', rule: 'run_failed', reason: 'run_failed', state: 'must_act', state_reason: 'run_failed', failure_kind: 'limit' },
}

for (const [word, row] of Object.entries(STANDS)) {
  // The engine sends one row that agrees with itself; the second one still says `working` in its older field.
  for (const [title, over] of [[word, row], ...(row.state ? [[`${word}, with the older word \`working\``, { ...row, status: 'working' }]] : [])]) {
    test(`${title}: its ant stands in the chip and in the All tile, beside one that works`, async () => {
      const { env, pane } = await openOverview({
        members: [LEAD, worker('m-1', over), worker('m-2')],
        plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('m-1'), task('m-2')] }] },
      })
      assert.equal(chipsOf(pane, 'm-1').length > 0, true, 'the chip is there')
      const before = [chipsOf(pane, 'm-1'), chipsOf(pane, 'm-2'), allAnts(pane).map(drawingOf)]
      await beat(env)
      const after = [chipsOf(pane, 'm-1'), chipsOf(pane, 'm-2'), allAnts(pane).map(drawingOf)]
      assert.deepEqual(after[0], before[0], 'its chip stands')
      assert.notDeepEqual(after[1], before[1], 'the chip of the other one walks')
      const isRetired = word === 'retired'
      assert.equal(after[2].length, isRetired ? 1 : 2, 'a retired worker is not in the strip')
      assert.equal(after[2].filter((drawing, i) => drawing !== before[2][i]).length, 1, 'one ant of the All tile walks')
    })
  }
}

test('only the chip of a row that says Running walks: a task has the state of its owner, so all tasks of one do', async () => {
  const { env, pane } = await openOverview({
    members: [LEAD, worker('m-1'), worker('m-2', { status: 'review' }), worker('m-3', { status: 'queued' })],
    plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('m-1', 'One'), task('m-1', 'Two'), task('m-2'), task('m-3')] }] },
  })
  const chips = () => [...pane.querySelectorAll('[data-owner-chip]')].map((chip) => [chip.getAttribute('data-owner-chip'), drawingOf(req(chip, '[data-ant]'))])
  const before = chips()
  await beat(env)
  const moved = chips().map(([name, drawing], i) => `${name} ${drawing === before[i][1] ? 'stands' : 'walks'}`)
  assert.deepEqual(moved.sort(), ['m-1 walks', 'm-1 walks', 'm-2 stands', 'm-3 stands'])
})

for (const state of ['closed', 'abandoned']) {
  test(`in a Swarm that is ${state} nothing moves, whatever its rows say`, async () => {
    const turns = captureTurns()
    const { env, pane } = await openOverview({ state, members: LINES, plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('reviewer-1')] }] } })
    const drawings = () => [...pane.querySelectorAll('[data-ant]')].map(drawingOf)
    for (const tab of ['overview', 'members', 'graph']) {
      await click(req(pane, `[data-tab="${tab}"]`))
      const before = drawings()
      assert.equal(before.length > 0, true)
      await beat(env)
      assert.deepEqual(drawings(), before, tab)
      assert.deepEqual([timers(env).length, turns.running()], [0, 0], tab)
    }
  })
}

test('a Swarm that ends on screen stops its motion', async () => {
  const turns = captureTurns()
  const { env } = await openOverview({ members: LINES, plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('reviewer-1')] }] } })
  assert.equal(timers(env).length, 1)
  env.backend.swarm('sw1').state = 'closed'
  env.backend.setMembers('sw1', LINES)
  await env.tick()
  assert.deepEqual([timers(env).length, turns.running()], [0, 0])
})

test('a step moves the feet inside the same box: the tile, the sprite and the body stay as they are', async () => {
  const { env, pane } = await openOverview({ members: [LEAD, worker('m-1')], plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('m-1')] }] } })
  const look = () => {
    const [ant] = chipAnts(pane, 'm-1')
    const svg = req(ant, 'svg')
    // The rows of the drawing, from its paths of one-cell rectangles.
    const cells = new Set()
    for (const path of svg.querySelectorAll('path')) {
      for (const [, x, y, w, h] of path.getAttribute('d').matchAll(/M(\d+) (\d+)h(\d+)v(\d+)/g)) {
        for (let i = 0; i < Number(w); i += 1) for (let j = 0; j < Number(h); j += 1) cells.add(`${path.getAttribute('data-cells')} ${Number(x) + i} ${Number(y) + j}`)
      }
    }
    const [, , , height] = svg.getAttribute('viewBox').split(' ').map(Number)
    const inBody = (cell) => Number(cell.split(' ')[2]) < height * 0.8
    return { box: [ant.getAttribute('style'), svg.getAttribute('width'), svg.getAttribute('height'), svg.getAttribute('viewBox')], body: [...cells].filter(inBody).sort(), feet: [...cells].filter((cell) => !inBody(cell)).sort() }
  }
  const first = look()
  await beat(env)
  const second = look()
  assert.deepEqual(second.box, first.box)
  assert.deepEqual(second.body, first.body)
  assert.notDeepEqual(second.feet, first.feet)
  assert.equal(second.feet.length, first.feet.length, 'no foot is cut off')
  await beat(env)
  assert.deepEqual(look(), first)
})

// == The wait lines =================================================================================

const linesOf = (pane) => [...pane.querySelectorAll('[data-waiting-link]:not([data-waiting-short])')]
/** The dashes of all lines are one path. */
const dashesOf = (pane) => pane.querySelector('[data-waiting-dashes]')
const offsetOf = (pane) => Number(dashesOf(pane).getAttribute('stroke-dashoffset') ?? 0)
const openLines = async (members, options) => {
  const opened = await openGraph({ members }, undo, { width: 876, ...options })
  envs.push(opened.env)
  return opened
}

test('the dashes go from the Member that waits toward the arrowhead, in both directions of a pair and in a joined line', async () => {
  const members = [
    LEAD,
    waits('coder-1', ['reviewer-1'], code),
    waits('reviewer-1', ['coder-1'], review),
    waits('qa-1', ['data-1', 'data-2'], { option_hint: 'qa' }),
    waits('qa-2', ['data-1'], { option_hint: 'qa' }),
    worker('data-1', { option_hint: 'data' }),
    worker('data-2', { option_hint: 'data' }),
  ]
  const { env, pane } = await openLines(members)
  const names = linesOf(pane).map((line) => [line.getAttribute('data-waiting-link'), line.getAttribute('data-link-count')])
  assert.equal(names.some(([key]) => key === 'coder-1->reviewer-1') && names.some(([key]) => key === 'reviewer-1->coder-1'), true, JSON.stringify(names))
  assert.equal(names.some(([, count]) => Number(count) >= 3), true, 'a joined line')
  // A path starts at the Member that waits and ends at its arrowhead, and a smaller offset moves the dashes toward its end.
  assert.equal(dashesOf(pane).getAttribute('d'), linesOf(pane).map((line) => line.getAttribute('d')).join(' '), 'the dashes of every line')
  for (const line of linesOf(pane)) assert.match(line.getAttribute('marker-end'), /^url\(#/)
  const period = dashesOf(pane).getAttribute('stroke-dasharray').split(' ').map(Number).reduce((a, b) => a + b)
  const seen = [offsetOf(pane)]
  for (let i = 0; i < 4; i += 1) { await beat(env); seen.push(offsetOf(pane)) }
  const steps = seen.slice(1).map((offset, i) => (seen[i] - offset + period) % period)
  for (const step of steps) assert.equal(step > 0 && step < period / 2, true, `a step of ${step} of ${period} px goes forward`)
  assert.equal(seen[4], seen[0], 'four beats are one dash and its gap')
})

test('a wait so short that it is an arrowhead alone stands still, and it starts no timer', async () => {
  const jobs = ['review', 'qa', 'frontend', 'design', 'data', 'ops']
  const crew = Array.from({ length: 4 }, (_, i) => (i === 2 ? waits('coder-2', ['coder-0'], { ...code, created_at: T - i }) : worker(`coder-${i}`, { ...code, ...STANDS.stopped, created_at: T - i })))
  const others = jobs.map((job) => worker(`${job}-1`, { option_hint: job, ...STANDS.stopped }))
  const { env, pane } = await openLines([LEAD, ...crew, ...others], { width: 240 })
  const shapes = () => [...pane.querySelectorAll('[data-waiting-link]')].map((el) => el.outerHTML)
  const before = shapes()
  assert.deepEqual([before.length, linesOf(pane).length, dashesOf(pane) === null], [1, 0, true], 'one wait, and it is an arrowhead alone')
  assert.equal(timers(env).length, 0)
  await beat(env)
  assert.deepEqual(shapes(), before)
})

// == One clock, and what stops it =====================================================================

test('one timer steps the ants and the lines, and it is gone when nothing moves', async () => {
  const { env, pane } = await openLines(LINES)
  assert.equal(timers(env).length, 1)
  env.backend.setMembers('sw1', [LEAD, waits('coder-1', ['reviewer-1'], code), worker('reviewer-1', { ...review, ...STANDS.stopped })])
  await env.tick()
  assert.equal(linesOf(pane).length, 1)
  assert.equal(timers(env).length, 1, 'the line alone')
  env.backend.setMembers('sw1', [LEAD, worker('coder-1', { ...code, ...STANDS.stopped }), worker('reviewer-1', { ...review, ...STANDS.stopped })])
  await env.tick()
  assert.equal(timers(env).length, 0, 'nobody works and nobody waits')
})

for (const [way, [hide, show]] of Object.entries(WAYS)) {
  test(`${way}: ants, lines and the rings of running tasks stand, and go on after it`, async () => {
    const turns = captureTurns()
    const { env, pane } = await openOverview({ members: LINES, plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('reviewer-1')] }] } })
    const rings = turns.running()
    assert.equal(rings > 0, true, 'a ring turns')
    assert.equal(timers(env).length, 1)
    await hide(env)
    assert.deepEqual([timers(env).length, turns.running()], [0, 0])
    const still = chipsOf(pane, 'reviewer-1')
    await beat(env)
    assert.deepEqual(chipsOf(pane, 'reviewer-1'), still)
    await show(env)
    assert.deepEqual([timers(env).length, turns.running()], [1, rings])
    const shown = chipsOf(pane, 'reviewer-1')
    await beat(env)
    assert.notDeepEqual(chipsOf(pane, 'reviewer-1'), shown)

    await click(req(pane, '[data-tab="graph"]'))
    await hide(env)
    assert.equal(timers(env).length, 0)
    await show(env)
    assert.equal(timers(env).length, 1)
  })
}

test('ten changes of tab, window and setting leave one timer and the same rings', async () => {
  const setting = motionSetting()
  const turns = captureTurns()
  const { env } = await openOverview({ members: LINES, plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('reviewer-1')] }] } })
  const rings = turns.running()
  const listening = setting.listeners()
  for (let i = 0; i < 10; i += 1) {
    const [hide, show] = Object.values(WAYS)[i % 2]
    await hide(env)
    await setting.set(true)
    await show(env)
    assert.deepEqual([timers(env).length, turns.running()], [0, 0], `change ${i}: reduced`)
    await setting.set(false)
    assert.deepEqual([timers(env).length, turns.running()], [1, rings], `change ${i}: back`)
  }
  assert.equal(setting.listeners(), listening)
})

test('reduced motion: nothing moves, and the lines are drawn as a line without an offset', async () => {
  const setting = motionSetting(true)
  const turns = captureTurns()
  const { env, pane } = await openLines(LINES)
  assert.deepEqual([timers(env).length, turns.running()], [0, 0])
  assert.equal(offsetOf(pane), 0)
  await setting.set(false)
  await beat(env)
  assert.notEqual(offsetOf(pane), 0, 'it starts with the setting, without a poll')
  await setting.set(true)
  assert.equal(offsetOf(pane), 0, 'switched on in the middle: at once at its place')
  assert.equal(timers(env).length, 0)
  assert.equal(req(pane, '[data-colony-ant="reviewer-1"] [data-ant]').getAttribute('data-ant-frame'), 'walk1')
})

test('a host that tells no change of the setting: the next beat stops the motion', async () => {
  const { env, pane } = await openLines(LINES)
  await beat(env)
  stubReducedMotion(true, undo)
  await beat(env)
  assert.equal(offsetOf(pane), 0)
  assert.equal(timers(env).length, 0)
})

test('at a past point of Replay every ant stands, on the map and in its card; back to live they walk', async () => {
  const members = [LEAD, worker('coder-1', code), worker('reviewer-1', review)]
  const posts = [{ text: 'Go @coder-1' }, { author: 'coder-1', text: 'One.' }, { author: 'coder-1', text: 'Two.' }, { author: 'coder-1', text: 'Three.' }].map((post, i) => ({ created_at: T + 10 * i, ...post }))
  const { env, pane } = await openGraph({ members, posts, runs: [run('coder-1', { started_at: T })] }, undo, { width: 876 })
  envs.push(env)
  const frames = () => [...pane.querySelectorAll('[data-ant-pose="working"]')].map((ant) => ant.getAttribute('data-ant-frame'))
  await click(req(pane, '[data-colony-cell="job:Coder"]'))
  await click(req(pane, '[data-replay-control="back"]'))
  await env.tick()
  await click(req(pane, '[data-replay-control="back"]'))
  const past = frames()
  assert.equal(past.length > 0, true, 'an ant that worked then')
  assert.equal(timers(env).length, 0)
  await beat(env)
  assert.deepEqual(frames(), past)
  await click(req(pane, '[data-replay-control="live"]'))
  assert.equal(timers(env).length, 1)
  const live = frames()
  await beat(env)
  assert.notDeepEqual(frames(), live)
})

test('nothing listens and no timer runs once the pane is gone', async () => {
  const setting = motionSetting()
  const turns = captureTurns()
  const { env, pane } = await openOverview({ members: LINES, plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: [task('reviewer-1')] }] } })
  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-tab="overview"]'))
  assert.equal(setting.listeners() > 0, true)
  await beat(env)
  await unmount(pane)
  assert.deepEqual([setting.listeners(), timers(env).length, turns.running()], [0, 0, 0])
  // A listener that stayed at the store would ask for the setting again on a change of it.
  const reads = setting.reads()
  await setDocumentHidden(true)
  await setDocumentHidden(false)
  await settle()
  assert.equal(setting.reads(), reads)
})

// == The work of a beat ===============================================================================

const crew = (n) => Array.from({ length: n }, (_, i) => worker(`m-${i}`, { created_at: T + i }))

test('40 running rows, 20 beats: only the ants that walk are drawn again, and nothing is written to the store', async () => {
  const members = crew(40)
  const { env, pane } = await openOverview({ members: [LEAD, ...members], plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: members.map((m) => task(m.name)) }] } })
  await click(req(pane, '[data-list-more="running"]'))
  assert.equal(pane.querySelectorAll('[data-running-row]').length, 40)
  const walking = pane.querySelectorAll('[data-ant-pose="working"]').length
  const asked = env.calls.length
  commits.length = 0
  for (let i = 0; i < 20; i += 1) await beat(env)
  const drawn = commits.flat()
  assert.deepEqual([...new Set(drawn)], ['Ant'])
  assert.equal(drawn.length, 20 * walking)
  assert.equal(env.calls.length, asked)
})

test('a beat of ants and lines is one commit that draws only the ants and one path, whatever the number of lines', async () => {
  // A write to the page beside the commit asks the browser for a frame before the ants are drawn, and that frame comes late.
  const { env, pane } = await openLines([...LINES, waits('qa-1', ['reviewer-1'], { option_hint: 'qa' }), waits('data-1', ['coder-1'], { option_hint: 'data' })])
  assert.equal(linesOf(pane).length, 3)
  const walking = pane.querySelectorAll('[data-ant-pose="working"]').length
  const lines = linesOf(pane).map((line) => line.outerHTML)
  const drawnAt = []
  const watcher = new window.MutationObserver(() => {})
  watcher.observe(req(pane, '[data-colony-map]'), { subtree: true, childList: true, attributes: true })
  commits.length = 0
  for (let i = 0; i < 3; i += 1) {
    await beat(env)
    drawnAt.push(commits.length)
  }
  const outside = watcher.takeRecords().filter(({ target }) => !target.closest('[data-ant], [data-waiting-dashes]')).length
  watcher.disconnect()
  assert.deepEqual(drawnAt, [1, 2, 3])
  for (const drawn of commits) assert.deepEqual([...drawn].sort(), [...Array(walking).fill('Ant'), 'ColonyWaitDashes'])
  assert.equal(outside, 0)
  assert.deepEqual(linesOf(pane).map((line) => line.outerHTML), lines)
})

test('the second step is kept once for each colour, not for each Member or Swarm', async () => {
  const names = (swarm) => Array.from({ length: 24 }, (_, i) => `w${swarm}-${i}`)
  const swarmOf = (n) => {
    const members = names(n).map((name) => worker(name))
    return { id: `sw${n}`, title: `Ship ${n}`, posts: [{ text: 'Go.' }], members: [LEAD, ...members], plan: { goal: 'Ship', threads: [{ title: 'Core', tasks: members.map((m) => task(m.name)) }] } }
  }
  const env = await setup({ swarms: Array.from({ length: 12 }, (_, n) => swarmOf(n)) })
  envs.push(env)
  const pane = await openPane(env)
  const { set } = Map.prototype
  let drawings = 0
  // The kept drawings are the only maps whose values are elements of an svg.
  Map.prototype.set = function (key, value) {
    if (value?.type === 'svg' && !this.has(key)) drawings += 1
    return set.call(this, key, value)
  }
  undo.push(() => { Map.prototype.set = set })
  const visit = async (n) => {
    await click(req(pane, `[data-swarm-row="sw${n}"]`))
    await env.tick()
    await beat(env)
    await beat(env)
    await click(button(pane, /Swarms/))
  }
  for (let n = 0; n < 6; n += 1) await visit(n)
  drawings = 0
  for (let n = 6; n < 12; n += 1) await visit(n)
  assert.equal(drawings, 0)
})
