// Shared fixtures, scroll/width mocks, and box-geometry helpers for Colony port tests.
import assert from 'node:assert/strict'
import { act, button, click, member, openPane, settle, setup } from './harness.mjs'

export const K = Math.sqrt(3) / 2
export const DIRS = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]]

export const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

export const approx = (actual, expected, eps, msg) =>
  assert.ok(Math.abs(actual - expected) <= eps, `${msg}: expected ${expected} ± ${eps}, got ${actual}`)

export const parsePair = (raw) => {
  const parts = (raw ?? '').split(',').map(Number)
  assert.equal(parts.length === 2 && parts.every(Number.isFinite), true, `invalid pair: "${raw}"`)
  return parts
}

export function pathEndpoints(el) {
  const pathEl = el.tagName.toLowerCase() === 'path' ? el : req(el, 'path')
  const nums = (pathEl.getAttribute('d') ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
  assert.equal(nums.length >= 4, true, `path too short: ${pathEl.getAttribute('d')}`)
  return { start: [nums[0], nums[1]], end: [nums.at(-2), nums.at(-1)] }
}

export function translateXY(el) {
  const m = /translate\(\s*(-?\d+(?:\.\d+)?)px\s*,\s*(-?\d+(?:\.\d+)?)px\s*\)/.exec(el.style.transform ?? '')
  assert.equal(m !== null, true, `missing translate transform: "${el.style.transform}"`)
  return [Number(m[1]), Number(m[2])]
}

export function stubReducedMotion(enabled, cleanups) {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({ matches: enabled && query === '(prefers-reduced-motion: reduce)', media: query })
  cleanups.push(() => { window.matchMedia = saved })
}

export function mockGraphWidth(initialWidth, cleanups, { innerHeight = 768 } = {}) {
  let width = initialWidth
  const [origRO, origWinRO] = [globalThis.ResizeObserver, window.ResizeObserver]
  const [hp, ep] = [window.HTMLElement.prototype, window.Element.prototype]
  const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight')
  const saved = ['clientWidth', 'clientHeight', 'scrollWidth', 'scrollHeight', 'scrollLeft', 'scrollTop', 'getBoundingClientRect']
    .map((k) => [k, Object.getOwnPropertyDescriptor(hp, k)])
  const origElRect = Object.getOwnPropertyDescriptor(ep, 'getBoundingClientRect')
  const scrollPos = new WeakMap()
  const observers = []

  class FakeRO {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this) }
    observe(t) { this.targets.push(t) }
    unobserve(t) { this.targets = this.targets.filter((x) => x !== t) }
    disconnect() { this.disconnected = true; this.targets = [] }
  }
  globalThis.ResizeObserver = window.ResizeObserver = FakeRO
  Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => innerHeight })

  const isScroll = (el) => Boolean(el?.hasAttribute?.('data-colony-scroll'))
  const isBox = (el) => Boolean(el && (el.hasAttribute?.('data-graph-tab') || isScroll(el) || el.hasAttribute?.('data-colony-map') || el.querySelector?.('[data-colony-map]')))
  const stageDim = (el, prop, fallback) => {
    const stage = el.querySelector?.('[data-colony-map]') ?? el.firstElementChild
    const v = parseFloat(stage?.style?.[prop] ?? '')
    return Number.isFinite(v) && v > 0 ? v : fallback
  }
  const boxH = (el) => { const v = parseFloat(el?.style?.height ?? ''); return Number.isFinite(v) && v > 0 ? v : 320 }
  const posOf = (el) => { let p = scrollPos.get(el); if (!p) { p = { left: 0, top: 0 }; scrollPos.set(el, p) } return p }
  const orig = Object.fromEntries(saved)

  Object.defineProperty(hp, 'clientWidth', { configurable: true, get() { return isBox(this) ? width : (orig.clientWidth?.get?.call(this) ?? 0) } })
  Object.defineProperty(hp, 'clientHeight', { configurable: true, get() { return isScroll(this) ? boxH(this) : (orig.clientHeight?.get?.call(this) ?? 0) } })
  Object.defineProperty(hp, 'scrollWidth', { configurable: true, get() { return isScroll(this) ? Math.max(width, stageDim(this, 'width', width)) : (orig.scrollWidth?.get?.call(this) ?? 0) } })
  Object.defineProperty(hp, 'scrollHeight', { configurable: true, get() { return isScroll(this) ? Math.max(boxH(this), stageDim(this, 'height', 320)) : (orig.scrollHeight?.get?.call(this) ?? 0) } })
  Object.defineProperty(hp, 'scrollLeft', {
    configurable: true,
    get() { return isScroll(this) ? Math.min(Math.max(0, this.scrollWidth - this.clientWidth), posOf(this).left) : (orig.scrollLeft?.get?.call(this) ?? 0) },
    set(v) { if (!isScroll(this)) { orig.scrollLeft?.set?.call(this, v); return } posOf(this).left = Math.max(0, Math.min(Math.max(0, this.scrollWidth - this.clientWidth), Number(v) || 0)) },
  })
  Object.defineProperty(hp, 'scrollTop', {
    configurable: true,
    get() { return isScroll(this) ? Math.min(Math.max(0, this.scrollHeight - this.clientHeight), posOf(this).top) : (orig.scrollTop?.get?.call(this) ?? 0) },
    set(v) { if (!isScroll(this)) { orig.scrollTop?.set?.call(this, v); return } posOf(this).top = Math.max(0, Math.min(Math.max(0, this.scrollHeight - this.clientHeight), Number(v) || 0)) },
  })
  const makeRect = (desc) => function getBoundingClientRect() {
    if (isBox(this)) { const h = isScroll(this) ? boxH(this) : 320; return { top: 0, left: 0, right: width, bottom: h, width, height: h, x: 0, y: 0 } }
    return desc?.value?.call(this) ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
  }
  hp.getBoundingClientRect = makeRect(orig.getBoundingClientRect)
  ep.getBoundingClientRect = makeRect(origElRect)

  cleanups.push(() => {
    if (origRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = origRO
    if (origWinRO === undefined) delete window.ResizeObserver; else window.ResizeObserver = origWinRO
    if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH); else delete window.innerHeight
    for (const [k, d] of saved) { if (d) Object.defineProperty(hp, k, d); else delete hp[k] }
    if (origElRect) Object.defineProperty(ep, 'getBoundingClientRect', origElRect); else delete ep.getBoundingClientRect
  })
  return {
    async resize(next) {
      width = next
      await act(async () => {
        for (const o of observers.filter((x) => !x.disconnected)) {
          if (o.targets.length) o.cb(o.targets.map((target) => ({ target, contentRect: { width, height: 320 } })), o)
        }
      })
      await settle()
    },
  }
}

