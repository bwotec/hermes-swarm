// In Replay a cell of the Colony comes with the first Member of its job and goes with it, and no other cell moves for it.
// Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { mockGraphWidth, stubReducedMotion } from './colony-port.mjs'
import { act, cleanup, click, member, openPane, PLUGIN_PATH, settle, setup, showRetired, textOf, type } from './harness.mjs'
import { captureMotion } from './motion.mjs'

const { colonyLayout } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const LEAD = 'coordinator'
const T = 1_799_990_000
const second = (k) => T + 60 * k
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const all = (root, sel) => [...root.querySelectorAll(sel)]
const ctrl = (pane, name) => click(req(pane, `[data-replay-control="${name}"]`))
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const at = (pane) => Number(req(pane, '[data-graph-summary]').getAttribute('data-replay-position'))
const focused = (pane) => pane.ownerDocument.activeElement?.getAttribute('data-colony-cell-btn') ?? null

/** The jobs whose cells are drawn. */
const cells = (pane) => all(pane, '[data-colony-cell]').map((el) => el.getAttribute('data-colony-cell').replace('job:', '')).filter((id) => id !== 'hub').sort()
/** The jobs that a screen reader finds. */
const spoken = (pane) => all(pane, '[data-colony-cell-btn]').map((el) => el.getAttribute('data-colony-cell-btn').replace('job:', '')).filter((id) => id !== 'hub').sort()
/** Cell -> its place, and the size of all of them. */
const places = (pane) => Object.fromEntries(all(pane, '[data-colony-cell]').map((el) => [el.getAttribute('data-colony-cell'), el.getAttribute('transform')]))
const radius = (pane) => req(pane, '[data-colony-map]').getAttribute('data-colony-radius')
const antCells = (pane) => [...new Set(all(pane, '[data-colony-ant]').map((el) => el.getAttribute('data-colony-ant-cell').replace('job:', '')))].filter((id) => id !== 'hub').sort()
/** Every cell of `some` stands where it stands in `every`. */
const standsAsIn = (some, every) => assert.deepEqual(some, Object.fromEntries(Object.keys(some).map((id) => [id, every[id]])))

// Fourteen jobs, two of them from the first moment: [name, route, the post with which it joins].
const CREW = [
  ['c1', 'code', 0], ['f1', 'frontend', 0], ['f2', 'frontend', 0], ['r1', 'review', 2], ['q1', 'qa', 3], ['s1', 'research', 3], ['c2', 'code', 4],
  ['w1', 'writing', 5], ['d1', 'design', 6], ['a1', 'adversary', 8], ['g1', 'general', 9], ['b1', 'debug', 11], ['u1', 'audit', 12], ['o1', 'ops', 14], ['n1', 'data', 16], ['v1', 'convert', 18],
]
// The cells that come, and the post that brings them.
const COMING = [[2, 'Reviewer'], [3, 'QA'], [3, 'Researcher'], [5, 'Writer'], [6, 'Designer'], [8, 'Adversary'], [9, 'Generalist'], [11, 'Debugger'], [12, 'Auditor'], [14, 'Ops'], [16, 'Analyst'], [18, 'Converter']]
const cellsAt = (k) => ['Coder', 'Frontend', ...COMING.filter(([from]) => from <= k).map(([, job]) => job)].sort()
const rosterOf = (crew) => [member(LEAD, { role: LEAD, created_at: T, option_hint: null }), ...crew.map(([name, hint, k, over]) => member(name, { option_hint: hint, created_at: k === 0 ? T : second(k), ...over }))]
/** Post `k` names who joins with it, else `c1` and `f1` talk. */
const talk = (count, crew = CREW) => Array.from({ length: count }, (_, i) => {
  const names = crew.filter(([, , k]) => k === i + 1).map(([name]) => `@${name}`)
  return { created_at: second(i + 1), ...(names.length ? { author: LEAD, text: `${names.join(' ')} please start` } : { author: i % 2 ? 'c1' : 'f1', text: `@${i % 2 ? 'f1' : 'c1'} step ${i + 1}` }) }
})

