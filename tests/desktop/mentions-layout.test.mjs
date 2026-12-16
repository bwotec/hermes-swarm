// Mentions slots, responsive layout, curved edges, and non-overlapping counts.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'

const { mentionsLayout, mentionsSlots } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const cleanups = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) fn(); await cleanup() })
const requireEl = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const overlaps = (a, b) => a.x < b.x + b.w - 1e-6 && b.x < a.x + a.w - 1e-6 && a.y < b.y + b.h - 1e-6 && b.y < a.y + a.h - 1e-6

function assertValidLayout(layout, names, maxWidth) {
  assert.ok(Number.isFinite(layout.width) && layout.width <= maxWidth + 1e-6 && Number.isFinite(layout.height) && layout.height > 0)
  assert.deepEqual(layout.nodes.map((n) => n.name), names)
  for (const n of layout.nodes) {
    assert.ok([n.x, n.y, n.w, n.h].every(Number.isFinite) && n.w > 0 && n.h > 0)
    assert.ok(n.x >= -1e-6 && n.y >= -1e-6 && n.x + n.w <= maxWidth + 1e-6 && n.y + n.h <= layout.height + 1e-6)
  }
  for (let i = 0; i < layout.nodes.length; i += 1)
    for (let j = i + 1; j < layout.nodes.length; j += 1)
      assert.equal(overlaps(layout.nodes[i], layout.nodes[j]), false, `${layout.nodes[i].name} overlaps ${layout.nodes[j].name}`)
}

function mockGraphWidth(initialWidth) {
  let width = initialWidth
  const [origRO, origWinRO, proto] = [globalThis.ResizeObserver, window.ResizeObserver, window.HTMLElement.prototype]
  const [origCW, origRect] = [Object.getOwnPropertyDescriptor(proto, 'clientWidth'), Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect')]
  const observers = []
  class FakeRO {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this) }
    observe(t) { this.targets.push(t) }
    unobserve(t) { this.targets = this.targets.filter((x) => x !== t) }
    disconnect() { this.disconnected = true; this.targets = [] }
  }
  globalThis.ResizeObserver = window.ResizeObserver = FakeRO
  const isBox = (el) => Boolean(el?.hasAttribute?.('data-graph-tab') || el?.hasAttribute?.('data-mentions-graph') || el?.parentElement?.hasAttribute?.('data-graph-tab'))
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return isBox(this) ? width : (origCW?.get?.call(this) ?? 0) } })
  proto.getBoundingClientRect = function getBoundingClientRect() {
    return isBox(this) ? { top: 0, left: 0, right: width, bottom: 320, width, height: 320, x: 0, y: 0 }
      : (origRect?.value?.call(this) ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 })
  }
  cleanups.push(() => {
    if (origRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = origRO
    if (origWinRO === undefined) delete window.ResizeObserver; else window.ResizeObserver = origWinRO
    if (origCW) Object.defineProperty(proto, 'clientWidth', origCW); else delete proto.clientWidth
    if (origRect) Object.defineProperty(proto, 'getBoundingClientRect', origRect); else delete proto.getBoundingClientRect
  })
  return {
    async resize(nextWidth) {
      width = nextWidth
      await act(async () => {
        for (const obs of observers.filter((o) => !o.disconnected)) {
          const entries = obs.targets.map((target) => ({ target, contentRect: { width, height: 320 } }))
          if (entries.length) obs.cb(entries, obs)
        }
      })
      await settle()
    },
  }
}

test('B2: mentionsSlots puts Lead first, authors in first-post order, silent in enlist order, and never moves slots once placed', () => {
  assert.equal(typeof mentionsSlots, 'function')
  const r = (name, created_at, role = 'worker') => ({ name, role, created_at })
  const roster = [r('impl-2', 300), r('silent-b', 200), r('silent-a', 200), r('coordinator', 100, 'coordinator'), r('impl-1', 150), r('silent-early', 120)]
  const initial = mentionsSlots(null, roster, ['impl-2', 'impl-1'])
  assert.deepEqual(initial, ['coordinator', 'impl-2', 'impl-1', 'silent-early', 'silent-a', 'silent-b'])
  const snap = [...initial]
  assert.deepEqual(mentionsSlots(initial, roster, ['impl-2', 'impl-1', 'silent-b']), initial, 'silent first post moves no slot')
  assert.deepEqual(initial, snap, 'prev is not mutated')
  const nextRoster = [...roster.filter((m) => m.name !== 'silent-a'), r('late-1', 400)]
  assert.deepEqual(mentionsSlots(initial, nextRoster, ['impl-2', 'impl-1', 'silent-b', 'late-1']), ['coordinator', 'impl-2', 'impl-1', 'silent-early', 'silent-b', 'late-1'])
})

