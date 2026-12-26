// Graph tab & Colony map: tab visibility, pure colonyLayout, cells, progress, titles,
// ants/handles/overflow, waiting links, beams & reduced motion, zoom/pan, keyboard card, i18n.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  REPO,
  absent,
  act,
  button,
  cleanup,
  click,
  hasButton,
  member,
  openPane,
  settle,
  setup,
  textOf, showRetired,
} from './harness.mjs'
import { assertJoins, byThread } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { MESSAGES, TABS, planModel } = plugin

const RING1 = [
  [0, -1],
  [1, 0],
  [-1, 1],
  [1, -1],
  [0, 1],
  [-1, 0],
]
const RING2 = [
  [2, -1],
  [-2, 1],
  [0, -2],
  [2, 0],
  [-2, 2],
  [1, -2],
  [1, 1],
  [-2, 0],
  [2, -2],
  [0, 2],
  [-1, 2],
  [-1, -1],
]
const SLOT18 = [0, 3]

const cleanups = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  await cleanup()
})

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

const tabLabels = (pane) => [...pane.querySelectorAll('[role="tab"] [data-tab-label]')].map(textOf)

/** Mock GraphTab container measurements (clientWidth, getBoundingClientRect, ResizeObserver). */
function mockGraphWidth(initialWidth) {
  let width = initialWidth
  const origRO = globalThis.ResizeObserver
  const origWinRO = window.ResizeObserver
  const htmlProto = window.HTMLElement.prototype
  const elProto = window.Element.prototype
  const origClientWidth = Object.getOwnPropertyDescriptor(htmlProto, 'clientWidth')
  const origClientHeight = Object.getOwnPropertyDescriptor(htmlProto, 'clientHeight')
  const origScrollWidth = Object.getOwnPropertyDescriptor(htmlProto, 'scrollWidth')
  const origScrollHeight = Object.getOwnPropertyDescriptor(htmlProto, 'scrollHeight')
  const origScrollLeft = Object.getOwnPropertyDescriptor(htmlProto, 'scrollLeft')
  const origScrollTop = Object.getOwnPropertyDescriptor(htmlProto, 'scrollTop')
  const origHtmlRect = Object.getOwnPropertyDescriptor(htmlProto, 'getBoundingClientRect')
  const origElRect = Object.getOwnPropertyDescriptor(elProto, 'getBoundingClientRect')
  const scrollPos = new WeakMap()
  const observers = []

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = []
      this.disconnected = false
      observers.push(this)
    }
    observe(target) {
      this.targets.push(target)
    }
    unobserve(target) {
      this.targets = this.targets.filter((t) => t !== target)
    }
    disconnect() {
      this.disconnected = true
      this.targets = []
    }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  window.ResizeObserver = FakeResizeObserver

  const isScrollBox = (el) => Boolean(el?.hasAttribute?.('data-colony-scroll'))
  const isGraphBox = (el) =>
    Boolean(
      el &&
        (el.hasAttribute?.('data-graph-tab') ||
          el.hasAttribute?.('data-colony-scroll') ||
          el.hasAttribute?.('data-colony-map') ||
          el.querySelector?.('[data-colony-map]')),
    )
  const stageDim = (el, prop, fallback) => {
    const stage = el.querySelector?.('[data-colony-map]') ?? el.firstElementChild
    const v = parseFloat(stage?.style?.[prop] ?? '')
    return Number.isFinite(v) && v > 0 ? v : fallback
  }
  const boxHeight = (el) => {
    const v = parseFloat(el?.style?.height ?? '')
    return Number.isFinite(v) && v > 0 ? v : 320
  }
  const posOf = (el) => {
    let p = scrollPos.get(el)
    if (!p) { p = { left: 0, top: 0 }; scrollPos.set(el, p) }
    return p
  }

  Object.defineProperty(htmlProto, 'clientWidth', {
    configurable: true,
    get() {
      return isGraphBox(this) ? width : (origClientWidth?.get?.call(this) ?? 0)
    },
  })
  Object.defineProperty(htmlProto, 'clientHeight', {
    configurable: true,
    get() {
      return isScrollBox(this) ? boxHeight(this) : (origClientHeight?.get?.call(this) ?? 0)
    },
  })
  Object.defineProperty(htmlProto, 'scrollWidth', {
    configurable: true,
    get() {
      return isScrollBox(this) ? Math.max(width, stageDim(this, 'width', width)) : (origScrollWidth?.get?.call(this) ?? 0)
    },
  })
  Object.defineProperty(htmlProto, 'scrollHeight', {
    configurable: true,
    get() {
      return isScrollBox(this) ? Math.max(boxHeight(this), stageDim(this, 'height', 320)) : (origScrollHeight?.get?.call(this) ?? 0)
    },
  })
  Object.defineProperty(htmlProto, 'scrollLeft', {
    configurable: true,
    get() {
      if (!isScrollBox(this)) return origScrollLeft?.get?.call(this) ?? 0
      const maxL = Math.max(0, this.scrollWidth - this.clientWidth)
      return Math.min(maxL, posOf(this).left)
    },
    set(val) {
      if (!isScrollBox(this)) { origScrollLeft?.set?.call(this, val); return }
      const maxL = Math.max(0, this.scrollWidth - this.clientWidth)
      posOf(this).left = Math.max(0, Math.min(maxL, Number(val) || 0))
    },
  })
  Object.defineProperty(htmlProto, 'scrollTop', {
    configurable: true,
    get() {
      if (!isScrollBox(this)) return origScrollTop?.get?.call(this) ?? 0
      const maxT = Math.max(0, this.scrollHeight - this.clientHeight)
      return Math.min(maxT, posOf(this).top)
    },
    set(val) {
      if (!isScrollBox(this)) { origScrollTop?.set?.call(this, val); return }
      const maxT = Math.max(0, this.scrollHeight - this.clientHeight)
      posOf(this).top = Math.max(0, Math.min(maxT, Number(val) || 0))
    },
  })
  const makeRect = (origDesc) =>
    function getBoundingClientRect() {
      if (isGraphBox(this)) {
        const h = isScrollBox(this) ? boxHeight(this) : 320
        return { top: 0, left: 0, right: width, bottom: h, width, height: h, x: 0, y: 0 }
      }
      return (
        origDesc?.value?.call(this) ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
      )
    }
  htmlProto.getBoundingClientRect = makeRect(origHtmlRect)
  elProto.getBoundingClientRect = makeRect(origElRect)

  const restore = () => {
    if (origRO === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origRO
    if (origWinRO === undefined) delete window.ResizeObserver
    else window.ResizeObserver = origWinRO
    for (const [k, d] of [
      ['clientWidth', origClientWidth], ['clientHeight', origClientHeight],
      ['scrollWidth', origScrollWidth], ['scrollHeight', origScrollHeight],
      ['scrollLeft', origScrollLeft], ['scrollTop', origScrollTop],
      ['getBoundingClientRect', origHtmlRect],
    ]) {
      if (d) Object.defineProperty(htmlProto, k, d)
      else delete htmlProto[k]
    }
    if (origElRect) Object.defineProperty(elProto, 'getBoundingClientRect', origElRect)
    else delete elProto.getBoundingClientRect
  }
  cleanups.push(restore)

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
    liveObservers: () => observers.filter((o) => !o.disconnected),
  }
}

/** Stub Element.prototype.animate to capture beam-dot animations without polluting LiveDot. */
function captureDotAnimations() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const calls = []
  proto.animate = function animate(frames, options) {
    const dot = this.getAttribute?.('data-beam-dot') ?? null
    const record = {
      dot,
      iterations: typeof options === 'number' ? 1 : (options?.iterations ?? 1),
      cancelled: false,
    }
    calls.push(record)
    return {
      cancel: () => {
        record.cancelled = true
      },
      finish: () => {},
      onfinish: null,
    }
  }
  cleanups.push(() => {
    if (orig === undefined) delete proto.animate
    else proto.animate = orig
  })
  return {
    dotCalls: () => calls.filter((c) => c.dot !== null),
    clear: () => calls.splice(0),
  }
}

function stubReducedMotion(enabled) {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({
    matches: enabled && query === '(prefers-reduced-motion: reduce)',
    media: query,
  })
  cleanups.push(() => {
    window.matchMedia = saved
  })
}

async function openGraph(swarmSpec, { language = 'en', width = null } = {}) {
  const stage = width !== null ? mockGraphWidth(width) : null
  // The Colony groups Members by job: each fixture thread becomes the job of the Members it owns.
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...byThread(swarmSpec) }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, language === 'pt-BR' ? 'Grafo' : 'Graph'))
  if (stage) await stage.resize(width)
  return { env, pane, stage }
}

function parseViewBox(svg) {
  const raw = svg.getAttribute('viewBox') ?? ''
  const parts = raw.trim().split(/[\s,]+/).map(Number)
  assert.equal(parts.length, 4, `expected 4 numbers in viewBox, got "${raw}"`)
  for (const n of parts) assert.ok(Number.isFinite(n), `non-finite viewBox "${raw}"`)
  return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] }
}

function cellGeometrySig(cell) {
  const transform = cell.getAttribute('transform') ?? ''
  const shape = cell.querySelector('polygon, path')
  const geom = shape?.getAttribute('points') ?? shape?.getAttribute('d') ?? ''
  assert.ok(transform || geom, 'cell has rendered SVG geometry')
  return `${transform}|${geom}`
}

function isHandleVisible(root, name) {
  const el = root.querySelector(`[data-colony-handle="${name}"]`)
  if (!el) return false
  if (el.style.display === 'none' || el.style.visibility === 'hidden') return false
  if (el.getAttribute('visibility') === 'hidden' || el.getAttribute('aria-hidden') === 'true') return false
  return textOf(el).length > 0
}

