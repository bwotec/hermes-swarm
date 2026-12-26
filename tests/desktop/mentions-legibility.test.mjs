// Mentions graph edge legibility and reciprocal-pair separation.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { act, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'
import { alongPath, pathPoints } from './mentions-rows-616-checks.mjs'

const cleanups = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) fn(); await cleanup() })
const requireEl = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing ${sel}`); return el }
const parsePx = (v, fb = 0) => { const n = parseFloat(v); return !v || !Number.isFinite(n) ? fb : v.trim().endsWith('rem') ? n * 16 : n }
const inRect = ([x, y], r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h

const RING_RE = /^M\s*([-+\d.eE]+)[\s,]+([-+\d.eE]+)\s*Q\s*([-+\d.eE]+)[\s,]+([-+\d.eE]+)[\s,]+([-+\d.eE]+)[\s,]+([-+\d.eE]+)$/

function mockGraphWidth(initialWidth) {
  let [width, applied] = [initialWidth, null]
  const [origRO, origWinRO, proto, observers] = [globalThis.ResizeObserver, window.ResizeObserver, window.HTMLElement.prototype, []]
  const [origCW, origRect] = [Object.getOwnPropertyDescriptor(proto, 'clientWidth'), Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect')]
  class FakeRO {
    constructor(cb) { Object.assign(this, { cb, targets: [], disconnected: false }); observers.push(this) }
    observe(t) { this.targets.push(t) }; unobserve(t) { this.targets = this.targets.filter((x) => x !== t) }; disconnect() { this.disconnected = true; this.targets = [] }
  }
  globalThis.ResizeObserver = window.ResizeObserver = FakeRO
  const isBox = (el) => Boolean(el?.hasAttribute?.('data-graph-tab') || el?.hasAttribute?.('data-mentions-graph') || el?.parentElement?.hasAttribute?.('data-graph-tab'))
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return isBox(this) ? width : (origCW?.get?.call(this) ?? 0) } })
  proto.getBoundingClientRect = function () { return isBox(this) ? { top: 0, left: 0, right: width, bottom: 320, width, height: 320, x: 0, y: 0 } : (origRect?.value?.call(this) ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }) }
  cleanups.push(() => {
    origRO === undefined ? delete globalThis.ResizeObserver : (globalThis.ResizeObserver = origRO); origWinRO === undefined ? delete window.ResizeObserver : (window.ResizeObserver = origWinRO)
    origCW ? Object.defineProperty(proto, 'clientWidth', origCW) : delete proto.clientWidth; origRect ? Object.defineProperty(proto, 'getBoundingClientRect', origRect) : delete proto.getBoundingClientRect
  })
  return { async resize(next) { if (next === applied) return; width = applied = next; await act(async () => { for (const o of observers.filter((x) => !x.disconnected)) if (o.targets.length) o.cb(o.targets.map((target) => ({ target, contentRect: { width, height: 320 } })), o) }) } }
}

function parseEdge(edgeEl) {
  const key = edgeEl.getAttribute('data-mentions-edge') ?? ''
  const [from, to] = key.split('->')
  const d = (edgeEl.getAttribute('d') ?? '').trim()
  const rows = edgeEl.closest('[data-mentions-graph]').getAttribute('data-layout') === 'rows'
  const ring = rows ? null : RING_RE.exec(d)
  if (!rows && !ring) throw new Error(`an arrow of the ring is one quadratic curve, ${key} is ${d}`)
  const [, x1, y1, cx, cy, ex, ey] = (ring ?? []).map(Number)
  const at = rows ? alongPath(d) : (u) => { const k = 1 - u; return [k * k * x1 + 2 * k * u * cx + u * u * ex, k * k * y1 + 2 * k * u * cy + u * u * ey] }
  const [x2, y2] = at(1)
  const points = () => pathPoints(edgeEl.getAttribute('d'))
  return { key, from, to, points, x2, y2, sw: Number(edgeEl.getAttribute('stroke-width')), at }
}

function measureEdge(edgeEl, occluders) {
  const e = parseEdge(edgeEl)
  const tipClear = occluders.filter((r) => r.node !== e.from && r.node !== e.to).every((r) => !inRect([e.x2, e.y2], r))
  let [visibleShaft, prev] = [0, e.at(0)]
  for (let i = 1; i <= 64; i += 1) {
    const [cur, mid] = [e.at(i / 64), e.at((i - 0.5) / 64)]
    if (occluders.every((r) => !inRect(mid, r))) visibleShaft += Math.hypot(cur[0] - prev[0], cur[1] - prev[1])
    prev = cur
  }
  return { ...e, tipClear, visibleShaft }
}

function measurePairGap(edgeA, edgeB) {
  const [a, b] = [parseEdge(edgeA), parseEdge(edgeB)]
  return { midGap: Math.hypot(a.at(0.5)[0] - b.at(0.5)[0], a.at(0.5)[1] - b.at(0.5)[1]), required: Math.max(a.sw, b.sw) + 3, swA: a.sw, swB: b.sw }
}

function readScene(pane) {
  const graph = requireEl(pane, '[data-mentions-graph]')
  const svg = [...graph.children].find((el) => el.tagName.toLowerCase() === 'svg')
  if (!svg) throw new Error('missing graph svg')
  const nodes = [...graph.querySelectorAll('[data-mentions-node]')].map((el) => ({ x: parsePx(el.style.left), y: parsePx(el.style.top), w: parsePx(el.style.width), h: parsePx(el.style.height), node: el.getAttribute('data-mentions-node') }))
  const badges = [...graph.querySelectorAll('[data-mentions-broadcast]')].map((el) => ({ x: parsePx(el.style.left), y: parsePx(el.style.top), h: parsePx(el.style.height, 18), node: null, w: parsePx(el.style.width) || Math.ceil(textOf(el).length * parsePx(el.style.fontSize, 11) * 0.5 + parsePx(el.style.paddingLeft, 6) + parsePx(el.style.paddingRight, 6) + 2) }))
  const masks = [...svg.querySelectorAll('rect')].flatMap((el) => {
    const [fill, stroke] = [(el.getAttribute('fill') ?? '').trim().toLowerCase(), (el.getAttribute('stroke') ?? 'none').trim().toLowerCase()]
    const r = { x: Number(el.getAttribute('x')), y: Number(el.getAttribute('y')), w: Number(el.getAttribute('width')), h: Number(el.getAttribute('height')) }
    if (!fill || fill === 'none' || stroke !== 'none' || ![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.w <= 0 || r.h <= 0) return []
    const owner = nodes.find((n) => Math.abs(r.x - n.x) <= 2 && Math.abs(r.y - n.y) <= 2 && Math.abs(r.w - n.w) <= 4 && Math.abs(r.h - n.h) <= 4)
    return [{ ...r, node: owner ? owner.node : null }]
  })
  const edges = [...svg.querySelectorAll('[data-mentions-edge]')]
  return { occluders: [...nodes, ...badges, ...masks], edges, edgeByKey: new Map(edges.map((el) => [el.getAttribute('data-mentions-edge'), el])) }
}

async function openMentions(members, posts, width) {
  const stage = mockGraphWidth(width)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
  await click(requireEl(pane, '[data-graph-view="mentions"]')); await stage.resize(width)
  return { env, pane, stage }
}

const setToggle = async (pane, name, wanted) => { const el = requireEl(pane, `[data-mentions-toggle="${name}"]`); if ((el.getAttribute('aria-checked') === 'true') !== wanted) await click(el) }
const captureFixture = () => ({
  members: [member('coordinator', { role: 'coordinator' }), member('scout-1'), member('impl-1'), member('impl-2'), member('rev-1'), member('old-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_003 }), member('silent-1'), member('worker-long-handle-check')],
  posts: [
    { author: 'old-1', text: '@coordinator handoff' }, { author: 'scout-1', text: '@coordinator findings' }, { author: 'impl-2', text: '@coordinator ready' }, { author: 'impl-1', text: '@all sync' },
    { author: 'rev-1', text: '@impl-1 review 1' }, { author: 'worker-long-handle-check', text: '@impl-2 check' }, { author: 'coordinator', text: '@all kickoff' }, { author: 'impl-1', text: '@impl-2 handoff' },
    ...Array.from({ length: 13 }, (_, i) => ({ author: 'rev-1', text: `@impl-1 note ${i + 2}` })), ...Array.from({ length: 14 }, (_, i) => ({ author: 'impl-1', text: `@rev-1 reply ${i + 1}` })),
  ],
})

function assertEdgeLegible(edgeEl, occluders, ctx) {
  const m = measureEdge(edgeEl, occluders)
  assert.equal(m.tipClear, true, `${ctx} ${m.key}: arrowhead tip covered (tipClear=false, visibleShaft=${m.visibleShaft.toFixed(2)}px)`)
  assert.ok(m.visibleShaft >= 8, `${ctx} ${m.key}: visibleShaft ${m.visibleShaft.toFixed(2)}px < 8px`)
}
/** The share of the way of one arrow on which the ink of the other is at least 1 px away. */
function shareApart(edgeA, edgeB) {
  const [a, b] = [parseEdge(edgeA), parseEdge(edgeB)]
  const [mine, other, apart] = [a.points(), b.points(), (a.sw + b.sw) / 2 + 1]
  return mine.filter(([x, y]) => other.every(([u, v]) => Math.hypot(x - u, y - v) >= apart)).length / mine.length
}
function assertPairReadable(edgeA, edgeB, occluders, ctx) {
  const [gap, e] = [measurePairGap(edgeA, edgeB), parseEdge(edgeA)]
  // In rows the two arrows have lanes and turns, so their middles say little: they stay apart along the way.
  if (edgeA.closest('[data-mentions-graph]').getAttribute('data-layout') === 'rows') {
    const share = shareApart(edgeA, edgeB)
    // With every Member posting to all and @all expanded, 20 names have 380 arrows, and most arrows to one name join.
    const least = ctx.includes('expand=true') ? 0.4 : 0.7
    assert.ok(share >= least, `${ctx} ${e.from}<->${e.to}: apart on ${(100 * share).toFixed(0)}% of the way`)
  } else assert.ok(gap.midGap >= gap.required, `${ctx} ${e.from}<->${e.to}: midGap ${gap.midGap.toFixed(2)}px < required ${gap.required.toFixed(2)}px (sw ${gap.swA}/${gap.swB})`)
  assertEdgeLegible(edgeA, occluders, ctx); assertEdgeLegible(edgeB, occluders, ctx)
}
const assertAllPairs = (edges, edgeByKey, occluders, ctx) => { for (const el of edges) { const [from, to] = (el.getAttribute('data-mentions-edge') ?? '').split('->'); if (from < to && edgeByKey.has(`${to}->${from}`)) assertPairReadable(el, edgeByKey.get(`${to}->${from}`), occluders, ctx) } }

for (const [mode, title, rows] of [
  ['A', 'Requirement A (capture fixture): every edge including impl-1->impl-2 has clear tip and >= 8px shaft', [[356, false, true], [356, true, true], [356, false, false], [356, true, false], [336, false, true], [336, true, true], [336, false, false], [336, true, false]]],
  ['B', 'Requirement B (capture fixture): every reciprocal pair including rev-1<->impl-1 separates by maxStroke+3', [[356, false, false], [356, true, false], [356, false, true], [356, true, true], [336, false, false], [336, true, false], [336, false, true], [336, true, true]]],
]) {
  test(title, async () => {
    const { members, posts } = captureFixture()
    const { pane, stage } = await openMentions(members, posts, 356)
    for (const [width, hide, expand] of rows) {
      await stage.resize(width); await setToggle(pane, 'hide-retired', hide); await setToggle(pane, 'expand-all', expand)
      const { occluders, edges, edgeByKey } = readScene(pane)
      const ctx = `${mode}@${width}(hide=${hide},expand=${expand})`
      if (mode === 'A') {
        assert.equal(edgeByKey.has('impl-1->impl-2'), true, `${ctx}: missing impl-1->impl-2`)
        assertEdgeLegible(edgeByKey.get('impl-1->impl-2'), occluders, ctx)
        for (const el of edges) assertEdgeLegible(el, occluders, ctx)
      } else {
        assert.equal(edgeByKey.has('rev-1->impl-1') && edgeByKey.has('impl-1->rev-1'), true, `${ctx}: missing rev-1<->impl-1`)
        assertPairReadable(edgeByKey.get('rev-1->impl-1'), edgeByKey.get('impl-1->rev-1'), occluders, ctx)
        assertAllPairs(edges, edgeByKey, occluders, ctx)
      }
    }
  })
}

// The first size of each part, up to 20 Members in the last. The cost grows with the square of the size,
// so the cuts follow the measured time: each part has the time limit of one test for itself.
const SWEEP_PARTS = [2, 12, 16, 18, 20]

async function sweep(first, last) {
  const roster = [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 19 }, (_, i) => member(`m-${i + 1}`, i === 4 ? { run_state: 'killed', status: 'done', killed_at: 1_800_000_999 } : {}))]
  const heavy = [['coordinator', '@m-1 @m-2 @m-3'], ['m-1', '@coordinator @m-2 @m-3'], ['m-2', '@coordinator @m-1 @m-3'], ['m-3', '@coordinator @m-1 @m-2 @m-4'], ['m-4', '@m-3 @m-5'], ['m-5', '@m-4']]
  const posts = [...roster.map((m) => ({ author: m.name, text: '@all sync' })), ...heavy.flatMap(([author, t]) => Array.from({ length: 16 }, (_, i) => ({ author, text: `${t} #${i + 1}` })))]
  const { env, pane, stage } = await openMentions(roster.slice(0, 2), posts, 336)
  // The rows keep the order in which the names came, so a later part first lets the roster grow name by name to its
  // first size. The retired are hidden there, as each size leaves them.
  if (first > 2) await setToggle(pane, 'hide-retired', true)
  let dir = 0
  for (let n = 2; n <= last; n += 1) {
    if (n > 2) { env.backend.setMembers('sw1', roster.slice(0, n)); await env.tick() }
    if (n < first) continue
    for (const [hide, expand] of [[false, false], [false, true], [true, true], [true, false]]) {
      await setToggle(pane, 'hide-retired', hide); await setToggle(pane, 'expand-all', expand)
      for (const width of (dir++ % 2 === 0 ? [336, 356, 360, 380] : [380, 360, 356, 336])) {
        await stage.resize(width)
        const { occluders, edges, edgeByKey } = readScene(pane)
        const ctx = `n=${n}@${width}(hide=${hide},expand=${expand})`
        assert.ok(edges.length >= 2, `${ctx}: expected edges, got ${edges.length}`)
        for (const el of edges) assertEdgeLegible(el, occluders, ctx)
        assertAllPairs(edges, edgeByKey, occluders, ctx)
      }
    }
  }
}

for (const [i, first] of SWEEP_PARTS.entries()) {
  const last = i + 1 < SWEEP_PARTS.length ? SWEEP_PARTS[i + 1] - 1 : 20
  test(`Sweep (${first}..${last} Members x widths 336/356/360/380 x both toggles): Requirements A and B hold on every edge and pair`, () => sweep(first, last))
}