async function openGraph({ crew = CREW, posts = talk(20, crew), width = 380, language = 'en', ...rest } = {}) {
  const stage = mockGraphWidth(width, cleanups)
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: rosterOf(crew), posts, ...rest }] })
  cleanups.push(() => env.unload())
  env.backend.swarm('sw1').posts.forEach((post, i) => { post.created_at = posts[i].created_at })
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  await showRetired(pane)
  await stage.resize(width)
  return { env, pane, stage }
}
/** `[name, route]` enter the Swarm, one with each new post, and the pane reads them. */
async function arrive(env, news) {
  const { backend } = env
  for (const [name, hint] of news) {
    const { posts, members } = backend.swarm('sw1')
    const now = posts.at(-1).created_at + 60
    backend.setMembers('sw1', [...members, member(name, { option_hint: hint, created_at: now })])
    backend.addPost('sw1', { author: LEAD, text: `@${name} please start` })
    backend.swarm('sw1').posts.at(-1).created_at = now
  }
  await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn())
  await settle()
}

// -- which cells are there --------------------------------------------------------------------

test('at each post the Colony has the cells of the jobs that have joined, each with its ants', async () => {
  const { pane } = await openGraph()
  await ctrl(pane, 'start')
  for (let k = 0; k <= 20; k += 1) {
    if (k > 0) await ctrl(pane, 'forward')
    assert.deepEqual([at(pane), cells(pane), spoken(pane), antCells(pane)], [k, cellsAt(k), cellsAt(k), cellsAt(k)])
    assert.equal(/0\/0/.test(pane.textContent), false, `no empty cell at post ${k}`)
  }
})

test('the way back takes the cells away again, by step, slider, start and Play', async () => {
  const { env, pane } = await openGraph()
  await ctrl(pane, 'back')
  for (let k = 19; k > 0; k -= 1) {
    assert.deepEqual([at(pane), cells(pane)], [k, cellsAt(k)])
    await ctrl(pane, 'back')
  }
  for (const k of [20, 7, 13, 1, 20]) {
    await seek(pane, k)
    assert.deepEqual(cells(pane), cellsAt(k), `slider to ${k}`)
  }
  await ctrl(pane, 'start')
  assert.deepEqual(cells(pane), cellsAt(0), 'start')
  await seek(pane, 20)
  await ctrl(pane, 'play')
  assert.deepEqual(cells(pane), cellsAt(0), 'Play at the end starts again')
  await env.advance(1400 * 3)
  assert.deepEqual([at(pane), cells(pane)], [3, cellsAt(3)])
})

test('a job whose Members have all retired keeps its cell', async () => {
  const crew = CREW.map((row) => (row[0] === 'r1' ? [...row, { killed_at: second(10), run_state: 'killed' }] : row))
  const { pane } = await openGraph({ crew })
  for (const k of [9, 10, 20]) {
    await seek(pane, k)
    assert.deepEqual(cells(pane), cellsAt(k))
  }
  await seek(pane, 1)
  assert.equal(cells(pane).includes('Reviewer'), false)
})

test('a job that joins after the last post has no cell, also at the end', async () => {
  const { pane } = await openGraph({ crew: [...CREW, ['p1', 'plan', 25]] })
  await seek(pane, 20)
  assert.deepEqual(cells(pane), cellsAt(20))
})

// -- where they stand -------------------------------------------------------------------------

for (const width of [360, 720]) {
  test(`a cell never moves or resizes another, and the end is the live map (${width} px)`, async () => {
    const { pane } = await openGraph({ width })
    const live = [places(pane), radius(pane), req(pane, '[data-colony-map]').style.height]
    assert.equal(Object.keys(live[0]).length, 15)
    for (let k = 0; k <= 20; k += 1) {
      await seek(pane, k)
      standsAsIn(places(pane), live[0])
      assert.deepEqual([radius(pane), req(pane, '[data-colony-map]').style.height], live.slice(1))
    }
    assert.deepEqual(places(pane), live[0])
  })
}