function mapCameraSig(pane) {
  const map = requireEl(pane, '[data-colony-map]')
  const svg = requireEl(pane, '[data-colony-svg]')
  const scroll = requireEl(pane, '[data-colony-scroll]')
  return `${svg.getAttribute('viewBox') ?? ''}|${map.getAttribute('data-colony-radius') ?? ''}|${scroll.scrollLeft},${scroll.scrollTop}`
}

const approx = (actual, expected, eps = 1e-5, msg) =>
  assert.ok(Math.abs(actual - expected) <= eps, msg ?? `expected ${actual} ≈ ${expected} (±${eps})`)

function resolveCssVar(value, rootStyle) {
  let cur = (value ?? '').trim()
  for (let depth = 0; depth < 8; depth += 1) {
    if (!cur.startsWith('var(') || !cur.endsWith(')')) return cur
    const inner = cur.slice(4, -1).trim()
    const comma = inner.indexOf(',')
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim()
    const fallback = comma === -1 ? '' : inner.slice(comma + 1).trim()
    const defined = rootStyle.getPropertyValue(name).trim()
    cur = defined || fallback
  }
  return cur
}

function hasPointerEventsNone(el) {
  return Boolean(el && (el.getAttribute('pointer-events') === 'none' || el.style.pointerEvents === 'none'))
}

function progressStrokeOf(root, id) {
  const el = requireEl(root, `[data-colony-progress="${id}"]`)
  const raw = (el.getAttribute('stroke-dasharray') ?? '').trim()
  const parts = raw.split(/[\s,]+/).map(Number)
  assert.equal(parts.length, 2, `${id} expected 2 numbers in stroke-dasharray, got "${raw}"`)
  const [dash, perim] = parts
  assert.ok(Number.isFinite(dash) && Number.isFinite(perim) && perim > 0, `${id} invalid stroke-dasharray "${raw}"`)
  return {
    ratioAttr: Number(el.getAttribute('data-progress-ratio')),
    dash,
    perim,
    strokeRatio: dash / perim,
    opacity: el.getAttribute('stroke-opacity'),
  }
}

function beamKeys(pane) {
  return [...pane.querySelectorAll('[data-beam]')]
    .map((el) => `${el.getAttribute('data-beam')}#${el.getAttribute('data-beam-seq')}`)
    .sort()
}

// -- Tab strip & README -----------------------------------------------------------------------

test('TABS shows Graph fifth in both languages and README lists all six tabs with Graph fifth', async () => {
  assert.deepEqual(
    TABS.map(({ id, shown }) => `${id}:${shown}`),
    ['overview:true', 'board:true', 'decisions:true', 'members:true', 'graph:true', 'history:true'],
  )
  const graphEntry = TABS.find((t) => t.id === 'graph')
  assert.equal(typeof graphEntry?.view, 'function')

  const envEn = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] })
  const paneEn = await openPane(envEn)
  await click(button(paneEn, /Ship/))
  await envEn.tick()
  assert.deepEqual(tabLabels(paneEn), ['Overview', 'Board', 'Decisions', 'Members', 'Graph', 'Raw'])
  await cleanup()

  const envPt = await setup({ language: 'pt-BR', swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] })
  const panePt = await openPane(envPt)
  await click(button(panePt, /Ship/))
  await envPt.tick()
  assert.deepEqual(tabLabels(panePt), ['Visão geral', 'Board', 'Decisões', 'Membros', 'Grafo', 'Raw'])

  const readme = readFileSync(path.join(REPO, 'README.md'), 'utf8')
  const paneLine = readme.split('\n').find((line) => line.includes('**Desktop pane.**')) ?? ''
  assert.match(paneLine, /\b(six|6)\b/i, `README pane line should mention six tabs: ${paneLine}`)
  assert.doesNotMatch(paneLine, /\bfive\b/i, `README pane line should not say five tabs: ${paneLine}`)
  assert.match(
    paneLine,
    /Overview.*Board.*Decisions.*Members.*Graph.*Raw/,
    `README pane line must list the six tabs with Graph fifth: ${paneLine}`,
  )
})

// -- Pure colonyLayout (threshold removed, spacing with gap) ----------------------------------

test('COLONY_HANDLE_THRESHOLD is removed and colonyLayout returns fixed axial coordinates with gap spacing for 1, 6, 7, 18 and >18 threads', () => {
  const { colonyLayout } = plugin
  assert.equal(plugin.COLONY_HANDLE_THRESHOLD, undefined)
  assert.equal(typeof colonyLayout, 'function')

  const makeIds = (n) => Array.from({ length: n }, (_, i) => `thread-${i}`)

  const checkCase = (count, expectedCoords) => {
    const ids = makeIds(count)
    const snapshot = [...ids]
    const layout = colonyLayout(ids, 380)
    assert.deepEqual(ids, snapshot, 'colonyLayout does not mutate input array')
    assert.deepEqual(colonyLayout(ids, 380), layout, 'colonyLayout is deterministic')

    assert.equal(layout.hub.id, 'hub')
    assert.equal(layout.hub.kind, 'hub')
    assert.equal(layout.hub.q, 0)
    assert.equal(layout.hub.r, 0)
    approx(layout.hub.x, layout.ox, 1e-6)
    approx(layout.hub.y, layout.oy, 1e-6)
    assert.equal(layout.hub.ring, 0)

    assert.equal(layout.cells.length, expectedCoords.length)
    const R = layout.R
    const G = layout.G
    assert.ok(R > 0)
    approx(layout.radius, R, 1e-6)
    approx(G, R + layout.gap / 2, 1e-6)
    for (let i = 0; i < expectedCoords.length; i += 1) {
      const cell = layout.cells[i]
      const [eq, er] = expectedCoords[i]
      assert.equal(cell.index, i)
      assert.equal(cell.q, eq, `count=${count} slot ${i} q`)
      assert.equal(cell.r, er, `count=${count} slot ${i} r`)
      approx(cell.x - layout.hub.x, 1.5 * G * eq, 1e-6, `count=${count} slot ${i} x`)
      approx(cell.y - layout.hub.y, Math.sqrt(3) * G * (er + eq / 2), 1e-6, `count=${count} slot ${i} y`)
      const expectedRing = i < 6 ? 1 : i < 18 ? 2 : 3
      assert.equal(cell.ring, expectedRing, `count=${count} slot ${i} ring`)
    }
    return layout
  }

  const l1 = checkCase(1, RING1.slice(0, 1))
  assert.equal(l1.cells[0].id, 'thread-0')
  // Hub and slot 0 are separated by the gap: center-to-center distance is sqrt(3) * (R + gap / 2).
  approx(Math.hypot(l1.cells[0].x - l1.hub.x, l1.cells[0].y - l1.hub.y), Math.sqrt(3) * l1.G)

  checkCase(6, RING1)
  checkCase(7, [...RING1, RING2[0]])
  const l18 = checkCase(18, [...RING1, ...RING2])
  const l21 = checkCase(21, [...RING1, ...RING2, SLOT18])

  // Past 18 threads: slots 0..17 keep exact coordinates and slot 18 holds Other with overflowIds.
  approx(l21.R, l18.R, 1e-6, 'radius unchanged from 18 to 21 threads')
  assert.equal(l21.gap, l18.gap)
  for (let i = 0; i < 18; i += 1) {
    assert.equal(l21.cells[i].id, l18.cells[i].id)
    assert.equal(l21.cells[i].q, l18.cells[i].q)
    assert.equal(l21.cells[i].r, l18.cells[i].r)
    approx(l21.cells[i].x, l18.cells[i].x, 1e-6)
    approx(l21.cells[i].y, l18.cells[i].y, 1e-6)
  }
  const other = l21.cells[18]
  assert.equal(other.id, 'other')
  assert.equal(other.kind, 'other')
  assert.deepEqual(other.overflowIds, ['thread-18', 'thread-19', 'thread-20'])

  // <= 18 real threads plus explicit 'other' for threadless Members places 'other' in the next slot.
  const withOther = colonyLayout(['thread-0', 'thread-1', 'other'], 380)
  assert.equal(withOther.cells.length, 3)
  assert.equal(withOther.cells[2].id, 'other')
  assert.equal(withOther.cells[2].kind, 'other')
  assert.deepEqual([withOther.cells[2].q, withOther.cells[2].r], RING1[2])

  const eighteenPlusOther = colonyLayout([...makeIds(18), 'other'], 380)
  assert.equal(eighteenPlusOther.cells.length, 19)
  assert.equal(eighteenPlusOther.cells[18].id, 'other')
  assert.equal(eighteenPlusOther.cells[18].kind, 'other')
  assert.deepEqual([eighteenPlusOther.cells[18].q, eighteenPlusOther.cells[18].r], SLOT18)
})