test('A3: mentionsLayout uses ring with Lead on top for small Swarms and rows fallback for 16 and 20 Members at 360 and 380 px', () => {
  assert.equal(typeof mentionsLayout, 'function')
  for (const width of [380, 590]) {
    const names = ['coordinator', 'w-1', 'w-2', 'w-3', 'w-4']
    const ring = mentionsLayout(names, width)
    assert.equal(ring.mode, 'ring')
    assertValidLayout(ring, names, width)
    assert.ok(ring.nodes[0].y <= Math.min(...ring.nodes.map((n) => n.y)) + 1e-6, 'Lead sits at top of ring')
  }
  for (const count of [16, 20]) {
    const names = ['coordinator', ...Array.from({ length: count - 1 }, (_, i) => `w-${i + 1}`)]
    for (const width of [360, 380]) {
      const rows = mentionsLayout(names, width)
      assert.equal(rows.mode, 'rows')
      assertValidLayout(rows, names, width)
      for (let i = 1; i < rows.nodes.length; i += 1) assert.ok(rows.nodes[i].y > rows.nodes[i - 1].y)
      assert.ok(rows.nodes[0].x > 0 && rows.nodes[0].x + rows.nodes[0].w < width)
    }
  }
  for (const names of [[], ['coordinator'], ['coordinator', 'w-1']]) assertValidLayout(mentionsLayout(names, 360), names, 360)
})

test('A5: Mentions DOM curves opposite edges, scales stroke-width, dashes broadcast-only, keeps counts off nodes, and uses rows when crowded', async () => {
  const stage = mockGraphWidth(590)
  const members = [member('coordinator', { role: 'coordinator' }), member('a'), member('b'), member('c'), member('d'), member('e')]
  const posts = [
    ...Array.from({ length: 5 }, (_, i) => ({ author: 'coordinator', text: `@a direct ${i + 1}` })),
    { author: 'a', text: '@coordinator reply' }, { author: 'a', text: '@b @c ping' },
    { author: 'b', text: '@a @d pong' }, { author: 'coordinator', text: '@all sync' },
  ]
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
  await click(requireEl(pane, '[data-graph-view="mentions"]')); await stage.resize(590)

  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'ring')
  await click(button(pane, /Expand @all/))
  const edgeCA = requireEl(pane, '[data-mentions-edge="coordinator->a"]')
  const edgeAC = requireEl(pane, '[data-mentions-edge="a->coordinator"]')
  const edgeCE = requireEl(pane, '[data-mentions-edge="coordinator->e"]')
  assert.notEqual(edgeCA.getAttribute('d'), edgeAC.getAttribute('d'), 'opposite directions bend apart')
  assert.ok(Number(edgeCA.getAttribute('stroke-width')) > Number(edgeAC.getAttribute('stroke-width')))
  assert.ok((edgeCE.getAttribute('stroke-dasharray') ?? '').trim().length > 0, 'broadcast-only edge is dashed')
  assert.equal(['', 'none'].includes((edgeAC.getAttribute('stroke-dasharray') ?? '').trim()), true, 'direct edge is solid')

  const checkDomGeometry = (maxWidth, expectedNodes) => {
    const boxes = [...pane.querySelectorAll('[data-mentions-node]')].map((el) => ({
      name: el.getAttribute('data-mentions-node'), x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: parseFloat(el.style.width), h: parseFloat(el.style.height),
    }))
    const counts = [...pane.querySelectorAll('[data-mentions-count]')].map((el) => ({
      key: el.getAttribute('data-mentions-count'), x: Number(el.getAttribute('x')), y: Number(el.getAttribute('y')), text: textOf(el),
    }))
    assert.equal(boxes.length, expectedNodes)
    for (const b of boxes) assert.ok([b.x, b.y, b.w, b.h].every(Number.isFinite) && b.x >= -1e-6 && b.x + b.w <= maxWidth + 1e-6)
    for (const c of counts) {
      assert.ok(Number.isFinite(c.x) && Number.isFinite(c.y) && Number(c.text) > 0)
      for (const b of boxes) assert.equal(c.x >= b.x && c.x <= b.x + b.w && c.y >= b.y && c.y <= b.y + b.h, false, `${c.key} off ${b.name}`)
    }
    for (let i = 0; i < counts.length; i += 1)
      for (let j = i + 1; j < counts.length; j += 1)
        assert.equal(Math.abs(counts[i].x - counts[j].x) < 6 && Math.abs(counts[i].y - counts[j].y) < 6, false)
    return boxes.map((b) => `${b.name}:${b.x},${b.y}`).sort()
  }

  await stage.resize(380)
  const posBeforePoll = checkDomGeometry(380, 6)
  env.backend.addPost('sw1', { author: 'a', text: '@b live update' })
  env.backend.addPost('sw1', { author: 'e', text: '@a first post by silent' })
  await env.tick()
  assert.deepEqual(checkDomGeometry(380, 6), posBeforePoll, 'live poll and silent first post move no node')

  await stage.resize(360)
  checkDomGeometry(360, 6)
  assert.match(textOf(requireEl(pane, '[data-mentions-alt]')), /coordinator.*a.*(5.*1|6)/i)

  env.backend.setMembers('sw1', [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 17 }, (_, i) => member(`w-${i + 1}`))])
  await env.tick()
  await stage.resize(360)
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'rows')
  checkDomGeometry(360, 18)
})