export async function openGraph(swarmSpec, cleanups, { language = 'en', width = 380, innerHeight = 768 } = {}) {
  const stage = mockGraphWidth(width, cleanups, { innerHeight })
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...swarmSpec }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, language === 'pt-BR' ? 'Grafo' : 'Graph'))
  await stage.resize(width)
  return { env, pane, stage }
}

// -- Box geometry & overlap helpers -----------------------------------------------------------

export const hexOutside = (R, x, y) => Math.max(Math.abs(y) - K * R, K * Math.abs(x) + 0.5 * Math.abs(y) - K * R)

export const boxHexCross = (R, b) =>
  Math.max(hexOutside(R, b.x1, b.y1), hexOutside(R, b.x2, b.y1), hexOutside(R, b.x1, b.y2), hexOutside(R, b.x2, b.y2))

export function boxSep(a, b) {
  const dx = Math.max(0, a.x1 - b.x2, b.x1 - a.x2)
  const dy = Math.max(0, a.y1 - b.y2, b.y1 - a.y2)
  if (dx === 0 && dy === 0) {
    return -Math.min(Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1))
  }
  return Math.hypot(dx, dy)
}

export function boxesOfCell(res) {
  const out = []
  for (const line of res.titleLines) {
    const w = line.text.length * (line.fontSize >= 12 ? 6.8 : 6.0)
    out.push({ kind: 'title', x1: line.dx - w / 2, y1: line.dy - line.fontSize * 0.85, x2: line.dx + w / 2, y2: line.dy + line.fontSize * 0.15 })
  }
  if (res.count) {
    const w = Math.max(18, res.count.text.length * (res.count.fontSize * 0.6))
    out.push({ kind: 'count', x1: res.count.dx - w / 2, y1: res.count.dy - res.count.fontSize * 0.8, x2: res.count.dx + w / 2, y2: res.count.dy })
  }
  for (const ant of res.ants) {
    out.push({ kind: 'ant', x1: ant.dx - ant.width / 2, y1: ant.dy - ant.height / 2, x2: ant.dx + ant.width / 2, y2: ant.dy + ant.height / 2 })
    if (res.showNames) {
      out.push({ kind: 'name', x1: ant.dx - 28, y1: ant.dy + ant.height / 2 + 1, x2: ant.dx + 28, y2: ant.dy + ant.height / 2 + 13 })
    }
  }
  if (res.plusN) {
    const w = Math.max(14, res.plusN.text.length * (res.plusN.fontSize * 0.6))
    out.push({ kind: 'plusN', x1: res.plusN.dx - w / 2, y1: res.plusN.dy - res.plusN.fontSize / 2, x2: res.plusN.dx + w / 2, y2: res.plusN.dy + res.plusN.fontSize / 2 })
  }
  return out
}