test('colonyLayout fits every flat-topped hex vertex inside viewBox with viewBox.width <= width at 380 and 360 px', () => {
  const { colonyLayout } = plugin
  assert.equal(typeof colonyLayout, 'function')

  for (const width of [380, 360]) {
    for (const count of [0, 1, 3, 6, 7, 18, 22]) {
      const ids = Array.from({ length: count }, (_, i) => `thread-${i}`)
      const layout = colonyLayout(ids, width)
      const { viewBox: vb, R, fit, gap, fitRadius, G } = layout
      assert.ok(R >= 12 && R <= 108, `width=${width} count=${count} R in [12, 108]`)
      approx(gap, Math.max(3, Math.min(7, 2 * fit - 85)), 1e-6, `width=${width} count=${count} gap`)
      approx(fitRadius, Math.max(12, Math.min(108, fit - gap / 2)), 1e-6)
      approx(G, R + gap / 2, 1e-6)
      assert.deepEqual([vb.x, vb.y], [0, 0])
      assert.ok(vb.width > 0 && vb.height > 0, `width=${width} count=${count} positive viewBox`)
      assert.ok(vb.width <= width + 1e-6, `width=${width} count=${count}: viewBox.width ${vb.width} <= ${width}`)

      for (const hex of [layout.hub, ...layout.cells]) {
        for (let k = 0; k < 6; k += 1) {
          const angle = (Math.PI / 3) * k
          const vx = hex.x + R * Math.cos(angle)
          const vy = hex.y + R * Math.sin(angle)
          assert.ok(
            vx >= vb.x - 1e-5 && vx <= vb.x + vb.width + 1e-5,
            `width=${width} count=${count} ${hex.id} vertex x=${vx} outside [${vb.x}, ${vb.x + vb.width}]`,
          )
          assert.ok(
            vy >= vb.y - 1e-5 && vy <= vb.y + vb.height + 1e-5,
            `width=${width} count=${count} ${hex.id} vertex y=${vy} outside [${vb.y}, ${vb.y + vb.height}]`,
          )
        }
      }
    }
  }
})

// -- Summary line -----------------------------------------------------------------------------

test('Graph summary line shows headSeq posts and elapsed minutes in English (singular/plural) and pt-BR', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), member('impl-1')]
  const thirtyFive = Array.from({ length: 35 }, (_, i) => ({ author: i % 2 ? 'impl-1' : 'coordinator', text: `p${i + 1}` }))

  for (const [language, pattern] of [
    ['en', /\b35 posts in 34 min 00 s\b/],
    ['pt-BR', /\b35 posts em 34 min 00 s\b/],
  ]) {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts: thirtyFive }] })
    const sw = env.backend.swarm('sw1')
    sw.posts[sw.posts.length - 1].created_at = sw.created_at + 34 * 60
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, language === 'pt-BR' ? 'Grafo' : 'Graph'))
    assert.match(textOf(requireEl(pane, '[data-graph-tab]')), pattern)
    await cleanup()
  }

  for (const [language, pattern] of [
    ['en', /\b1 post in 1 min 00 s\b/],
    ['pt-BR', /\b1 post em 1 min 00 s\b/],
  ]) {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts: [{ text: 'first' }] }] })
    const sw = env.backend.swarm('sw1')
    sw.posts[0].created_at = sw.created_at + 60
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, language === 'pt-BR' ? 'Grafo' : 'Graph'))
    const summaryText = textOf(requireEl(pane, '[data-graph-tab]'))
    assert.match(summaryText, pattern)
    assert.doesNotMatch(summaryText, /\b1 posts\b/)
    await cleanup()
  }
})

// -- Fit at 380/360, title clamp, <title>, untitled fallback ----------------------------------

test('map fits 380 and 360 px widths at rest, cuts a long title to one line with the full words in <title>, shows more of it zoomed in, and keeps English job titles in pt-BR', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('impl-2'), member('impl-3')]
  const midPlan = {
    goal: 'Ship checkout',
    threads: [
      { title: 'Accessibility and edge cases', goal: 'A11y pass', tasks: [{ title: 'Audit focus', owner: 'impl-1' }] },
      { title: '', goal: 'Cleanup', tasks: [{ title: 'Sweep', owner: 'impl-2' }] },
      { title: 'Telemetry', goal: 'Trace', tasks: [{ title: 'Trace', owner: 'impl-3' }] },
    ],
  }
  const { pane, stage } = await openGraph({ members, plan: midPlan }, { width: 380 })
  const vb380 = parseViewBox(requireEl(pane, '[data-colony-svg]'))
  assert.ok(vb380.width <= 380 + 1e-6, `viewBox width ${vb380.width} fits 380`)

  await stage.resize(360)
  const vb360 = parseViewBox(requireEl(pane, '[data-colony-svg]'))
  assert.ok(vb360.width <= 360 + 1e-6, `viewBox width ${vb360.width} fits 360`)

  // 3 job cells at 360 px -> R = 66.9: one cut title line with the full title inside <title>.
  const cell0 = requireEl(pane, '[data-colony-cell="job:Accessibility and edge cases"]')
  const label0 = requireEl(pane, '[data-colony-label="job:Accessibility and edge cases"]')
  const midLines0 = [...label0.querySelectorAll('[data-colony-title]')].map(textOf)
  assert.equal(midLines0.length, 1, 'the title is one line')
  assert.match(midLines0[0], /^Accessibilit.*…$/)
  assert.match(textOf(requireEl(cell0, 'title')), /^Accessibility and edge cases\b/)

  // impl-2 owns a task of an untitled thread: its cell is its own job, Worker, after the other jobs.
  const label1 = requireEl(pane, '[data-colony-label="job:Worker"]')
  assert.equal(textOf(requireEl(label1, '[data-colony-title]')), 'Worker')

  // Zoom in -> R = 107.04: the same line holds more of the words.
  await click(button(pane, 'Zoom in'))
  const fullLines0 = [...requireEl(pane, '[data-colony-label="job:Accessibility and edge cases"]').querySelectorAll('[data-colony-title]')].map(textOf)
  assert.equal(fullLines0.length, 1)
  assert.match(fullLines0[0], /^Accessibility.*…$/)
  assert.ok(fullLines0[0].length > midLines0[0].length, `${midLines0[0]} -> ${fullLines0[0]}`)

  await cleanup()
  const { pane: panePt } = await openGraph({ members, plan: midPlan }, { language: 'pt-BR', width: 360 })
  const label1Pt = requireEl(panePt, '[data-colony-label="job:Worker"]')
  assert.equal(textOf(requireEl(label1Pt, '[data-colony-title]')), 'Worker')
})

// -- Progress borders & layout stability across status-only polls -----------------------------

test('border progress equals done/total of each job cell\'s tasks and the hub, and a status-only poll moves no cell', async () => {
  const initialMembers = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'done', run_state: 'stopped' }),
    member('impl-2', { status: 'working' }),
    member('impl-3', { status: 'done', run_state: 'stopped' }),
    member('rev-1', { status: 'queued', run_state: 'planned' }),
  ]
  const plan = {
    goal: 'Ship v1',
    threads: [
      {
        title: 'API',
        tasks: [
          { title: 'Routes', owner: 'impl-1' },
          { title: 'Validation', owner: 'impl-2' },
        ],
      },
      {
        title: 'Tests',
        tasks: [
          { title: 'Unit', owner: 'impl-3' },
          { title: 'Integration', owner: 'impl-3' },
        ],
      },
      { title: 'Docs', tasks: [{ title: 'Guide', owner: 'rev-1' }] },
    ],
  }
  const { env, pane } = await openGraph({ members: initialMembers, plan }, { width: 380 })

  const checkProgress = (id, expected) => {
    const p = progressStrokeOf(pane, id)
    approx(p.ratioAttr, expected, 1e-5, `${id} data-progress-ratio`)
    if (expected === 0) {
      assert.equal(p.dash, 0, `${id} dash length is 0 when ratio is 0`)
      assert.equal(p.opacity, '0', `${id} stroke-opacity is 0 when ratio is 0`)
    } else {
      assert.ok(p.dash > 0, `${id} dash length > 0`)
      approx(p.strokeRatio, expected, 1e-3, `${id} stroke-dasharray dash/perim`)
      assert.equal(p.opacity, '1', `${id} stroke-opacity is 1 when ratio > 0`)
    }
  }
  checkProgress('job:API', 0.5)
  checkProgress('job:Tests', 1)
  checkProgress('job:Docs', 0)
  checkProgress('hub', 3 / 5)
  const hubText = textOf(requireEl(pane, '[data-colony-label="hub"]'))
  assert.equal(hubText, 'Coordinator3/5', 'the hub reads its name and d/t')

  const cellIds = ['hub', 'job:API', 'job:Tests', 'job:Docs']
  const before = Object.fromEntries(cellIds.map((id) => [id, cellGeometrySig(requireEl(pane, `[data-colony-cell="${id}"]`))]))

  env.backend.setMembers('sw1', byThread({ plan, members: [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'done', run_state: 'stopped' }),
    member('impl-2', { status: 'done', run_state: 'stopped' }),
    member('impl-3', { status: 'done', run_state: 'stopped' }),
    member('rev-1', { status: 'working' }),
  ] }).members)
  await env.tick()

  checkProgress('job:API', 1)
  checkProgress('hub', 4 / 5)
  const after = Object.fromEntries(cellIds.map((id) => [id, cellGeometrySig(requireEl(pane, `[data-colony-cell="${id}"]`))]))
  assert.deepEqual(after, before, 'status-only poll must not move any cell')

  // Zoomed in the hub shows the same two lines.
  await click(button(pane, 'Zoom in'))
  const fullHubText = textOf(requireEl(pane, '[data-colony-label="hub"]'))
  assert.match(fullHubText, /Coordinator/)
  assert.match(fullHubText, /4\/5/)

  await cleanup()
  const { pane: panePt } = await openGraph({ members: initialMembers, plan }, { language: 'pt-BR', width: 380 })
  assert.equal(textOf(requireEl(panePt, '[data-colony-label="hub"]')), 'Coordenador3/5')
  await click(button(panePt, 'Aumentar zoom'))
  const hubPt = textOf(requireEl(panePt, '[data-colony-label="hub"]'))
  assert.match(hubPt, /Coordenador/)
  assert.match(hubPt, /3\/5/)
})

// -- Lead placement, Members by job, and more than 18 jobs ------------------------------------