const TRAVEL_DOT_RADIUS = 3.5
const THREE_NODE_RING = [member('coordinator', { role: 'coordinator' }), member('w-1'), member('w-2')]

function parseQuadPath(d) {
  const m = /^\s*M\s*([+-]?(?:\d+\.?\d*|\.\d+))[\s,]+([+-]?(?:\d+\.?\d*|\.\d+))\s*Q\s*([+-]?(?:\d+\.?\d*|\.\d+))[\s,]+([+-]?(?:\d+\.?\d*|\.\d+))[\s,]+([+-]?(?:\d+\.?\d*|\.\d+))[\s,]+([+-]?(?:\d+\.?\d*|\.\d+))\s*$/.exec(String(d ?? ''))
  if (!m) throw new Error(`expected quadratic SVG path, got: ${d}`)
  return { x0: Number(m[1]), y0: Number(m[2]), cx: Number(m[3]), cy: Number(m[4]), x1: Number(m[5]), y1: Number(m[6]) }
}

function quadExtrema1D(p0, pc, p1) {
  const values = [p0, p1]
  const denom = p0 - 2 * pc + p1
  if (Math.abs(denom) > 1e-12) {
    const t = (p0 - pc) / denom
    if (t > 0 && t < 1) values.push((1 - t) * (1 - t) * p0 + 2 * (1 - t) * t * pc + t * t * p1)
  }
  return [Math.min(...values), Math.max(...values)]
}

function quadPointAt(q, t) {
  const inv = 1 - t
  return [inv * inv * q.x0 + 2 * inv * t * q.cx + t * t * q.x1, inv * inv * q.y0 + 2 * inv * t * q.cy + t * t * q.y1]
}

function readStageBounds(pane, containerWidth) {
  const stageEl = requireEl(pane, '[data-mentions-graph]')
  const svg = requireEl(stageEl, 'svg')
  const parsePx = (value) => { const m = /(\d+(?:\.\d+)?)px/.exec(String(value ?? '')); return m ? Number(m[1]) : 0 }
  const stageHeight = parseFloat(stageEl.style.height)
  const cssWidth = stageEl.style.width.endsWith('px') ? parseFloat(stageEl.style.width) : Math.max(containerWidth, parsePx(stageEl.style.width))
  const stageWidth = Math.max(cssWidth, parsePx(stageEl.style.minWidth))
  const svgWidth = Number(svg.getAttribute('width'))
  const svgHeight = Number(svg.getAttribute('height'))
  const viewBox = (svg.getAttribute('viewBox') ?? '').trim().split(/\s+/).map(Number)
  assert.equal(viewBox.length, 4, 'svg viewBox has 4 numbers')
  assert.equal(viewBox.every(Number.isFinite), true, 'svg viewBox numbers are finite')
  const [vbX, vbY, vbW, vbH] = viewBox
  assert.equal(vbX, 0, 'svg viewBox x starts at 0')
  assert.equal(vbY, 0, 'svg viewBox y starts at 0')
  assert.equal(svgWidth, vbW, 'svg width matches viewBox width')
  assert.equal(svgHeight, vbH, 'svg height matches viewBox height')
  assert.equal(stageHeight, svgHeight, 'stage height matches svg height')
  assert.ok(svgWidth <= stageWidth + 1e-6, `svg width ${svgWidth} fits within stage width ${stageWidth}`)
  return { width: svgWidth, height: stageHeight }
}