test('the kept zoom and scroll stay as cells come and go', async () => {
  const { pane } = await openGraph()
  await seek(pane, 20)
  await click(all(pane, '[data-colony-zoom] button')[1])
  const box = req(pane, '[data-colony-scroll]')
  box.scrollLeft = 90
  box.scrollTop = 40
  const before = places(pane)
  for (const k of [0, 6, 20]) {
    await seek(pane, k)
    standsAsIn(places(pane), before)
    assert.deepEqual([box.getAttribute('data-zoomed'), box.scrollLeft, box.scrollTop], ['true', 90, 40])
  }
})

// -- more than 18 jobs ------------------------------------------------------------------------

const ROUTES = ['code', 'frontend', 'review', 'adversary', 'judge', 'security', 'qa', 'design', 'plan', 'orchestrate', 'simplify', 'advisor', 'observer', 'debug', 'reverse', 'ops', 'research', 'audit', 'inventory', 'data', 'writing']
// The last three share the cell. Two of them join before most of the others, and one with post 9.
const crowd = () => ROUTES.map((route, i) => [`m${i}`, route, { 0: 0, 1: 0, 18: 4, 19: 4, 20: 9 }[i] ?? 6])

for (const [language, one, two, three, tally] of [
  ['en', '1 more job', '2 more jobs', '3 more jobs', ['2 jobs', '4 jobs', '20 jobs', '21 jobs']],
  ['pt-BR', 'mais 1 função', 'mais 2 funções', 'mais 3 funções', ['2 funções', '4 funções', '20 funções', '21 funções']],
]) {
  test(`the shared cell comes with the first job that it holds and counts only those that have joined (${language})`, async () => {
    const { pane } = await openGraph({ crew: crowd(), posts: talk(12, crowd()), language, width: 720 })
    const seen = async (k) => {
      await seek(pane, k)
      const tip = pane.querySelector('[data-colony-cell="other"] title')
      return [cells(pane).length, tip ? textOf(tip).split(' · ')[0] : null, textOf(req(pane, '[data-colony-tally] strong'))]
    }
    assert.deepEqual(await seen(3), [2, null, tally[0]])
    assert.deepEqual(await seen(4), [3, two, tally[1]])
    assert.deepEqual(await seen(6), [19, two, tally[2]])
    assert.deepEqual(await seen(9), [19, three, tally[3]])
    assert.deepEqual(await seen(3), [2, null, tally[0]])
    assert.equal(/0\/0/.test(pane.textContent), false)
  })
  test(`the shared cell with one job says so (${language})`, async () => {
    const crew = crowd().slice(0, 19)
    const { pane } = await openGraph({ crew, posts: talk(12, crew), language, width: 720 })
    await seek(pane, 3)
    assert.equal(cells(pane).includes('other'), false)
    await seek(pane, 4)
    assert.equal(textOf(req(pane, '[data-colony-cell="other"] title')).split(' · ')[0], one)
  })
}

// -- nothing points at a cell that is not there -----------------------------------------------

test('the card of a cell that goes away closes, and stays closed when the cell comes back', async () => {
  const { pane } = await openGraph()
  await seek(pane, 12)
  await click(req(pane, '[data-colony-cell-btn="job:Writer"]'))
  assert.equal(all(pane, '[data-colony-card="job:Writer"]').length, 1)
  await seek(pane, 5)
  assert.equal(all(pane, '[data-colony-card]').length, 1, 'the cell is still there')
  await seek(pane, 4)
  assert.deepEqual([all(pane, '[data-colony-card]').length, all(pane, '[data-colony-selection]').length], [0, 0])
  await seek(pane, 12)
  assert.deepEqual([all(pane, '[data-colony-card]').length, all(pane, '[data-colony-selection]').length], [0, 0])
})