test('Lead sits only in hub while its tasks count; a Member sits in its job cell only; past 18 jobs the rest share the last slot', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'done' }),
    member('impl-1', { status: 'working' }),
    member('impl-2', { status: 'done', run_state: 'stopped' }),
    member('scout-1', { status: 'working' }),
  ]
  const plan = {
    goal: 'Coordinate work',
    threads: [
      {
        title: 'First',
        tasks: [
          { title: 'Approve', owner: 'coordinator' },
          { title: 'Build A', owner: 'impl-1' },
        ],
      },
      {
        title: 'Second',
        tasks: [
          { title: 'Build B', owner: 'impl-1' },
          { title: 'Verify', owner: 'impl-2' },
        ],
      },
    ],
  }
  const { pane } = await openGraph({ members, plan }, { width: 590 })

  assert.equal(absent(pane, '[data-colony-ant-cell="hub"] [data-ant="queen"]'), false, 'queen sits in hub')

  assert.equal(absent(pane, '[data-colony-ant-cell="job:First"] [data-ant="queen"]'), true, 'Lead does not appear as an ant inside a job cell')
  // A job cell counts its own Members' tasks: the Lead's done Approve task counts only in the hub.
  assert.equal(Number(requireEl(pane, '[data-colony-progress="job:First"]').getAttribute('data-progress-ratio')), 0)
  assert.equal(Number(requireEl(pane, '[data-colony-progress="job:Second"]').getAttribute('data-progress-ratio')), 1)

  // Hub totals match planModel() totals (including Lead's task and scout-1).
  const expectedTotals = planModel(plan, members, members).totals
  approx(
    Number(requireEl(pane, '[data-colony-progress="hub"]').getAttribute('data-progress-ratio')),
    expectedTotals.done / expectedTotals.total,
  )

  // impl-1 owns tasks in two threads but draws once, in its job cell.
  assert.equal(planModel(plan, members, members).threadOf('impl-1')?.id, 'thread-0')
  assert.equal(absent(pane, '[data-colony-ant-cell="job:First"] [data-colony-handle="impl-1"]'), false)
  assert.equal(absent(pane, '[data-colony-ant-cell="job:Second"] [data-colony-handle="impl-1"]'), true)

  // scout-1 owns no task: it sits in its own job, Worker.
  assert.equal(absent(pane, '[data-colony-ant-cell="job:Worker"] [data-colony-handle="scout-1"]'), false)

  // More than 18 jobs: jobs 0..17 render in their own cells, 18..19 share the last slot.
  await cleanup()
  const twentyMembers = [
    member('coordinator', { role: 'coordinator' }),
    ...Array.from({ length: 20 }, (_, i) => member(`w-${i}`)),
  ]
  const twentyThreads = Array.from({ length: 20 }, (_, i) => ({
    title: `T${i}`,
    tasks: [{ title: `Task ${i}`, owner: `w-${i}` }],
  }))
  const { pane: pane20 } = await openGraph({ members: twentyMembers, plan: { goal: 'Many', threads: twentyThreads } }, { width: 590 })
  for (let i = 0; i < 18; i += 1) assert.equal(absent(pane20, `[data-colony-cell="job:T${i}"]`), false)
  assert.equal(absent(pane20, '[data-colony-cell="job:T18"]'), true)
  assert.equal(absent(pane20, '[data-colony-cell="job:T19"]'), true)
  assert.equal(absent(pane20, '[data-colony-cell="other"]'), false)
  assert.equal(textOf(requireEl(pane20, '[data-colony-cell-btn="other"]')), '2 more jobs (0/2) · Working')
  // Open the shared card to confirm overflow Members w-18 and w-19 live there.
  await click(requireEl(pane20, '[data-colony-cell-btn="other"]'))
  const otherCardText = textOf(requireEl(pane20, '[data-colony-card="other"]'))
  assert.match(otherCardText, /@w-18/)
  assert.match(otherCardText, /@w-19/)
})

// -- Threadless Plan: job cells --------------------------------------------------------------

test('a Plan without threads renders job cells, not state cells, with correct poses', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('w-work', { status: 'working', run_state: 'running', option_hint: 'code' }),
    member('w-attn', { status: 'needs_attention', run_state: 'stopped', option_hint: 'review' }),
    member('w-rev', { status: 'review', run_state: 'stopped', option_hint: 'review' }),
    member('w-queue', { status: 'queued', run_state: 'planned', option_hint: 'qa' }),
    member('w-idle', { status: 'idle', run_state: 'stopped', option_hint: 'qa' }),
    member('w-done', { status: 'done', run_state: 'stopped', option_hint: 'design' }),
    member('w-old', { status: 'idle', run_state: 'killed', killed_at: 1_800_000_050, option_hint: 'qa' }),
  ]
  const { pane } = await openGraph({ members, plan: { goal: 'Ad-hoc swarm' } }, { width: 590 })
  await showRetired(pane)

  assert.equal(absent(pane, '[data-colony-cell="thread-0"]'), true)
  for (const id of ['working', 'waiting', 'resting', 'done']) {
    assert.equal(absent(pane, `[data-colony-cell="${id}"]`), true, `no state cell ${id}`)
  }
  for (const id of ['hub', 'job:Coder', 'job:Reviewer', 'job:QA', 'job:Designer']) {
    assert.equal(absent(pane, `[data-colony-cell="${id}"]`), false, `expected cell ${id}`)
  }

  const checkCellMembers = async (cellId, expected) => {
    await click(requireEl(pane, `[data-colony-cell-btn="${cellId}"]`))
    const cardText = textOf(requireEl(pane, `[data-colony-card="${cellId}"]`))
    for (const handle of expected) assert.match(cardText, new RegExp(`@${handle}\\b`), `${cellId} card has @${handle}`)
  }
  await checkCellMembers('job:Coder', ['w-work'])
  await checkCellMembers('job:Reviewer', ['w-attn', 'w-rev'])
  await checkCellMembers('job:QA', ['w-queue', 'w-idle', 'w-old'])
  await checkCellMembers('job:Designer', ['w-done'])

  const workAnt = requireEl(pane, '[data-colony-ant-cell="job:Coder"] [data-ant]')
  assert.equal(workAnt.getAttribute('data-ant-pose'), 'working')
  const restPoses = [...pane.querySelectorAll('[data-colony-ant-cell="job:QA"] [data-ant]')].map((el) =>
    el.getAttribute('data-ant-pose'),
  )
  assert.deepEqual(restPoses.sort(), ['resting', 'resting', 'retired'])
  const doneAnt = requireEl(pane, '[data-colony-ant-cell="job:Designer"] [data-ant]')
  assert.equal(doneAnt.getAttribute('data-ant-pose'), 'still')
  assert.equal(doneAnt.querySelector('[data-cells="z"]') === null, true, 'done ant has no sleep marks')
  const doneMark = doneAnt.querySelector('svg[data-ant-done-mark]')
  assert.equal(doneMark !== null, true, 'done ant renders completion mark')
  assert.equal(doneMark?.querySelector('circle[fill="var(--ui-green)"]') !== null, true, 'done mark uses var(--ui-green)')
  assert.equal(doneMark?.querySelector('path') !== null, true, 'done mark draws tick path')
  assert.equal(absent(pane, '[data-colony-ant-cell="job:Coder"] [data-ant-done-mark]'), true)
  assert.equal(absent(pane, '[data-colony-ant-cell="job:QA"] [data-ant-done-mark]'), true)
})

// -- Handle threshold & Zoom in (x1.6) / Fit ----------------------------------------

test('handles hide in small cells and appear again after clicking Zoom in (x1.6)', async () => {
  const workers = Array.from({ length: 8 }, (_, i) => member(`w-${i + 1}`))
  const plan = {
    goal: 'Many threads',
    threads: workers.map((m, i) => ({ title: `Thread ${i + 1}`, tasks: [{ title: `Task ${i + 1}`, owner: m.name }] })),
  }
  // 8 threads spanX = 8 -> at 360 px Rfit = 42.5. Step 1: 68 (hidden); step 2: 108.8 (names show).
  const { pane } = await openGraph(
    { members: [member('coordinator', { role: 'coordinator' }), ...workers], plan },
    { width: 360 },
  )
  assert.equal(isHandleVisible(pane, 'w-1'), false, 'handles hidden at 360 px')

  await click(button(pane, 'Zoom in'))
  approx(Number(requireEl(pane, '[data-colony-map]').getAttribute('data-colony-radius')), 68, 0.3, '1 step x1.6 gives R = 68')
  assert.equal(isHandleVisible(pane, 'w-1'), false, 'handles stay hidden at R = 68 after 1 step')

  await click(button(pane, 'Zoom in'))
  approx(Number(requireEl(pane, '[data-colony-map]').getAttribute('data-colony-radius')), 108.8, 0.3, '2 steps x1.6 gives R = 108.8')
  assert.equal(isHandleVisible(pane, 'w-1'), true, 'handles reappear at R = 108.8 after 2 steps')

  await click(button(pane, 'Fit'))
  assert.equal(isHandleVisible(pane, 'w-1'), false, 'Fit returns to rest and hides handles again')

  // At wide width with 2 threads, R = 108, so handles are visible at rest.
  await cleanup()
  const { pane: wide } = await openGraph(
    {
      members: [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('impl-2')],
      plan: {
        goal: 'Two threads',
        threads: [
          { title: 'One', tasks: [{ title: 'A', owner: 'impl-1' }] },
          { title: 'Two', tasks: [{ title: 'B', owner: 'impl-2' }] },
        ],
      },
    },
    { width: 590 },
  )
  assert.equal(isHandleVisible(wide, 'impl-1'), true, 'handles shown at rest above R = 92')
})

