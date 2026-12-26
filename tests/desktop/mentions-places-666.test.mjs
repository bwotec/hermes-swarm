// The names on the Mentions map stand together: a name that is not drawn has no place in the rows.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, cleanup, click, member, openPane, settle, setup } from './harness.mjs'
import { TALK, crew, faults, joinedHeads, pathPoints, recording } from './mentions-rows-616-checks.mjs'

const { mentionsFold, mentionsInColumns, mentionsJoins, mentionsLayout, mentionsLines, mentionsRowOrder, mentionsSlots, mentionsVisible, replayStateAt } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const LEAD = 'coordinator'
const T = 1_799_990_000
const BELOW = 24 // px between the lowest name and the end of the map
const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const orderOf = ({ posts, roster }) => mentionsJoins(posts, roster).map((join) => join.name)

/** What the pane draws at post `k`. */
function pointOf({ posts, roster }, k, { hideRetired = false, expandAll = false } = {}) {
  const frame = replayStateAt({ posts, roster, runs: [] }, k)
  const joined = new Set(mentionsJoins(posts, roster).filter((join) => join.k <= k).map((join) => join.name))
  const here = roster.filter((m) => joined.has(m.name)).map((m) => (frame.members[m.name] === 'retired' ? { ...m, run_state: 'killed' } : { ...m, killed_at: null, run_state: 'running' }))
  return mentionsVisible(frame.fold, here, { hideRetired, expandAll })
}

/** The rows of `boxes` from top to bottom, without the row of the Lead. */
const rowsOf = (boxes) => {
  const rows = new Map()
  for (const [name, box] of boxes) if (name !== LEAD) rows.set(box.y, [...(rows.get(box.y) ?? []), [name, box.x]])
  return [...rows].sort(([a], [b]) => a - b).map(([y, row]) => ({ y, xs: row.map(([, x]) => x).sort((a, b) => a - b) }))
}
/** Every row is full from the left, except the last one, and no row is left out. */
function assertTogether(boxes, columnXs, step, height, words) {
  const rows = rowsOf(boxes)
  rows.forEach(({ y, xs }, i) => {
    assert.equal(y, 24 + (i + 1) * step, `row ${i + 1} is not left out, ${words}`)
    assert.deepEqual(xs, columnXs.slice(0, i < rows.length - 1 ? columnXs.length : xs.length), `no free place in row ${i + 1}, ${words}`)
  })
  assert.equal(height, Math.max(...[...boxes.values()].map((box) => box.y + box.h)) + BELOW, `the end of the map, ${words}`)
}

const SIZES = [7, 9, 11, 13, 24, 47, 90, 160]
const WIDTHS = [306, 356, 377, 466, 589, 696, 876, 1076]

for (const hideRetired of [false, true]) {
  test(`at every point of a recording the names stand together, and one more post moves none of them${hideRetired ? ' (Hide retired)' : ''}`, () => {
    let looked = 0
    for (const n of SIZES) {
      const tape = recording(n)
      const { labelOf } = crew(n)
      const slots = mentionsSlots([], tape.roster, mentionsFold(null, tape.posts, tape.roster).firstPostOrder)
      const order = orderOf(tape)
      assert.deepEqual([...order].sort(), tape.roster.map((m) => m.name).sort(), 'each name once')
      // Every point of a small Swarm; in a large one a run of points at the start, in the middle and at the end.
      const last = tape.posts.length
      const points = Array.from({ length: last + 1 }, (_, k) => k).filter((k) => last < 60 || k < 12 || (k > last / 2 && k < last / 2 + 12) || k > last - 12)
      const drawn = points.map((k) => new Set(pointOf(tape, k, { hideRetired }).visibleNames))
      for (const width of WIDTHS) {
        const whole = mentionsLayout(slots, width, { labelOf })
        if (whole.mode !== 'rows') continue
        const columnXs = [...new Set(whole.nodes.slice(1).map((node) => node.x))].sort((a, b) => a - b)
        let before = null
        points.forEach((k, i) => {
          const layout = mentionsLayout(slots, width, { labelOf, shown: order.filter((name) => drawn[i].has(name)) })
          const boxes = new Map(layout.nodes.filter((node) => drawn[i].has(node.name)).map((node) => [node.name, node]))
          const words = `post ${k} of ${n} names at ${width} px`
          assert.deepEqual([...boxes.keys()].sort(), [...drawn[i]].sort(), words)
          assertTogether(boxes, columnXs, whole.step, layout.height, words)
          if (points[i - 1] === k - 1) {
            const left = [...drawn[i - 1]].some((name) => !drawn[i].has(name))
            assert.ok(hideRetired || !left, 'only Hide retired takes a name away')
            if (!left) for (const [name, { x, y, w }] of before) assert.deepEqual([boxes.get(name).x, boxes.get(name).y, boxes.get(name).w], [x, y, w], `${name}, ${words}`)
          }
          before = boxes
          looked += 1
        })
      }
    }
    assert.ok(looked > 1000, `only ${looked} maps were looked at`)
  })
}