function readNodeBoxes(pane) {
  return [...pane.querySelectorAll('[data-mentions-node]')].map((el) => ({
    name: el.getAttribute('data-mentions-node'),
    x: parseFloat(el.style.left),
    y: parseFloat(el.style.top),
    w: parseFloat(el.style.width),
    h: parseFloat(el.style.height),
  }))
}

function markerArrowBounds(svg, pathEl, q, strokeWidth) {
  const key = pathEl.getAttribute('data-mentions-edge')
  const match = /^url\(#(.+)\)$/.exec((pathEl.getAttribute('marker-end') ?? '').trim())
  if (!match) throw new Error(`edge ${key} missing marker-end url(#id)`)
  const marker = [...svg.querySelectorAll('marker')].find((el) => el.getAttribute('id') === match[1])
  if (!marker) throw new Error(`missing marker #${match[1]} for edge ${key}`)
  const polygon = marker.querySelector('polygon')
  if (!polygon) throw new Error(`missing polygon in marker #${match[1]}`)
  const vb = (marker.getAttribute('viewBox') ?? '').trim().split(/\s+/).map(Number)
  assert.ok(vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0, `marker #${match[1]} viewBox valid`)
  const [markerW, markerH] = [Number(marker.getAttribute('markerWidth')), Number(marker.getAttribute('markerHeight'))]
  const [refX, refY] = [Number(marker.getAttribute('refX') ?? 0), Number(marker.getAttribute('refY') ?? 0)]
  assert.ok([markerW, markerH, refX, refY].every(Number.isFinite) && markerW > 0 && markerH > 0, `marker #${match[1]} metrics valid`)
  const units = marker.getAttribute('markerUnits') || 'strokeWidth'
  const scale = Math.min(markerW / vb[2], markerH / vb[3]) * (units === 'userSpaceOnUse' ? 1 : strokeWidth)
  let [dx, dy] = [q.x1 - q.cx, q.y1 - q.cy]
  if (Math.hypot(dx, dy) < 1e-9) [dx, dy] = [q.x1 - q.x0, q.y1 - q.y0]
  const len = Math.hypot(dx, dy)
  assert.ok(len > 1e-9, `edge ${key} has non-zero end tangent`)
  const [tx, ty] = [dx / len, dy / len]
  const coords = (polygon.getAttribute('points') ?? '').trim().split(/[\s,]+/).map(Number)
  assert.ok(coords.length >= 6 && coords.length % 2 === 0 && coords.every(Number.isFinite), `marker #${match[1]} points valid`)
  const [xs, ys] = [[], []]
  for (let i = 0; i < coords.length; i += 2) {
    const [lx, ly] = [(coords[i] - refX) * scale, (coords[i + 1] - refY) * scale]
    xs.push(q.x1 + lx * tx - ly * ty)
    ys.push(q.y1 + lx * ty + ly * tx)
  }
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) }
}