// -- Waiting links ----------------------------------------------------------------------------

test('waiting links draw one link per name in waiting_on (including coordinator) and none when empty', async () => {
  const basePlan = {
    goal: 'Review',
    threads: [
      { title: 'Build', tasks: [{ title: 'Code', owner: 'impl-1' }] },
      { title: 'Verify', tasks: [{ title: 'Review', owner: 'rev-1' }] },
    ],
  }
  const { env, pane } = await openGraph({
    members: [
      member('coordinator', { role: 'coordinator' }),
      member('impl-1', { status: 'working', waiting_on: [] }),
      member('rev-1', { status: 'review', waiting_on: ['impl-1', 'coordinator'] }),
    ],
    plan: basePlan,
  })

  const links = () =>
    [...pane.querySelectorAll('[data-waiting-link]')].map((el) => el.getAttribute('data-waiting-link')).sort()
  assert.deepEqual(links(), ['rev-1->coordinator', 'rev-1->impl-1'])

  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { status: 'working', waiting_on: [] }),
    member('rev-1', { status: 'working', waiting_on: [] }),
  ])
  await env.tick()
  assert.deepEqual(links(), [], 'no waiting links when waiting_on is empty')
})

test('Classic waiting arrows and marker use Shared ATTENTION (--ui-status-warning fallback), distinct from beam --ui-accent', async () => {
  const rootStyle = document.documentElement.style
  const prevPortal = rootStyle.getPropertyValue('--portal-status-attention')
  const prevWarn = rootStyle.getPropertyValue('--ui-status-warning')
  const prevAccent = rootStyle.getPropertyValue('--ui-accent')
  rootStyle.removeProperty('--portal-status-attention')
  rootStyle.setProperty('--ui-status-warning', '#d97706')
  rootStyle.setProperty('--ui-accent', '#2563eb')
  cleanups.push(() => {
    if (prevPortal) rootStyle.setProperty('--portal-status-attention', prevPortal)
    else rootStyle.removeProperty('--portal-status-attention')
    if (prevWarn) rootStyle.setProperty('--ui-status-warning', prevWarn)
    else rootStyle.removeProperty('--ui-status-warning')
    if (prevAccent) rootStyle.setProperty('--ui-accent', prevAccent)
    else rootStyle.removeProperty('--ui-accent')
  })

  const { env, pane } = await openGraph({
    members: [
      member('coordinator', { role: 'coordinator' }),
      member('impl-1', { status: 'working', waiting_on: [] }),
      member('rev-1', { status: 'review', waiting_on: ['impl-1'] }),
    ],
    plan: {
      goal: 'Classic contrast',
      threads: [
        { title: 'Build', tasks: [{ title: 'Code', owner: 'impl-1' }] },
        { title: 'Verify', tasks: [{ title: 'Review', owner: 'rev-1' }] },
      ],
    },
  })
  env.backend.addPost('sw1', { author: 'impl-1', text: '@rev-1 ready for check' })
  await env.tick()

  const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
  const waitLink = requireEl(pane, '[data-waiting-link="rev-1->impl-1"]')
  const waitStroke = requireEl(pane, '[data-waiting-dashes]').getAttribute('stroke') ?? '' // the dashes of all lines are one path
  const markerEnd = waitLink.getAttribute('marker-end') ?? ''
  const markerMatch = /^url\(#(.+)\)$/.exec(markerEnd)
  assert.ok(markerMatch, `expected marker-end url(#id), got "${markerEnd}"`)
  const markerEl = pane.ownerDocument.getElementById(markerMatch[1])
  assert.equal(markerEl !== null, true, `missing marker #${markerMatch[1]}`)
  const markerFill = requireEl(markerEl, 'polygon').getAttribute('fill') ?? ''

  const beamEl = requireEl(pane, '[data-beam="impl-1->rev-1"]')
  const beamPath = beamEl.tagName.toLowerCase() === 'path' ? beamEl : requireEl(beamEl, 'path')
  const beamStroke = beamPath.getAttribute('stroke') ?? ''

  assert.equal(waitStroke, ATTENTION, 'waiting link stroke must use Shared ATTENTION fallback')
  assert.equal(markerFill, ATTENTION, 'waiting marker polygon fill must use Shared ATTENTION fallback')
  assert.equal(waitStroke.includes('--ui-accent'), false)
  assert.equal(markerFill.includes('--ui-accent'), false)

  const computedRoot = window.getComputedStyle(document.documentElement)
  assert.equal(computedRoot.getPropertyValue('--portal-status-attention').trim(), '')
  const resolvedWait = resolveCssVar(waitStroke, computedRoot)
  const resolvedMarker = resolveCssVar(markerFill, computedRoot)
  const resolvedBeam = resolveCssVar(beamStroke, computedRoot)
  assert.equal(resolvedWait, '#d97706')
  assert.equal(resolvedMarker, '#d97706')
  assert.equal(resolvedBeam, '#2563eb')
  assert.notEqual(resolvedWait, resolvedBeam, 'Classic waiting stroke must differ from beam stroke')
})

// -- Beams & reduced motion -------------------------------------------------------------------

test('a live post draws its beam once and its dot travels once, and an @all post draws none', async () => {
  const anims = captureDotAnimations()
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { status: 'working' }),
    member('impl-2', { status: 'working' }),
    member('rev-1', { status: 'review' }),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_001 }),
  ]
  const plan = {
    goal: 'Ship',
    threads: [
      { title: 'A', tasks: [{ title: 'T1', owner: 'impl-1' }] },
      { title: 'B', tasks: [{ title: 'T2', owner: 'impl-2' }] },
      { title: 'C', tasks: [{ title: 'T3', owner: 'rev-1' }, { title: 'T4', owner: 'old-1' }] },
    ],
  }
  const { env, pane } = await openGraph({
    members,
    plan,
    posts: [
      { author: 'coordinator', text: '@impl-1 kick off' },
      { author: 'impl-1', text: '@impl-2 @rev-1 ready for check' },
    ],
  })

  const beams = () =>
    [...pane.querySelectorAll('[data-beam]')]
      .map((el) => `${el.getAttribute('data-beam')}#${el.getAttribute('data-beam-seq')}`)
      .sort()

  assert.deepEqual(beams(), [])
  assert.equal(anims.dotCalls().length, 0, 'pre-existing newest post does not animate dot on mount')

  // Live post arrives -> its beam is drawn and its dot animates ONCE.
  env.backend.addPost('sw1', { author: 'rev-1', text: '@impl-1 looks good' })
  await env.tick()
  assert.deepEqual(beams(), ['rev-1->impl-1#3'])
  assert.equal(anims.dotCalls().length, 1)
  assert.equal(anims.dotCalls()[0].dot, 'rev-1->impl-1')
  assert.equal(anims.dotCalls()[0].iterations, 1)

  // Another poll with no new post keeps the beam drawn and does not re-animate.
  anims.clear()
  await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn())
  await settle()
  assert.deepEqual(beams(), ['rev-1->impl-1#3'])
  assert.equal(anims.dotCalls().length, 0)

  // A live @all post is a handoff to nobody.
  env.backend.addPost('sw1', { author: 'impl-1', text: '@all wrap up' })
  await env.tick()
  assert.deepEqual(beams(), [])
  assert.equal(anims.dotCalls().length, 0)

  // Replay still draws it, to every other non-retired Member (excludes author impl-1 and killed old-1).
  await click(requireEl(pane, '[data-replay-control="start"]'))
  for (let k = 1; k <= 4; k += 1) await click(requireEl(pane, '[data-replay-control="forward"]'))
  assert.deepEqual(beams(), ['impl-1->coordinator#4', 'impl-1->impl-2#4', 'impl-1->rev-1#4'])
  assert.deepEqual(
    anims.dotCalls().slice(-3).map((c) => c.dot).sort(),
    ['impl-1->coordinator', 'impl-1->impl-2', 'impl-1->rev-1'],
  )
  assert.ok(anims.dotCalls().every((c) => c.iterations === 1))
})

test('beams to Members behind +N are one line to +N with their number', async () => {
  const workers = Array.from({ length: 8 }, (_, i) => member(`w-${i + 1}`))
  const { env, pane } = await openGraph({
    members: [member('coordinator', { role: 'coordinator' }), ...workers],
    plan: {
      goal: 'Overflow beam',
      threads: [{ title: 'Crowded', tasks: workers.map((m) => ({ title: m.name, owner: m.name })) }],
    },
  })
  env.backend.addPost('sw1', { author: 'coordinator', text: '@w-7 @w-8 ping' })
  await env.tick()

  const ov = requireEl(requireEl(pane, '[data-colony-label="job:Crowded"]'), '[data-colony-overflow]')
  assert.equal(textOf(ov), '+3')

  const beams = [...pane.querySelectorAll('[data-beam]')]
  assert.equal(beams.length, 1, 'the beams to the hidden w-7 and w-8 are one line')
  assert.equal(beams[0].getAttribute('data-link-count'), '2')
  assert.equal(textOf(requireEl(pane, '[data-colony-line-count]')), '2')
  assertJoins(beams[0], requireEl(pane, '[data-colony-ant="coordinator"]'), requireEl(pane, '[data-colony-overflow-tip="job:Crowded"]'), 'joined beam')
})