test('names that join with one post stand as the posts name them, and a post of the same second changes nothing', () => {
  const at = (author, mentions, created_at) => ({ author, mentions, created_at })
  const roster = [[LEAD, 0], ['a-quiet', 0], ['b', 0], ['c-10', 5], ['c-9', 5], ['late', 9], ['never', 99]].map(([name, created_at]) => ({ name, role: name === LEAD ? LEAD : 'worker', created_at }))
  const posts = [at(LEAD, ['B'], 0), at(LEAD, ['C-9'], 5), at(LEAD, ['late', 'c-10'], 5), at('c-10', [], 6), at('never', [], 9), at('c-10', ['a-quiet'], 9)]
  assert.deepEqual(orderOf({ posts, roster }), [LEAD, 'b', 'a-quiet', 'c-9', 'c-10', 'late', 'never'])
})

// Recorded on 3eaf9b1, before the retired had a group. The places of the ring below are from 974a169.
test('with nobody retired, the first rows, arrows and numbers of the live map are the ones from before', () => {
  const hash = createHash('sha256')
  const first = (slots, width, labelOf, pairs, snap) => {
    const { columns, mode } = mentionsLayout(slots, width, { labelOf, snap })
    // Where the last two rows are not full, three columns and more had a free place in the first of them.
    const rest = (slots.length - 1) % (2 * columns)
    if (mode !== 'rows' || (columns > 2 && rest > columns)) return null
    return mentionsLayout(slots, width, { labelOf, snap, shown: mentionsInColumns(mentionsRowOrder([], slots, pairs), columns) })
  }
  const named = (a, b) => (a.name < b.name ? -1 : 1)
  let looked = 0
  for (let width = 306; width <= 1076; width += 11) for (const n of [9, 11, 14, 24, 25, 47, 60, 160]) {
    const { slots, labelOf } = crew(n)
    const pairs = slots.slice(1).flatMap((name, i) => (i % 3 ? [{ from: name, to: slots[i], direct: 1 + (i % 4) }] : []))
    const layout = first(slots, width, labelOf, pairs, 8)
    if (!layout) continue
    looked += 1
    hash.update(JSON.stringify([layout.width, layout.height, [...layout.nodes].sort(named).map(({ name, x, y, w, h }) => [name, x, y, w, h])]))
  }
  for (const width of [306, 356, 696]) for (const [talk, n] of [['heavy', 24], ['heavy', 40], ['usual', 47]]) {
    const { slots, labelOf } = crew(n)
    const layout = first(slots, width, labelOf, {}, 1)
    if (!layout) continue
    looked += 1
    const { lines, counts } = mentionsLines(layout, TALK[talk](slots))
    hash.update(JSON.stringify([lines.map((line) => [line.key, line.d]), counts.map((count) => [count.key, count.x, count.y, count.count])]))
  }
  assert.ok(looked > 300, `only ${looked} maps were looked at`)
  assert.equal(hash.digest('hex'), 'e4a9e13bd5c06c79368a70ac4af4bb30512fff31f31ae12f935ccf592f6a390a')
})

