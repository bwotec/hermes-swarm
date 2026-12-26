// The Mentions map of a roster that does not fit the ring: names in rows, arrows around the names.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'
import { TALK, crew, faults, joinedHeads } from './mentions-rows-616-checks.mjs'

const { mentionsInColumns, mentionsLayout, mentionsLines, mentionsRowOrder } = await import(new URL(`file://${PLUGIN_PATH}`).href)

// The stage is 24 px narrower than the pane: these are panes of 330 to 1100 px.
const [NARROWEST, WIDEST] = [306, 1076]
const WIDTHS = [306, 313, 336, 356, 377, 409, 466, 531, 589, 640, 696, 762, 836, 876, 941, 1003, 1076]
const COLUMN_TOP_TO_BOTTOM = (n) => 24 + (n - 1) * 48 + 30 + 24 // the height of the one column that the rows replace
const mapOf = (n, width, talk, lead, more = 0) => {
  const { slots, labelOf } = crew(n, lead)
  const edges = TALK[talk](slots).map((edge) => ({ ...edge, count: edge.count + more }))
  const { columns } = mentionsLayout(slots, width, { labelOf })
  const layout = mentionsLayout(slots, width, { labelOf, shown: columns ? mentionsInColumns(mentionsRowOrder([], slots, edges), columns) : slots })
  return { slots, labelOf, layout, edges, ...(layout.mode === 'rows' ? mentionsLines(layout, edges) : {}) }
}

test('a roster that fits the ring is laid out exactly as before', () => {
  const hash = createHash('sha256')
  for (let width = NARROWEST; width <= WIDEST; width += 1) for (let n = 1; n <= 60; n += 1) {
    const layout = mentionsLayout(['coordinator', ...Array.from({ length: n - 1 }, (_, i) => `w-${i + 1}`)], width)
    if (layout.mode === 'ring') hash.update(JSON.stringify(layout))
  }
  // Recorded before the rows, over the same widths and rosters.
  assert.equal(hash.digest('hex'), '5449d5da8609460266df82fafb7a2a4bb263d0db5461bae0ebbbb44fd1d30c1b')
})