test('under reduced motion beams and waiting links still draw, but no beam dot travels and no ant walks', async () => {
  stubReducedMotion(true)
  const anims = captureDotAnimations()
  const { env, pane } = await openGraph({
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working' }),
      member('rev-1', { status: 'review', waiting_on: ['impl-1'] }),
    ],
    plan: {
      goal: 'Quiet motion',
      threads: [
        { title: 'A', tasks: [{ title: 'Build', owner: 'impl-1' }] },
        { title: 'B', tasks: [{ title: 'Check', owner: 'rev-1' }] },
      ],
    },
  })

  env.backend.addPost('sw1', { author: 'coordinator', text: '@impl-1 live ping' })
  await env.tick()

  assert.equal(absent(pane, '[data-beam="coordinator->impl-1"]'), false, 'beam still drawn under reduced motion')
  assert.equal(absent(pane, '[data-waiting-link="rev-1->impl-1"]'), false, 'waiting link still drawn')
  assert.equal(anims.dotCalls().length, 0, 'beam dot never animates under reduced motion')
  assert.equal(env.liveIntervals().filter((t) => t.ms === 250).length, 0, 'no walking ant ticker under reduced motion')
  assert.equal(requireEl(pane, '[data-colony-ant-cell="job:A"] [data-ant]').getAttribute('data-ant-frame'), 'walk1')
})

test('multi-post tick draws and animates the newest post that names somebody, even with a trailing recipientless post', async () => {
  const anims = captureDotAnimations()
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { status: 'working' }),
    member('rev-1', { status: 'review' }),
  ]
  const plan = {
    goal: 'Multi-post beams',
    threads: [
      { title: 'Build', tasks: [{ title: 'Patch', owner: 'impl-1' }] },
      { title: 'Review', tasks: [{ title: 'Check', owner: 'rev-1' }] },
    ],
  }
  const { env, pane } = await openGraph({
    members,
    plan,
    posts: [{ author: 'coordinator', text: '@impl-1 kick off' }],
  })

  assert.deepEqual(beamKeys(pane), [])
  assert.equal(anims.dotCalls().length, 0, 'the initial post is no news')

  // Tick 1: recipient post followed by a recipientless post before one poll tick.
  env.backend.addPost('sw1', { author: 'impl-1', text: '@rev-1 ready' })
  env.backend.addPost('sw1', { author: 'coordinator', text: 'noted' })
  await env.tick()

  assert.equal(absent(pane, '[data-beam="impl-1->rev-1"]'), false, 'beam from earlier new post must still draw')
  assert.deepEqual(beamKeys(pane), ['impl-1->rev-1#2'])
  assert.equal(anims.dotCalls().length, 1)
  assert.equal(anims.dotCalls()[0].dot, 'impl-1->rev-1')
  assert.equal(anims.dotCalls()[0].iterations, 1)

  // Tick 2: two new posts both with recipients arrive in the same tick.
  anims.clear()
  env.backend.addPost('sw1', { author: 'impl-1', text: '@rev-1 patch' })
  env.backend.addPost('sw1', { author: 'rev-1', text: '@coordinator lgtm' })
  await env.tick()

  assert.equal(absent(pane, '[data-beam="impl-1->rev-1"]'), true)
  assert.equal(absent(pane, '[data-beam="rev-1->coordinator"]'), false)
  assert.deepEqual(beamKeys(pane), ['rev-1->coordinator#5'])
  assert.equal(anims.dotCalls().length, 1)
  assert.deepEqual(anims.dotCalls().map((c) => c.dot), ['rev-1->coordinator'])
  assert.equal(anims.dotCalls().every((c) => c.iterations === 1), true)
})

test('under reduced motion a multi-post tick with a trailing recipientless post draws earlier beams with zero dot animations', async () => {
  stubReducedMotion(true)
  const anims = captureDotAnimations()
  const { env, pane } = await openGraph({
    members: [
      member('coordinator', { role: 'coordinator' }),
      member('impl-1', { status: 'working' }),
      member('rev-1', { status: 'review' }),
    ],
    plan: {
      goal: 'Reduced multi-post',
      threads: [
        { title: 'Build', tasks: [{ title: 'Patch', owner: 'impl-1' }] },
        { title: 'Review', tasks: [{ title: 'Check', owner: 'rev-1' }] },
      ],
    },
    posts: [{ author: 'coordinator', text: '@impl-1 kick off' }],
  })

  env.backend.addPost('sw1', { author: 'impl-1', text: '@rev-1 ready' })
  env.backend.addPost('sw1', { author: 'coordinator', text: 'noted' })
  await env.tick()

  assert.equal(absent(pane, '[data-beam="impl-1->rev-1"]'), false, 'earlier beam still draws under reduced motion')
  assert.equal(anims.dotCalls().length, 0, 'zero beam dots animate under reduced motion')
})

test('switching Swarms resets beam tracking so Swarm 2 draws nothing until a new post arrives', async () => {
  const anims = captureDotAnimations()
  const env = await setup({
    swarms: [
      {
        id: 'sw1',
        title: 'Alpha',
        members: [member('coordinator', { role: 'coordinator' }), member('a1'), member('a2')],
        plan: {
          goal: 'Alpha goal',
          threads: [
            { title: 'A1', tasks: [{ title: 'T1', owner: 'a1' }] },
            { title: 'A2', tasks: [{ title: 'T2', owner: 'a2' }] },
          ],
        },
        posts: [{ author: 'coordinator', text: '@a1 init' }],
      },
      {
        id: 'sw2',
        title: 'Beta',
        members: [member('coordinator', { role: 'coordinator' }), member('b1'), member('b2')],
        plan: {
          goal: 'Beta goal',
          threads: [
            { title: 'B1', tasks: [{ title: 'T1', owner: 'b1' }] },
            { title: 'B2', tasks: [{ title: 'T2', owner: 'b2' }] },
          ],
        },
        posts: [
          { author: 'coordinator', text: '@b1 old' },
          { author: 'b1', text: '@b2 latest' },
        ],
      },
    ],
  })
  const pane = await openPane(env)

  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Graph'))
  assert.deepEqual(beamKeys(pane), [])
  assert.equal(anims.dotCalls().length, 0)

  env.backend.addPost('sw1', { author: 'a1', text: '@a2 live on alpha' })
  await env.tick()
  assert.deepEqual(beamKeys(pane), ['a1->a2#2'])
  assert.equal(anims.dotCalls().length, 1)

  anims.clear()
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Beta/))
  await env.tick()
  await click(button(pane, 'Graph'))

  assert.equal(absent(pane, '[data-beam="coordinator->b1"]'), true, 'Swarm 2 older post #1 must not draw on open')
  assert.equal(absent(pane, '[data-beam="b1->b2"]'), true, 'nor does its newest post #2')
  assert.deepEqual(beamKeys(pane), [])
  assert.equal(anims.dotCalls().length, 0, 'zero animations on open')

  env.backend.addPost('sw2', { author: 'b2', text: '@coordinator wrapped' })
  await env.tick()
  assert.deepEqual(beamKeys(pane), ['b2->coordinator#3'])
  assert.equal(anims.dotCalls().length, 1)
  assert.equal(anims.dotCalls()[0].dot, 'b2->coordinator')
  assert.equal(anims.dotCalls()[0].iterations, 1)
})

// -- Zoom buttons, drag pan, no wheel capture, legend -----------------------------------------

test('Zoom in, Zoom out, Fit buttons work on every map (shown on 1-thread at 380px), drag pans scroll box when zoomed, wheel is never captured, and legend renders in en and pt-BR', async () => {
  const oneThread = {
    members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
    plan: { goal: 'One thread', threads: [{ title: 'Core', tasks: [{ title: 'Build', owner: 'impl-1' }] }] },
  }
  const { pane: onePane } = await openGraph(oneThread, { width: 380 })
  assert.equal(absent(onePane, '[data-colony-zoom]'), false, 'zoom buttons shown on 1-thread map at 380px')
  assert.equal(button(onePane, 'Zoom in').disabled, false, 'Zoom in enabled on 1-thread map at 380px')
  await cleanup()

  const fourMembers = [
    member('coordinator', { role: 'coordinator' }),
    ...Array.from({ length: 4 }, (_, i) => member(`w-${i + 1}`)),
  ]
  const fourPlan = {
    goal: 'Zoom test',
    threads: Array.from({ length: 4 }, (_, i) => ({ title: `Core ${i + 1}`, tasks: [{ title: 'Build', owner: `w-${i + 1}` }] })),
  }
  const { pane } = await openGraph({ members: fourMembers, plan: fourPlan }, { width: 380 })

  const zoomIn = button(pane, 'Zoom in')
  const zoomOut = button(pane, 'Zoom out')
  const fit = button(pane, 'Fit')
  for (const btn of [zoomIn, zoomOut, fit]) assert.equal(btn.getAttribute('type'), 'button')
  assert.deepEqual([zoomOut.disabled, fit.disabled, zoomIn.disabled], [true, true, false])

  const graphText = textOf(requireEl(pane, '[data-graph-tab]'))
  assert.match(graphText, /tasks done/i)
  assert.match(graphText, /just-sent/i)
  assert.match(graphText, /waiting/i)

  const initial = mapCameraSig(pane)
  const scroll = requireEl(pane, '[data-colony-scroll]')
  assert.equal(scroll.getAttribute('data-zoomed'), 'false')
  await click(zoomIn)
  const zoomedIn = mapCameraSig(pane)
  assert.notEqual(zoomedIn, initial, 'Zoom in enlarges the map')
  assert.equal(scroll.getAttribute('data-zoomed'), 'true')

  // Dragging >= 5 px when zoomed pans the scroll box.
  scroll.scrollLeft = 80
  scroll.scrollTop = 80
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 120, clientY: 120, pointerId: 1, button: 0, buttons: 1 }))
  })
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 90, clientY: 85, pointerId: 1, button: 0, buttons: 1 }))
  })
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, clientX: 90, clientY: 85, pointerId: 1, button: 0 }))
  })
  await settle()
  assert.deepEqual([scroll.scrollLeft > 80, scroll.scrollTop > 80], [true, true], 'dragging zoomed scroll box pans')

  await click(zoomOut)
  assert.equal(scroll.getAttribute('data-zoomed'), 'false', 'Zoom out stops at Fit')
  assert.deepEqual([zoomOut.disabled, fit.disabled], [true, true])

  await click(zoomIn)
  await click(fit)
  assert.equal(mapCameraSig(pane), initial, 'Fit resets map to rest')

  const wheel = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 })
  await act(async () => {
    scroll.dispatchEvent(wheel)
  })
  assert.equal(wheel.defaultPrevented, false, 'mouse wheel is not captured')
  assert.equal(mapCameraSig(pane), initial, 'mouse wheel does not alter zoom')

  const source = readFileSync(PLUGIN_PATH, 'utf8')
  const graphStart = source.indexOf('// == Graph tab ==')
  assert.equal(graphStart >= 0, true, 'plugin.js defines the Graph tab section')
  assert.equal(/\bonWheel\b/.test(source.slice(graphStart)), false, 'Graph tab never registers onWheel')

  await cleanup()
  const { pane: panePt } = await openGraph({ members: fourMembers, plan: fourPlan }, { language: 'pt-BR', width: 380 })
  assert.equal(hasButton(panePt, 'Aumentar zoom'), true)
  assert.equal(hasButton(panePt, 'Diminuir zoom'), true)
  assert.equal(hasButton(panePt, 'Ajustar'), true)
  const ptText = textOf(requireEl(panePt, '[data-graph-tab]'))
  assert.doesNotMatch(ptText, /\bTasks done\b|\bJust-sent message\b/)
  assert.match(ptText, /concluíd/i)
  assert.match(ptText, /aguardando/i)
})