for (const expandAll of [false, true]) {
  test(`at the new places no arrow runs behind a name and no number covers a name or another arrow${expandAll ? ' (Expand @all)' : ''}`, () => {
    const seen = { numbers: 0, left: 0, sumOnLine: 0 }
    for (const [turn, n] of [11, 24, 47, 90].entries()) {
      const tape = recording(n)
      const { labelOf } = crew(n)
      const slots = tape.roster.map((m) => m.name)
      const order = orderOf(tape)
      // Two sizes together have every width.
      for (const [i, width] of WIDTHS.entries()) for (const share of i % 2 === turn % 2 ? [0.15, 0.4, 0.7, 1] : []) {
        const k = Math.max(1, Math.round(tape.posts.length * share) - i)
        const { visibleNames, edges } = pointOf(tape, k, { expandAll })
        const layout = mentionsLayout(slots, width, { labelOf, shown: order.filter((name) => visibleNames.includes(name)) })
        if (layout.mode !== 'rows' || !edges.length) continue
        const map = { layout, ...mentionsLines(layout, edges) }
        const { unnumbered, numberOnLine, ...wrong } = faults(map, edges)
        for (const [what, list] of Object.entries(wrong)) assert.deepEqual(list, [], `${what}, post ${k} of ${n} names at ${width} px`)
        assert.deepEqual(numberOnLine.filter((words) => !words.startsWith('sum:')), [], `the number of one arrow on another, post ${k} of ${n} names at ${width} px`)
        const large = new Set(edges.filter((edge) => edge.count > 1).map((edge) => edge.key))
        seen.numbers += large.size
        seen.left += unnumbered.filter((key) => large.has(key)).length
        seen.sumOnLine += numberOnLine.length
      }
    }
    assert.ok(seen.numbers > 300, `only ${seen.numbers} numbers were looked at`)
    // The shares that the rows of a whole roster keep too.
    assert.ok(seen.left <= 0.01 * seen.numbers, `${seen.left} of ${seen.numbers} numbers have no place`)
    assert.equal(seen.sumOnLine, 0)
  })
}

test('a sum at a shared arrowhead stands on its own arrows or is left out and counted, also at 306 px', () => {
  const all = (slots) => slots.flatMap((from) => slots.filter((to) => to !== from).map((to) => ({ key: `${from}->${to}`, from, to, count: 2, direct: 0, broadcast: 2, dashed: true })))
  const seen = { heads: 0, left: 0 }
  for (const width of [306, 356, 696]) for (const [talk, sizes] of [[all, [9, 12, 14]], [TALK.heavy, [17, 21, 24, 34, 40]], [TALK.usual, [24, 47]]]) for (const n of sizes) {
    const { slots, labelOf } = crew(n)
    const [edges, layout] = [talk(slots), mentionsLayout(slots, width, { labelOf, shown: slots })]
    if (layout.mode !== 'rows') continue
    const map = { layout, ...mentionsLines(layout, edges) }
    const found = faults(map, edges)
    for (const what of ['numberOnLine', 'numberOnName', 'numberOnHead', 'numberOnNumber', 'behindNames']) assert.deepEqual(found[what], [], `${what}, ${n} names at ${width} px`)
    const heads = joinedHeads(map.lines, edges).length
    assert.equal(map.counts.filter((count) => count.arrows > 1).length + map.sumsLeft, heads, `every shared head, ${n} names at ${width} px`)
    seen.heads += heads
    seen.left += map.sumsLeft
  }
  assert.ok(seen.left > 0 && seen.left < seen.heads / 2, `${seen.left} of ${seen.heads} sums are left out`)
})