export function boxesOfHub(res) {
  const q = res.queen
  const out = [{ kind: 'queen', x1: q.dx - q.width / 2, y1: q.dy - q.height / 2, x2: q.dx + q.width / 2, y2: q.dy + q.height / 2 }]
  for (const line of res.textLines) {
    const w = line.text.length * (line.fontSize * 0.58)
    out.push({ kind: line.kind, x1: line.dx - w / 2, y1: line.dy - line.fontSize * 0.85, x2: line.dx + w / 2, y2: line.dy + line.fontSize * 0.15 })
  }
  return out
}

// -- Fixtures (own handles and titles; shapes match the acceptance specs) ---------------------

/** Reference Swarm shape: 3 threads holding 2, 1 and 0 Members, plus Other with 13 retired Members. */
export function referenceShapeSwarm() {
  const retiredNames = [
    'view-builder', 'view-builder-2', 'view-builder-4', 'view-builder-5', 'auditor',
    'desk-auditor', 'desk-auditor-2', 'desk-auditor-4', 'spec-author',
    'spec-author-2', 'spec-author-4', 'spec-author-5', 'spec-author-6',
  ]
  const members = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running' }),
    member('spec-author-3', { status: 'done', run_state: 'killed', killed_at: 1_800_000_025 }),
    member('view-builder-3', { status: 'done', run_state: 'killed', killed_at: 1_800_000_027 }),
    member('desk-auditor-3', { status: 'done', run_state: 'killed', killed_at: 1_800_000_028 }),
    ...retiredNames.map((n, i) => member(n, { status: 'done', run_state: 'killed', killed_at: 1_800_000_010 + i })),
  ]
  const plan = {
    goal: 'Validate reference Swarm shape',
    threads: [
      { title: 'Phase 4 parser edits', tasks: [{ title: 'Write spec', owner: 'spec-author-3' }, { title: 'Update view', owner: 'view-builder-3' }] },
      { title: 'Stage 5 live-view check', tasks: [{ title: 'Capture views', owner: 'desk-auditor-3' }] },
      { title: 'Queue status', tasks: [] },
    ],
  }
  return { members, plan }
}

/** 20-thread Swarm (19 cells: 18 threads + Other); thread-0 has 10 Members (2 waiting, 3 working). */
export function twentyThreadSwarm(posts = []) {
  const core = [
    member('c-0', { status: 'done', run_state: 'stopped' }),
    member('c-1', { status: 'working' }),
    member('c-2', { status: 'review', waiting_on: ['w-1'] }),
    member('c-3', { status: 'idle', run_state: 'stopped' }),
    member('c-4', { status: 'needs_attention', waiting_on: ['coordinator'] }),
    member('c-5', { status: 'working' }),
    member('c-6', { status: 'queued', run_state: 'planned' }),
    member('c-7', { status: 'working' }),
    member('c-8', { status: 'done', run_state: 'stopped' }),
    member('c-9', { status: 'idle', run_state: 'stopped', waiting_on: ['w-2'] }),
  ]
  const others = Array.from({ length: 19 }, (_, i) => {
    const n = i + 1
    if (n === 1) return member('w-1', { status: 'review', waiting_on: ['c-8'] })
    if (n === 3) return member('w-3', { status: 'review', waiting_on: ['w-4'] })
    return member(`w-${n}`, { status: 'working' })
  })
  const threads = [
    { title: 'Core pipeline', tasks: core.map((m) => ({ title: `Work ${m.name}`, owner: m.name })) },
    ...others.map((m, i) => ({ title: `Stream ${i + 1}`, tasks: [{ title: `Task ${i + 1}`, owner: m.name }] })),
  ]
  return { members: [member('coordinator', { role: 'coordinator' }), ...core, ...others], plan: { goal: 'Scale', threads }, posts }
}

/** Four-thread Swarm with 1-3 Members per cell and long titles. */
export function fourThreadSwarm() {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('alpha-1', { status: 'done', run_state: 'stopped' }),
    member('beta-1', { status: 'working' }), member('beta-2', { status: 'review', waiting_on: ['alpha-1'] }),
    member('gamma-1', { status: 'working' }), member('gamma-2', { status: 'working' }), member('gamma-3', { status: 'done', run_state: 'stopped' }),
    member('delta-1', { status: 'done', run_state: 'stopped' }), member('delta-2', { status: 'working' }),
  ]
  const plan = {
    goal: 'Four streams',
    threads: [
      { title: 'Checkout pipeline validation', tasks: [{ title: 'Ship checkout', owner: 'alpha-1' }] },
      { title: 'Payment webhook hardening', tasks: [{ title: 'Retry logic', owner: 'beta-1' }, { title: 'Audit signatures', owner: 'beta-2' }] },
      { title: 'Inventory ledger reconcile', tasks: [{ title: 'Sync stock', owner: 'gamma-1' }, { title: 'Lock rows', owner: 'gamma-2' }, { title: 'Verify totals', owner: 'gamma-3' }] },
      { title: 'Notification delivery audit', tasks: [{ title: 'Queue alerts', owner: 'delta-1' }, { title: 'Trace retries', owner: 'delta-2' }] },
    ],
  }
  return { members, plan }
}