test('pointer click on a readable hex cell opens/closes its card, while >=5px drag pans only when zoomed and suppresses click', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 4 }, (_, i) => member(`w-${i + 1}`))]
  const plan = { goal: 'Click vs drag', threads: Array.from({ length: 4 }, (_, i) => ({ title: `Core ${i + 1}`, tasks: [{ title: 'Build', owner: `w-${i + 1}` }] })) }
  const { pane } = await openGraph({ members, plan }, { width: 380 })

  const scroll = requireEl(pane, '[data-colony-scroll]')
  const cell = requireEl(pane, '[data-colony-cell="job:Core 1"]')

  // 1. At Fit (not zoomed), a pointer drag does NOT pan and click selects/deselects card.
  await act(async () => {
    cell.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId: 7, button: 0, buttons: 1 }))
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 140, clientY: 140, pointerId: 7, button: 0, buttons: 1 }))
    cell.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, clientX: 140, clientY: 140, pointerId: 7, button: 0 }))
  })
  assert.deepEqual([scroll.scrollLeft, scroll.scrollTop, scroll.style.cursor !== 'grabbing'], [0, 0, true], 'unzoomed drag does not pan')

  await click(cell)
  assert.equal(absent(pane, '[data-colony-card="job:Core 1"]'), false, 'click opens card')
  await click(cell)
  assert.equal(absent(pane, '[data-colony-card]'), true, 'second click closes card')

  // 2. When zoomed, <=4px move does not pan; >=5px drag pans scroll box and suppresses trailing click.
  await click(button(pane, 'Zoom in'))
  scroll.scrollLeft = 60
  scroll.scrollTop = 60
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId: 8, button: 0, buttons: 1 }))
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 103, clientY: 102, pointerId: 8, button: 0, buttons: 1 }))
    scroll.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, clientX: 103, clientY: 102, pointerId: 8, button: 0 }))
  })
  assert.deepEqual([scroll.scrollLeft, scroll.scrollTop], [60, 60], '<5px movement does not pan')

  await act(async () => {
    cell.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId: 9, button: 0, buttons: 1 }))
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 70, clientY: 75, pointerId: 9, button: 0, buttons: 1 }))
    scroll.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, clientX: 70, clientY: 75, pointerId: 9, button: 0 }))
  })
  await click(cell)
  assert.deepEqual([scroll.scrollLeft > 60, scroll.scrollTop > 60], [true, true], '>=5px zoomed drag pans scroll box')
  assert.equal(absent(pane, '[data-colony-card]'), true, 'trailing click after drag does not open card')
})

test('pointermove with buttons === 0 after pointerdown ends drag without panning or grabbing cursor', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 4 }, (_, i) => member(`w-${i + 1}`))]
  const plan = { goal: 'Drag release probe', threads: Array.from({ length: 4 }, (_, i) => ({ title: `Core ${i + 1}`, tasks: [{ title: 'Build', owner: `w-${i + 1}` }] })) }
  const { pane } = await openGraph({ members, plan }, { width: 380 })
  await click(button(pane, 'Zoom in'))

  const scroll = requireEl(pane, '[data-colony-scroll]')
  scroll.scrollLeft = 50
  scroll.scrollTop = 50
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10, pointerId: 21, button: 0, buttons: 1 }))
  })
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 80, clientY: 70, pointerId: 21, buttons: 0 }))
  })
  await settle()

  assert.deepEqual([scroll.scrollLeft, scroll.scrollTop], [50, 50], 'scroll must not change when pointermove has buttons === 0')
  assert.notEqual(scroll.style.cursor, 'grabbing', 'cursor must not enter grabbing when buttons === 0')
})

test('active drag ends on pointermove with buttons === 0, resets cursor to grab, and ignores further moves', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 4 }, (_, i) => member(`w-${i + 1}`))]
  const plan = { goal: 'Active drag release', threads: Array.from({ length: 4 }, (_, i) => ({ title: `Core ${i + 1}`, tasks: [{ title: 'Build', owner: `w-${i + 1}` }] })) }
  const { pane } = await openGraph({ members, plan }, { width: 380 })
  await click(button(pane, 'Zoom in'))

  const scroll = requireEl(pane, '[data-colony-scroll]')
  scroll.scrollLeft = 50
  scroll.scrollTop = 50

  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId: 22, button: 0, buttons: 1 }))
  })
  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 70, clientY: 75, pointerId: 22, buttons: 1 }))
  })
  await settle()

  const panned = [scroll.scrollLeft, scroll.scrollTop]
  assert.deepEqual([panned[0] > 50, panned[1] > 50], [true, true], 'active drag (>=5px, buttons === 1) pans scroll box')
  assert.equal(scroll.style.cursor, 'grabbing', 'active drag sets grabbing cursor')

  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 30, clientY: 30, pointerId: 22, buttons: 0 }))
  })
  await settle()

  assert.equal(scroll.style.cursor, 'grab', 'buttons === 0 resets cursor to grab')
  assert.deepEqual([scroll.scrollLeft, scroll.scrollTop], panned, 'buttons === 0 move does not pan further')

  await act(async () => {
    scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 10, clientY: 10, pointerId: 22, buttons: 1 }))
  })
  await settle()

  assert.deepEqual([scroll.scrollLeft, scroll.scrollTop], panned, 'further pointermove after ended drag does not pan')
  assert.equal(scroll.style.cursor, 'grab')
})

test('pointerup and pointercancel delivered on the stage container end a pending map drag', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: 4 }, (_, i) => member(`w-${i + 1}`))]
  const plan = { goal: 'Stage release', threads: Array.from({ length: 4 }, (_, i) => ({ title: `Core ${i + 1}`, tasks: [{ title: 'Build', owner: `w-${i + 1}` }] })) }
  const { pane } = await openGraph({ members, plan }, { width: 380 })
  await click(button(pane, 'Zoom in'))

  const scroll = requireEl(pane, '[data-colony-scroll]')
  const stageEl = scroll.closest('[data-colony-stage]') ?? scroll.parentElement
  assert.equal(stageEl !== null, true)

  const results = []
  for (const [kind, pointerId] of [
    ['pointerup', 23],
    ['pointercancel', 24],
  ]) {
    scroll.scrollLeft = 40
    scroll.scrollTop = 40
    await act(async () => {
      scroll.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, pointerId, button: 0, buttons: 1 }))
    })
    await act(async () => {
      stageEl.dispatchEvent(new window.PointerEvent(kind, { bubbles: true, clientX: 100, clientY: 100, pointerId, button: 0, buttons: 0 }))
    })
    await act(async () => {
      scroll.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 30, clientY: 20, pointerId, buttons: 1 }))
    })
    await settle()
    const moved = scroll.scrollLeft !== 40 || scroll.scrollTop !== 40
    results.push(`${kind}: moved=${moved} cursor=${scroll.style.cursor}`)
  }

  assert.deepEqual(results, ['pointerup: moved=false cursor=grab', 'pointercancel: moved=false cursor=grab'])
})

// -- Label paint order above beams and waiting links ------------------------------------------