test('from 2 to 60 names, no two names overlap, each is inside the stage and the map is never taller than one column', () => {
  for (const width of [356, 466, 876]) for (let n = 2; n <= 60; n += 1) {
    const { slots, layout } = mapOf(n, width, 'sparse')
    assert.deepEqual(layout.nodes.map((node) => node.name).sort(), [...slots].sort())
    assert.equal(layout.width, width)
    if (layout.mode === 'rows') assert.ok(layout.height <= COLUMN_TOP_TO_BOTTOM(n), `${n} names at ${width} px: ${layout.height} px tall`)
    layout.nodes.forEach((a, i) => {
      assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= width && a.y + a.h <= layout.height, `${a.name} inside ${width} px`)
      for (const b of layout.nodes.slice(i + 1)) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.name} over ${b.name}`)
    })
  }
})

test('one more pixel of width never moves a name far, except where one more column fits', () => {
  for (const n of [11, 24, 46]) {
    let last = null
    for (let width = NARROWEST; width <= WIDEST; width += 1) {
      const { layout } = mapOf(n, width, 'sparse')
      if (last?.mode === 'rows' && layout.mode === 'rows' && last.columns === layout.columns) {
        layout.nodes.forEach((node, i) => assert.ok(Math.abs(node.x - last.nodes[i].x) <= 2 && node.y === last.nodes[i].y, `${node.name} at ${width} px`))
      }
      last = layout
    }
  }
})

test('names that write to each other stand one above the other, and a post or a new name moves none of them', () => {
  const slots = ['coordinator', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'i', 'j']
  const pair = (from, to, direct = 1) => ({ from, to, direct, broadcast: 0 })
  const talk = { 'a->e': pair('a', 'e', 2), 'e->a': pair('e', 'a'), 'g->b': pair('g', 'b'), 'coordinator->c': pair('coordinator', 'c', 9), 'd->c': { from: 'd', to: 'c', direct: 0, broadcast: 4 } }
  const order = mentionsRowOrder([], slots, talk)
  assert.deepEqual(order, ['coordinator', 'a', 'e', 'b', 'g', 'c', 'd', 'f', 'i', 'j'])
  const place = (at) => new Map(mentionsLayout(slots, 356, { shown: mentionsInColumns(at, 2) }).nodes.map((node) => [node.name, node]))
  const nodes = place(order)
  for (const [upper, lower] of [['a', 'e'], ['b', 'g']]) {
    assert.equal(nodes.get(upper).x, nodes.get(lower).x, `${upper} and ${lower} in one column`)
    assert.equal(nodes.get(lower).y - nodes.get(upper).y, 54, `${lower} right below ${upper}`)
  }
  assert.deepEqual(mentionsRowOrder(order, slots, { ...talk, 'c->d': pair('c', 'd', 30), 'a->b': pair('a', 'b', 30) }), order, 'new posts')
  assert.deepEqual(mentionsRowOrder(order, [...slots, 'h'], talk), [...order, 'h'], 'a new name')
  assert.deepEqual(mentionsRowOrder(order, slots.filter((name) => name !== 'b'), talk), order.filter((name) => name !== 'b'), 'a name that left')
})

// Widths of the words at 12 px and weight 500 in the pane's own font, measured in the installed Desktop.
const WORD_WIDTHS = { Coordinator: 69.4, Coordenador: 76.1, 'Reviewer 12': 65.1, 'Researcher 12': 79.2 }
const BESIDE_THE_WORD = 37 // the ant, its gap, the padding and the border

test('the name of the Lead is whole in both languages at every width, and so is every name that fits the box', () => {
  for (const lead of ['Coordinator', 'Coordenador']) for (let width = NARROWEST; width <= WIDEST; width += 1) {
    const { layout, labelOf } = mapOf(24, width, 'sparse', lead)
    if (layout.mode !== 'rows') continue
    const widest = Math.max(...layout.nodes.map((node) => node.w))
    // The roster ends at Reviewer 10 and Researcher 3, which are no wider than these.
    for (const node of layout.nodes.slice(1)) {
      const word = labelOf(node.name).startsWith('Researcher') ? 'Researcher 12' : 'Reviewer 12'
      assert.ok(node.w >= Math.min(widest, WORD_WIDTHS[word] + BESIDE_THE_WORD), `${labelOf(node.name)} in ${node.w} px at ${width} px`)
    }
    assert.ok(layout.nodes[0].w >= WORD_WIDTHS[lead] + BESIDE_THE_WORD, `${lead} in ${layout.nodes[0].w} px at ${width} px`)
  }
})

for (const talk of Object.keys(TALK)) {
  test(`${talk} talk: no arrow runs behind a name, and heads and numbers cover no name and not each other`, () => {
    const seen = { numbers: 0, numberOnLine: 0, unnumbered: 0, sameWay: 0 }
    // Neighbouring widths take turns with the sizes of the roster, so that together they have every third size.
    for (const [lead, step, turns] of [['Coordinator', 3, 3], ['Coordenador', 7, 2]]) for (const [at, width] of WIDTHS.entries()) for (let n = 7 + step * (at % turns); n <= 60; n += step * turns) {
      // One more Mention for every pair, so that every arrow has a number to place: a 1 has none.
      const map = mapOf(n, width, talk, lead, 1)
      if (map.layout.mode !== 'rows') continue
      assert.ok(map.edges.length > 0, `${n} names have something to draw`)
      const { unnumbered, numberOnLine, sameWay, ...wrong } = faults(map, map.edges)
      seen.numbers += map.counts.length
      seen.numberOnLine += numberOnLine.length
      assert.deepEqual(numberOnLine.filter((words) => !words.startsWith('sum:')), [], `the number of one arrow on another, ${n} names at ${width} px`)
      seen.unnumbered += unnumbered.length
      seen.sameWay += sameWay.length
      for (const [what, list] of Object.entries(wrong)) assert.deepEqual(list, [], `${what}, ${n} names at ${width} px`)
    }
    assert.ok(seen.numbers > 1000, `only ${seen.numbers} numbers were looked at`)
    // Heavy talk has four to five arrows for each name. A shared head has its sum there, or the map counts it as left out.
    assert.equal(seen.numberOnLine, 0, 'no number stands on another line')
    // A number without a free place is left out, and the map says how many are.
    const without = { sparse: 0, usual: 0, tickets: 0.01, heavy: 0.1 }[talk]
    // Two names that both have too many arrows and face each other in one row: a few of their arrows share a stretch.
    assert.ok(seen.sameWay <= (talk === 'heavy' ? 0.0005 : 0) * seen.numbers, `${seen.sameWay} arrows run on the way of an unrelated one`)
    assert.ok(seen.unnumbered <= without * seen.numbers, `${seen.unnumbered} of ${seen.numbers} numbers have no place`)
  })
}

test('an arrow has its own head, except where more reach one side of a name than it has room for', () => {
  for (const talk of Object.keys(TALK)) for (const width of WIDTHS) for (const n of [9, 11, 24, 46, 60]) {
    const map = mapOf(n, width, talk)
    if (map.layout.mode !== 'rows') continue
    let without = 0
    for (const { to, arrows } of joinedHeads(map.lines, map.edges)) {
      const all = map.edges.filter((edge) => edge.to === to).length
      assert.ok(all >= 3, `${arrows.length} of ${all} arrows to ${to} share a head, ${n} names at ${width} px, ${talk}`)
      const total = map.counts.find((count) => count.to === to && count.arrows === arrows.length)
      if (!total) { without += 1; continue }
      assert.equal(total.count, map.edges.filter((edge) => arrows.includes(edge.key)).reduce((sum, edge) => sum + edge.count, 0), `the number at the shared head of ${to}`)
    }
    assert.equal(without, map.sumsLeft, `the heads without a sum are counted, ${n} names at ${width} px, ${talk}`)
  }
})