// ---- in the pane ----

const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((t) => t.ms !== 250).fn() }); await settle() }
const boxesOf = (pane, attribute = 'data-mentions-node') => new Map([...pane.querySelectorAll(`[${attribute}]`)].map((el) => [el.getAttribute(attribute), { x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: parseFloat(el.style.width), h: parseFloat(el.style.height) }]))
const heightOf = (pane) => parseFloat(req(pane, '[data-mentions-graph]').style.height)
/** Where the columns of the map stand when every name is drawn. */
const columnsOf = (pane) => [...new Set([...boxesOf(pane)].filter(([name]) => name !== LEAD).map(([, box]) => box.x))].sort((a, b) => a - b)
const placesOf = (pane) => Object.fromEntries([...boxesOf(pane)].map(([name, { x, y }]) => [name, `${x},${y}`]).sort())

async function openMentions({ posts, roster }) {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  cleanups.push(() => env.unload())
  env.backend.swarm('sw1').posts.forEach((post, i) => { post.created_at = posts[i].created_at })
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]')); await env.tick()
  await click(req(pane, '[data-tab="graph"]')); await click(req(pane, '[data-graph-view="mentions"]'))
  // Every test starts from the map with every name.
  const ticked = pane.querySelector('[data-mentions-toggle="hide-retired"][aria-checked="true"]')
  if (ticked) await click(ticked)
  const seek = async (k) => {
    const slider = req(pane, 'input[type="range"]')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(slider, String(k))
      slider.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await settle()
  }
  return { env, pane, seek }
}

test('Replay draws the first names of a large Swarm right below the Lead, and the same point is the same map', async () => {
  const { pane, seek } = await openMentions(recording(24))
  assert.equal(boxesOf(pane).size, 24)
  const columnXs = columnsOf(pane)
  await click(req(pane, '[data-replay-control="start"]'))
  const forward = []
  for (let k = 1; k <= 14; k += 1) {
    await click(req(pane, '[data-replay-control="forward"]'))
    const boxes = boxesOf(pane)
    assert.ok(boxes.size < 24, 'not every name has joined')
    // The dimmed places of those who come next go on where the names end.
    assertTogether(new Map([...boxes, ...boxesOf(pane, 'data-mentions-later')]), columnXs, 54, heightOf(pane), `post ${k}`)
    forward.push(placesOf(pane))
  }
  for (let k = 13; k >= 1; k -= 1) {
    await click(req(pane, '[data-replay-control="back"]'))
    assert.deepEqual(placesOf(pane), forward[k - 1], `back at post ${k}`)
  }
  for (const k of [9, 3, 14]) {
    await seek(k)
    assert.deepEqual(placesOf(pane), forward[k - 1], `a jump to post ${k}`)
  }
})

test('a roster that fits the ring keeps in Replay the places from before', async () => {
  const { pane, seek } = await openMentions(recording(6))
  assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'ring')
  const seen = []
  for (const k of [1, 4, 8]) { await seek(k); seen.push([placesOf(pane), heightOf(pane)]) }
  const ring = { coordinator: '137,24', 'w-1': '244,79', 'w-2': '244,189', 'w-3': '137,244', 'w-4': '29,189', 'w-5': '29,79' }
  assert.deepEqual(seen, [[{ coordinator: ring.coordinator, 'w-1': ring['w-1'] }, 298], [{ coordinator: ring.coordinator, 'w-1': ring['w-1'], 'w-5': ring['w-5'] }, 298], [ring, 298]])
})