test('labels paint above waiting links and beams under data-colony-label with pointer-events none, preserving clicks, button a11y, and title tooltips', async () => {
  const fullTitle = 'Accessibility and very long thread title for tooltip check'
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'done', run_state: 'stopped' }),
    member('rev-1', { status: 'review', waiting_on: ['impl-1', 'coordinator'] }),
  ]
  const plan = {
    goal: 'Verify label paint order',
    threads: [
      { title: fullTitle, tasks: [{ title: 'Patch', owner: 'impl-1' }] },
      { title: 'Review pass', tasks: [{ title: 'Check', owner: 'rev-1' }] },
    ],
  }
  const { env, pane } = await openGraph({ members, plan }, { width: 590 })
  env.backend.addPost('sw1', { author: 'impl-1', text: '@rev-1 @coordinator ready for review' })
  await env.tick()

  const svg = requireEl(pane, '[data-colony-svg]')
  const overlays = [...svg.querySelectorAll('[data-waiting-link], [data-beam]')]
  const labels = [...svg.querySelectorAll('[data-colony-label]')]
  assert.ok(overlays.length >= 4, `expected waiting links and beams, found ${overlays.length}`)
  assert.deepEqual(
    labels.map((el) => el.getAttribute('data-colony-label')),
    ['hub', `job:${fullTitle}`, 'job:Review pass'],
  )

  // Condition 1: every [data-colony-label] (hub text, titles, counts) follows every waiting link and beam; names sit in the ant layer.
  const hubLabel = requireEl(svg, '[data-colony-label="hub"]')
  assert.match(textOf(hubLabel), /Coordinator/)
  assert.match(textOf(hubLabel), /1\/2/)
  const t0Label = requireEl(svg, `[data-colony-label="job:${fullTitle}"]`)
  const t0Titles = [...t0Label.querySelectorAll('[data-colony-title]')].map(textOf)
  assert.equal(t0Titles.length, 1, 'a title is one SVG text line')
  assert.equal(t0Titles[0].endsWith('…'), true)
  assert.match(textOf(t0Label), /1\/1/)
  assert.equal(absent(t0Label, '[data-colony-handle="impl-1"]'), true, 'names moved out of SVG label layer')
  assert.equal(absent(pane, '[data-colony-ant="impl-1"] [data-colony-handle="impl-1"]'), false, 'name lives on ant layer')
  const t1Label = requireEl(svg, '[data-colony-label="job:Review pass"]')
  assert.equal(textOf(requireEl(t1Label, '[data-colony-title]')), 'Review pass')
  assert.match(textOf(t1Label), /0\/1/)
  assert.equal(absent(pane, '[data-colony-ant="rev-1"] [data-colony-handle="rev-1"]'), false, 'name lives on ant layer')

  for (const overlay of overlays) {
    const overlayName = overlay.getAttribute('data-waiting-link') ?? overlay.getAttribute('data-beam') ?? 'overlay'
    for (const label of labels) {
      const labelId = label.getAttribute('data-colony-label')
      const follows = Boolean(overlay.compareDocumentPosition(label) & window.Node.DOCUMENT_POSITION_FOLLOWING)
      assert.equal(follows, true, `label ${labelId} must follow ${overlayName} in SVG DOM order`)
    }
  }

  // Condition 2: label layer/groups are pointer-events: none with 0 polygons; clicking the cell selects it and opens its card.
  const labelsLayer = svg.querySelector('[data-colony-labels]')
  if (labelsLayer) assert.equal(labelsLayer.querySelectorAll('polygon').length, 0, 'labels layer has no hit polygon')
  for (const label of labels) {
    const labelId = label.getAttribute('data-colony-label')
    const layer = label.closest('[data-colony-labels]')
    assert.equal(
      hasPointerEventsNone(label) || hasPointerEventsNone(layer),
      true,
      `label ${labelId} (or [data-colony-labels]) must have pointer-events: none`,
    )
    assert.equal(label.querySelectorAll('polygon').length, 0, `label ${labelId} must not add a second hit polygon`)
  }
  const cell0 = requireEl(pane, `[data-colony-cell="job:${fullTitle}"]`)
  await click(cell0)
  assert.equal(cell0.getAttribute('data-selected'), 'true')
  assert.equal(absent(pane, `[data-colony-card="job:${fullTitle}"]`), false)

  // Condition 3: accessible name and role of every cell's native button; a job says its state.
  for (const [id, expectedLabel, expectedPressed] of [
    ['hub', 'Coordinator (1/2)', 'false'],
    [`job:${fullTitle}`, `${fullTitle} (1/1) · Done`, 'true'],
    ['job:Review pass', 'Review pass (0/1) · Waiting', 'false'],
  ]) {
    const btn = requireEl(pane, `[data-colony-cell-btn="${id}"]`)
    assert.equal(btn.tagName, 'BUTTON')
    assert.equal(btn.getAttribute('type'), 'button')
    assert.equal(btn.getAttribute('aria-pressed'), expectedPressed)
    assert.equal(textOf(btn), expectedLabel)
  }

  // Condition 4: <title> tooltip inside the first job cell keeps the full untruncated title.
  assert.match(textOf(requireEl(cell0, 'title')), new RegExp(`^${fullTitle} · 1/1 done`))
})

// -- Keyboard cell selection & detail card ----------------------------------------------------

test('every cell has a keyboard-accessible native button opening its card, ignoring Escape and closing with ✕', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', last_post_preview: 'Kickoff posted' }),
    member('impl-1', { status: 'done', run_state: 'stopped', last_post_preview: 'Patched focus ring' }),
    member('rev-1', { status: 'review', run_state: 'stopped', waiting_on: ['impl-1'], last_post_preview: 'Old note' }),
    member('impl-2', { status: 'working', last_post_preview: 'Wiring map' }),
  ]
  const plan = {
    goal: 'Ship Graph',
    threads: [
      {
        title: 'Accessibility and edge cases',
        goal: 'Keyboard focus everywhere',
        tasks: [
          { title: 'Patch focus ring', owner: 'impl-1' },
          { title: 'Review keyboard focus', owner: 'rev-1' },
        ],
      },
      { title: 'Colony map', goal: 'Render hexes', tasks: [{ title: 'Wire layout', owner: 'impl-2' }] },
    ],
  }
  const { pane } = await openGraph({ members, plan })

  for (const id of ['hub', 'job:Accessibility and edge cases', 'job:Colony map']) {
    const btn = requireEl(pane, `[data-colony-cell-btn="${id}"]`)
    assert.equal(btn.tagName, 'BUTTON')
    assert.equal(btn.getAttribute('type'), 'button')
    assert.equal(btn.disabled, false)
    assert.equal(btn.getAttribute('aria-pressed'), 'false')
  }
  assert.equal(absent(pane, '[data-colony-card]'), true)

  const t0Btn = requireEl(pane, '[data-colony-cell-btn="job:Accessibility and edge cases"]')
  await click(t0Btn)
  assert.equal(t0Btn.getAttribute('aria-pressed'), 'true')

  const card = requireEl(pane, '[data-colony-card="job:Accessibility and edge cases"]')
  const cardText = textOf(card)
  assert.match(cardText, /Accessibility and edge cases/)
  assert.match(cardText, /1 of 2 done/)
  // A job cell has no thread goal: the Plan thread goal stays in the Overview.
  assert.doesNotMatch(cardText, /Keyboard focus everywhere/)
  assert.match(cardText, /@impl-1/)
  assert.match(cardText, /Patch focus ring/)
  assert.match(cardText, /Patched focus ring/)
  assert.match(cardText, /\bDone\b/)
  assert.match(cardText, /@rev-1/)
  assert.match(cardText, /Review keyboard focus/)
  assert.match(cardText, /Waiting @impl-1/)
  assert.match(cardText, /\bIn review\b/)
  assert.doesNotMatch(cardText, /@impl-2/)

  const cardAnts = [...card.querySelectorAll('[data-ant]')]
  assert.equal(cardAnts.length, 2)
  for (const ant of cardAnts) assert.equal(ant.style.background, '', 'card row ants are bare')

  // Escape must NOT be captured and must NOT close the card.
  const esc = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(async () => {
    card.dispatchEvent(esc)
  })
  assert.equal(esc.defaultPrevented, false)
  assert.equal(absent(pane, '[data-colony-card="job:Accessibility and edge cases"]'), false)

  // Close with the ✕ button.
  await click(button(card, '✕'))
  assert.equal(absent(pane, '[data-colony-card]'), true)
  assert.equal(t0Btn.getAttribute('aria-pressed'), 'false')

  // Hub button opens hub card with queen ant and Lead row.
  await click(requireEl(pane, '[data-colony-cell-btn="hub"]'))
  const hubCard = requireEl(pane, '[data-colony-card="hub"]')
  assert.equal(absent(hubCard, '[data-ant="queen"]'), false)
  assert.match(textOf(hubCard), /@coordinator/)

  // pt-BR card wording: Aguardando @impl-1 and translated status words.
  await cleanup()
  const { pane: panePt } = await openGraph({ members, plan }, { language: 'pt-BR' })
  await click(requireEl(panePt, '[data-colony-cell-btn="job:Accessibility and edge cases"]'))
  const ptCardText = textOf(requireEl(panePt, '[data-colony-card="job:Accessibility and edge cases"]'))
  assert.match(ptCardText, /Aguardando @impl-1/)
  assert.match(ptCardText, /Em revisão/)
  assert.match(ptCardText, /Concluído/)
})

// -- i18n catalog coverage --------------------------------------------------------------------

test('Graph tab adds translated en and pt-BR catalog keys with matching placeholders', () => {
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
  const enKeys = Object.keys(MESSAGES.en).sort()
  const ptKeys = Object.keys(MESSAGES['pt-BR']).sort()
  assert.deepEqual(ptKeys, enKeys)

  const graphKeys = enKeys.filter((k) => k.startsWith('graph.') || k.startsWith('colony.'))
  assert.ok(graphKeys.length >= 10, `expected Graph/Colony catalog keys, found ${graphKeys.length}`)
  for (const key of graphKeys) {
    assert.ok(MESSAGES.en[key].trim(), `en ${key} non-empty`)
    assert.ok(MESSAGES['pt-BR'][key].trim(), `pt-BR ${key} non-empty`)
    assert.deepEqual(placeholders(MESSAGES['pt-BR'][key]), placeholders(MESSAGES.en[key]), key)
  }
})