function assertEdgesInsideStage(pane, containerWidth, dotRadius = TRAVEL_DOT_RADIUS) {
  const stage = readStageBounds(pane, containerWidth)
  const svg = requireEl(requireEl(pane, '[data-mentions-graph]'), 'svg')
  const edgeEls = [...svg.querySelectorAll('[data-mentions-edge]')]
  assert.ok(edgeEls.length > 0, 'at least one edge is rendered')
  const keys = []
  let maxCurveY = -Infinity
  for (const edgeEl of edgeEls) {
    const key = edgeEl.getAttribute('data-mentions-edge')
    keys.push(key)
    const q = parseQuadPath(edgeEl.getAttribute('d'))
    const strokeWidth = Number(edgeEl.getAttribute('stroke-width'))
    assert.ok(Number.isFinite(strokeWidth) && strokeWidth > 0, `${key} stroke-width is positive`)
    const halfStroke = strokeWidth / 2
    const [minX, maxX] = quadExtrema1D(q.x0, q.cx, q.x1)
    const [minY, maxY] = quadExtrema1D(q.y0, q.cy, q.y1)
    if (maxY > maxCurveY) maxCurveY = maxY
    assert.ok(minX - halfStroke >= -1e-6, `${key} curve+stroke minX ${(minX - halfStroke).toFixed(2)} < 0`)
    assert.ok(maxX + halfStroke <= stage.width + 1e-6, `${key} curve+stroke maxX ${(maxX + halfStroke).toFixed(2)} > stage width ${stage.width}`)
    assert.ok(minY - halfStroke >= -1e-6, `${key} curve+stroke minY ${(minY - halfStroke).toFixed(2)} < 0`)
    assert.ok(maxY + halfStroke <= stage.height + 1e-6, `${key} curve+stroke maxY ${(maxY + halfStroke).toFixed(2)} > stage height ${stage.height}`)
    assert.ok(minX - dotRadius >= -1e-6, `${key} curve+dot minX ${(minX - dotRadius).toFixed(2)} < 0`)
    assert.ok(maxX + dotRadius <= stage.width + 1e-6, `${key} curve+dot maxX ${(maxX + dotRadius).toFixed(2)} > stage width ${stage.width}`)
    assert.ok(minY - dotRadius >= -1e-6, `${key} curve+dot minY ${(minY - dotRadius).toFixed(2)} < 0`)
    assert.ok(maxY + dotRadius <= stage.height + 1e-6, `${key} curve+dot maxY ${(maxY + dotRadius).toFixed(2)} > stage height ${stage.height}`)
    const arrow = markerArrowBounds(svg, edgeEl, q, strokeWidth)
    assert.ok(arrow.minX >= -1e-6, `${key} arrowhead minX ${arrow.minX.toFixed(2)} < 0`)
    assert.ok(arrow.maxX <= stage.width + 1e-6, `${key} arrowhead maxX ${arrow.maxX.toFixed(2)} > stage width ${stage.width}`)
    assert.ok(arrow.minY >= -1e-6, `${key} arrowhead minY ${arrow.minY.toFixed(2)} < 0`)
    assert.ok(arrow.maxY <= stage.height + 1e-6, `${key} arrowhead maxY ${arrow.maxY.toFixed(2)} > stage height ${stage.height}`)
  }
  for (const box of readNodeBoxes(pane)) {
    assert.ok(box.x >= -1e-6 && box.x + box.w <= stage.width + 1e-6, `node ${box.name} x fits stage width ${stage.width}`)
    assert.ok(box.y >= -1e-6 && box.y + box.h <= stage.height + 1e-6, `node ${box.name} y fits stage height ${stage.height}`)
  }
  return { stage, keys: keys.sort(), maxCurveY }
}

async function openMentionsAtWidth(width, members, posts) {
  const stage = mockGraphWidth(width)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
  await click(requireEl(pane, '[data-graph-view="mentions"]')); await stage.resize(width)
  return { env, pane, stage }
}

test('three-node ring at 900 px keeps every edge curve extrema, stroke, arrowhead, and dot radius inside the stage', async () => {
  const posts = [
    { author: 'coordinator', text: '@w-1 @w-2 kick off' },
    { author: 'coordinator', text: '@w-1 extra detail 1' },
    { author: 'coordinator', text: '@w-1 extra detail 2' },
    { author: 'w-1', text: '@coordinator @w-2 hand off' },
    { author: 'w-2', text: '@coordinator @w-1 return arc' },
  ]
  const { env, pane } = await openMentionsAtWidth(900, THREE_NODE_RING, posts)
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'ring')
  const { keys, maxCurveY } = assertEdgesInsideStage(pane, 900, TRAVEL_DOT_RADIUS)
  assert.deepEqual(keys, ['coordinator->w-1', 'coordinator->w-2', 'w-1->coordinator', 'w-1->w-2', 'w-2->coordinator', 'w-2->w-1'])
  const maxNodeBottom = Math.max(...readNodeBoxes(pane).map((b) => b.y + b.h))
  assert.ok(maxCurveY > maxNodeBottom, 'lower return arc bends below the worker boxes')

  for (let i = 0; i < 7; i += 1) env.backend.addPost('sw1', { author: 'w-2', text: `@w-1 thicker return ${i + 1}` })
  await env.tick()
  const thickWidth = Number(requireEl(pane, '[data-mentions-edge="w-2->w-1"]').getAttribute('stroke-width'))
  assert.ok(thickWidth > 3, `expected thicker return stroke-width, got ${thickWidth}`)
  assertEdgesInsideStage(pane, 900, TRAVEL_DOT_RADIUS)
})