test('live with Hide retired the names stand together, a post moves none of them and the others close up when one leaves', async () => {
  const tape = recording(24)
  const { env, pane } = await openMentions(tape)
  const columnXs = columnsOf(pane)
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  const reading = () => [...boxesOf(pane)].sort(([, a], [, b]) => a.y - b.y || a.x - b.x).map(([name]) => name)
  const together = (words) => assertTogether(boxesOf(pane), columnXs, 54, heightOf(pane), words)
  const alive = tape.roster.filter((m) => m.killed_at == null).map((m) => m.name)
  assert.deepEqual([...boxesOf(pane).keys()].sort(), [...alive].sort())
  together('Hide retired on')
  const first = placesOf(pane)

  // One that has taken no part yet stands on the map too, and a new one comes last.
  const swarm = env.backend.swarm('sw1')
  env.backend.setMembers('sw1', [...swarm.members, { ...swarm.members[1], name: 'a-new', run_state: 'running', killed_at: null, created_at: T }])
  await poll(env)
  assert.equal(reading().at(-1), 'a-new', 'a silent name')
  env.backend.addPost('sw1', { author: 'a-new', text: `@${LEAD} here` })
  env.backend.addPost('sw1', { author: alive[2], text: `@${alive[1]} look` })
  await poll(env)
  assert.equal(reading().at(-1), 'a-new')
  const { 'a-new': _, ...others } = placesOf(pane)
  assert.deepEqual(others, first, 'a new post')
  together('one more name')

  const before = reading()
  await click(req(pane, '[data-graph-view="colony"]')); await click(req(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual(reading(), before, 'the Colony and back')
  const gone = before[1]
  env.backend.setMembers('sw1', env.backend.swarm('sw1').members.map((m) => (m.name === gone ? { ...m, run_state: 'killed', killed_at: T + 1 } : m)))
  await poll(env)
  assert.deepEqual(reading(), before.filter((name) => name !== gone), 'the others keep their order')
  together('one name less')

  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  assert.deepEqual(reading().slice(0, before.length - 1), before.filter((name) => name !== gone), 'with every name, those who are in the Swarm stay where they are')
  assert.equal(boxesOf(pane).size, 25, 'every name drawn again')
})

test('the Replay controls and the switches stand above the map, so its height moves none of them', async () => {
  const { pane, seek } = await openMentions(recording(24))
  const above = () => [...pane.querySelectorAll('[data-replay-control], [data-graph-view], [data-mentions-toggle], select')]
  const heights = new Set()
  for (const k of [1, 20, 60]) {
    await seek(k)
    heights.add(heightOf(pane))
    const map = req(pane, '[data-mentions-graph]')
    assert.ok(above().length >= 9)
    assert.equal(above().every((el) => Boolean(el.compareDocumentPosition(map) & 4)), true, `post ${k}`)
  }
  assert.ok(heights.size > 1, 'the map grew')
})

test('sums that have no room are in the notice below the map, with the numbers', async () => {
  const names = Array.from({ length: 13 }, (_, i) => `m-${i + 1}`)
  const roster = [member(LEAD, { role: LEAD, created_at: T }), ...names.map((name, i) => member(name, { created_at: T + i }))]
  const posts = [LEAD, ...names, LEAD, ...names].map((author, i) => ({ author, text: '@all sync', created_at: T + 100 + i }))
  const { pane } = await openMentions({ posts, roster })
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  const edges = [...pane.querySelectorAll('[data-mentions-edge]')].map((el) => { const key = el.getAttribute('data-mentions-edge'); const [from, to] = key.split('->'); return { key, from, to, d: el.getAttribute('d') } })
  assert.equal(edges.length, 14 * 13)
  assert.ok(edges.every(({ d }) => pathPoints(d).length > 1))
  const [heads, sums, numbers] = [joinedHeads(edges, edges).length, pane.querySelectorAll('[data-mentions-sum]').length, pane.querySelectorAll('[data-mentions-count]').length]
  assert.ok(sums < heads, 'not every sum has room')
  assert.match(req(pane, '[data-mentions-left-out]').textContent, new RegExp(`^${edges.length - numbers + heads - sums} numbers do not fit`))
  assert.equal(pane.querySelectorAll('[data-mentions-alt] li').length, edges.length + 14, 'the text has them all')
})