for (const [what, sel] of [
  ['the cell', '[data-colony-cell-btn="job:Writer"]'],
  ['its ant', '[data-colony-ant="w1"]'],
  ['a row of its card', '[data-colony-card-row="w1"]'],
  ['the close button of its card', '[data-colony-card] button[aria-label="Close details"]'],
]) {
  test(`the focus on ${what} moves to the hub when the cell goes away`, async () => {
    const { pane } = await openGraph()
    await seek(pane, 12)
    await click(req(pane, '[data-colony-cell-btn="job:Writer"]'))
    await act(async () => req(pane, sel).focus())
    await seek(pane, 3)
    assert.equal(focused(pane), 'hub')
    assert.deepEqual(all(pane, '[data-colony-focus]').map((el) => el.getAttribute('data-colony-focus')), ['hub'])
    await seek(pane, 12)
    assert.equal(focused(pane), 'hub', 'and stays there')
  })
}

test('whatever holds the focus in a cell that goes away, the hub takes it over', async () => {
  // A crowded cell with its card open has every kind of thing that can take the focus.
  const crew = [...CREW, ...Array.from({ length: 24 }, (_, i) => [`x${i}`, 'writing', 5])]
  const { pane } = await openGraph({ crew })
  const open = async () => {
    await seek(pane, 12)
    if (!pane.querySelector('[data-colony-card]')) await click(req(pane, '[data-colony-cell-btn="job:Writer"]'))
    return all(pane, 'a[href], button, input, select, summary, [tabindex]').filter((el) => !el.disabled)
  }
  const staying = await (async () => { await seek(pane, 4); return new Set(all(pane, '*')) })()
  const count = (await open()).filter((el) => !staying.has(el)).length
  const kinds = new Set()
  for (let i = 0; i < count; i += 1) {
    const el = (await open()).filter((item) => !staying.has(item))[i]
    const what = [...el.attributes].map(({ name }) => name).find((name) => name.startsWith('data-colony')) ?? el.getAttribute('aria-label') ?? textOf(el)
    if (kinds.has(what)) continue
    kinds.add(what)
    await act(async () => el.focus())
    await seek(pane, 4)
    if (el.isConnected) continue
    assert.equal(focused(pane), 'hub', what)
  }
  for (const what of ['data-colony-cell-btn', 'data-colony-ant', 'data-colony-overflow-tip', 'data-colony-card-row']) assert.ok(kinds.has(what), what)
})

test('no line goes to a Member that has not joined, and a post to everyone reaches only those that are there', async () => {
  const posts = talk(20)
  posts[0] = { author: 'c1', text: '@f1 @v1 this is for you two', created_at: second(1) }
  posts[6] = { author: LEAD, text: '@all sync', created_at: second(7) }
  const { pane } = await openGraph({ posts })
  const lines = () => all(pane, '[data-beam]').map((el) => el.getAttribute('data-beam')).sort()
  await seek(pane, 1)
  assert.deepEqual(lines(), ['c1->f1'])
  await seek(pane, 7)
  assert.deepEqual(lines(), ['c1', 'c2', 'd1', 'f1', 'f2', 'q1', 'r1', 's1', 'w1'].map((name) => `${LEAD}->${name}`))
})

test('a cell that is not there stands in no way of a line', async () => {
  // The Lead writes to the Researcher twice. The Adversary joins between the two posts, right beside the way of the first.
  const posts = talk(20)
  for (const k of [4, 9]) posts[k - 1] = { author: LEAD, text: '@s1 hello', created_at: second(k) }
  const { pane } = await openGraph({ posts })
  const line = async (k) => {
    await seek(pane, k)
    return [cells(pane).includes('Adversary'), req(pane, '[data-beam] path').getAttribute('d')]
  }
  const [absent, there] = [await line(4), await line(9)]
  assert.deepEqual([absent[0], there[0]], [false, true])
  assert.notEqual(absent[1], there[1], 'the second one goes around its title')
  assert.deepEqual(await line(4), absent)
})