test('travelling dot midpoint lies inside the stage for every edge at 900 px including a two-recipient return-arc flight', async () => {
  const posts = [
    { author: 'coordinator', text: '@w-1 @w-2 kick off both' },
    { author: 'w-1', text: '@coordinator @w-2 hand off' },
    { author: 'w-2', text: '@coordinator @w-1 return review' },
    { author: 'coordinator', text: '@w-1 @w-2 follow up' },
    { author: 'w-1', text: '@coordinator @w-2 final check' },
  ]
  const expectedByStep = [
    ['coordinator->w-1', 'coordinator->w-2'],
    ['w-1->coordinator', 'w-1->w-2'],
    ['w-2->coordinator', 'w-2->w-1'],
    ['coordinator->w-1', 'coordinator->w-2'],
    ['w-1->coordinator', 'w-1->w-2'],
  ]
  const { pane } = await openMentionsAtWidth(900, THREE_NODE_RING, posts)
  await click(requireEl(pane, '[data-replay-control="start"]'))

  const observedEdges = new Set()
  for (let step = 1; step <= expectedByStep.length; step += 1) {
    await click(requireEl(pane, '[data-replay-control="forward"]'))
    const stage = readStageBounds(pane, 900)
    const dots = [...pane.querySelectorAll('[data-replay-dot]')]
    const dotKeys = dots.map((el) => el.getAttribute('data-replay-dot')).sort()
    assert.deepEqual(dotKeys, expectedByStep[step - 1], `step ${step} renders expected travelling dots`)
    for (const dot of dots) {
      const key = dot.getAttribute('data-replay-dot')
      observedEdges.add(key)
      const [cx, cy, r] = [Number(dot.getAttribute('cx')), Number(dot.getAttribute('cy')), Number(dot.getAttribute('r'))]
      assert.ok([cx, cy, r].every(Number.isFinite) && r > 0, `step ${step} dot ${key} has finite cx, cy, r`)
      const edgePath = parseQuadPath(requireEl(pane, `[data-mentions-edge="${key}"]`).getAttribute('d'))
      const [midX, midY] = quadPointAt(edgePath, 0.5)
      assert.ok(Math.abs(cx - midX) <= 0.05 && Math.abs(cy - midY) <= 0.05, `step ${step} dot ${key} sits at curve midpoint`)
      assert.ok(cx - r >= -1e-6, `step ${step} dot ${key} left ${(cx - r).toFixed(2)} < 0`)
      assert.ok(cx + r <= stage.width + 1e-6, `step ${step} dot ${key} right ${(cx + r).toFixed(2)} > stage width ${stage.width}`)
      assert.ok(cy - r >= -1e-6, `step ${step} dot ${key} top ${(cy - r).toFixed(2)} < 0`)
      assert.ok(cy + r <= stage.height + 1e-6, `step ${step} dot ${key} bottom ${(cy + r).toFixed(2)} > stage height ${stage.height}`)
    }
  }
  assert.deepEqual([...observedEdges].sort(), ['coordinator->w-1', 'coordinator->w-2', 'w-1->coordinator', 'w-1->w-2', 'w-2->coordinator', 'w-2->w-1'])
})

test('380 px Mentions layout keeps exact node boxes and stage size unchanged', async () => {
  const posts = [
    { author: 'coordinator', text: '@w-1 @w-2 kick off' },
    { author: 'w-1', text: '@coordinator @w-2 hand off' },
    { author: 'w-2', text: '@coordinator @w-1 return arc' },
  ]
  const expectedNodes380 = [
    { name: 'coordinator', x: 137, y: 24, w: 107, h: 30 },
    { name: 'w-1', x: 244, y: 189, w: 107, h: 30 },
    { name: 'w-2', x: 29, y: 189, w: 107, h: 30 },
  ]
  const { pane, stage } = await openMentionsAtWidth(380, THREE_NODE_RING, posts)
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'ring')
  assert.deepEqual(readNodeBoxes(pane), expectedNodes380, '380 px node boxes match base snapshot')
  assert.deepEqual(readStageBounds(pane, 380), { width: 380, height: 243 }, '380 px stage size unchanged')
  assertEdgesInsideStage(pane, 380, TRAVEL_DOT_RADIUS)

  await stage.resize(900)
  await stage.resize(380)
  assert.deepEqual(readNodeBoxes(pane), expectedNodes380, '380 px node boxes stay exact after resizing from 900 px')
  assert.deepEqual(readStageBounds(pane, 380), { width: 380, height: 243 }, '380 px stage size stays exact after resizing from 900 px')
})