// -- posts that arrive meanwhile --------------------------------------------------------------

test('a new job that joins a running Replay gets its cell at its post, and moves and resizes nothing', async () => {
  for (const [crew, width] of [[CREW, 380], [CREW.slice(0, 3), 380], [CREW.slice(0, 3), 720], [CREW.slice(0, 1), 380], [CREW.slice(0, 5), 480]]) {
    const { env, pane } = await openGraph({ crew, posts: talk(20, crew), width })
    await seek(pane, 20)
    const [before, size] = [places(pane), radius(pane)]
    await seek(pane, 10)
    const middle = req(pane, '[data-colony-map]').outerHTML
    await arrive(env, [['p1', 'plan'], ['e1', 'extract'], ['p2', 'plan'], ['i1', 'inventory']])
    assert.ok(req(pane, '[data-colony-map]').outerHTML === middle, 'nothing changes at the post on screen')
    const came = []
    const seen = { ...before }
    for (let k = 20; k <= 24; k += 1) {
      await seek(pane, k)
      const now = places(pane)
      standsAsIn(seen, now)
      assert.equal(radius(pane), size)
      came.push(Object.keys(now).filter((id) => !(id in seen)))
      Object.assign(seen, now)
    }
    assert.deepEqual(came, [[], ['job:Planner'], ['job:Extractor'], [], ['job:Cataloger']])
    // The new ones have a place of their own, inside the map.
    const points = Object.values(seen).map((transform) => transform.match(/-?[\d.]+/g).map(Number))
    const R = Number(size)
    const map = req(pane, '[data-colony-map]').style
    for (const [i, [x, y]] of points.entries()) {
      assert.ok(x - R >= 0 && x + R <= parseFloat(map.width) && y - 0.87 * R >= 0 && y + 0.87 * R <= parseFloat(map.height), `cell ${i} is inside the map`)
      for (const [u, v] of points.slice(i + 1)) assert.ok(Math.hypot(x - u, y - v) > 1.73 * R, 'no two cells overlap')
    }
    await seek(pane, 20)
    assert.deepEqual(places(pane), before, 'and back')
    await cleanup()
  }
})

test('the layout has a place for every cell, for each number of jobs at the beginning and each number that joins later', () => {
  const ids = Array.from({ length: 45 }, (_, i) => `job:${i}`)
  const failed = []
  for (let first = 0; first <= 20; first += 1) {
    // As the pane asks for it: past the 18th job the last id is the shared cell.
    const layoutOf = (count) => colonyLayout(count > 18 ? [...ids.slice(0, 18), 'other'] : ids.slice(0, count), 380, 1, first)
    const before = layoutOf(first)
    for (let later = 0; later <= 25; later += 1) {
      try {
        const { cells: now, R, width, height } = layoutOf(first + later)
        assert.equal(now.length, Math.min(19, first + later))
        assert.equal(new Set(now.map(({ id }) => id)).size, now.length)
        assert.equal(new Set([`${before.hub.x} ${before.hub.y}`, ...now.map(({ x, y }) => `${x} ${y}`)]).size, now.length + 1)
        assert.deepEqual([R, width], [before.R, before.width])
        assert.deepEqual(now.slice(0, before.cells.length), before.cells)
        assert.ok(now.every(({ x, y }) => x - R >= 0 && x + R <= width && y - 0.86 * R >= 0 && y + 0.86 * R <= height))
      } catch (error) {
        failed.push(`${first} + ${later}: ${error.message.split('\n')[0]}`)
      }
    }
  }
  assert.deepEqual(failed, [])
})

for (const first of [0, 1, 2, 7, 17, 18, 19, 20]) {
  test(`every job that joins is in exactly one cell, in a Replay that began with ${first} jobs`, async () => {
    const plan = Array.from({ length: 3 }, (_, i) => ({ author: LEAD, text: `plan ${i + 1}`, created_at: second(i + 1) }))
    const { env, pane } = await openGraph({ crew: Array.from({ length: first }, (_, i) => [`w${i}`, `trade-${i}`, 0]), posts: plan })
    await seek(pane, 2)
    const seen = places(pane)
    // The operator is on another tab while the news comes.
    await click(req(pane, '[data-tab="overview"]'))
    await arrive(env, Array.from({ length: 25 }, (_, i) => [`w${first + i}`, `trade-${first + i}`]))
    await click(req(pane, '[data-tab="graph"]'))
    assert.deepEqual([at(pane), places(pane)], [2, seen])
    for (const later of new Set([1, 17 - first, 18 - first, 19 - first, 20 - first, 25])) {
      if (later < 1) continue
      await seek(pane, 3 + later)
      const joined = first + later
      const own = cells(pane).filter((id) => id !== 'other')
      assert.deepEqual(own, Array.from({ length: Math.min(18, joined) }, (_, i) => `trade-${i}`).sort(), `${later} later`)
      const shared = pane.querySelector('[data-colony-cell="other"] title')
      assert.equal(shared ? parseInt(textOf(shared), 10) : 0, Math.max(0, joined - 18), `${later} later, the shared cell`)
      const now = places(pane)
      assert.equal(new Set(Object.values(now)).size, Object.keys(now).length)
      standsAsIn(seen, now)
      Object.assign(seen, now)
    }
  })
}

test('new jobs past the 18th join the shared cell of a running Replay', async () => {
  const crew = crowd().slice(0, 17)
  const { env, pane } = await openGraph({ crew, posts: talk(12, crew), width: 720 })
  await seek(pane, 12)
  const [before, size] = [places(pane), radius(pane)]
  await arrive(env, [['x1', 'writing'], ['x2', 'extract'], ['x3', 'convert']])
  await seek(pane, 13)
  assert.deepEqual([cells(pane).length, cells(pane).includes('other')], [18, false])
  for (const [k, title] of [[14, '1 more job'], [15, '2 more jobs']]) {
    await seek(pane, k)
    assert.equal(textOf(req(pane, '[data-colony-cell="other"] title')).split(' · ')[0], title)
    standsAsIn(before, places(pane))
    assert.equal(radius(pane), size)
  }
})

// -- how it comes -----------------------------------------------------------------------------

test('a cell that comes with the post on screen lights up once, and no other one does', async () => {
  const motion = captureMotion(cleanups)
  const { pane } = await openGraph()
  const lit = () => motion.take().filter((part) => part.startsWith('join'))
  await ctrl(pane, 'start')
  assert.deepEqual(lit(), [], 'the cells of the first moment are simply there')
  const seen = {}
  for (let k = 1; k <= 6; k += 1) {
    await ctrl(pane, 'forward')
    seen[k] = lit()
  }
  // A second Coder joins with post 4, in a cell that is there.
  assert.deepEqual(seen, { 1: [], 2: ['join job:Reviewer'], 3: ['join job:QA', 'join job:Researcher'], 4: [], 5: ['join job:Writer'], 6: ['join job:Designer'] })
  await click(req(pane, '[data-graph-view="mentions"]'))
  motion.take()
  await click(req(pane, '[data-graph-view="colony"]'))
  assert.deepEqual(lit(), [], 'not again after a look at the other view')
})

test('with reduced motion a cell is there at once and nothing lights up', async () => {
  stubReducedMotion(true, cleanups)
  const motion = captureMotion(cleanups)
  const { pane } = await openGraph()
  await seek(pane, 4)
  await ctrl(pane, 'forward')
  assert.deepEqual([cells(pane), motion.take(), all(pane, '[data-colony-join]').length], [cellsAt(5), [], 0])
})
