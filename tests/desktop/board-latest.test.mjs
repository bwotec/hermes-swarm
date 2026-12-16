// State-driven docked Resume bar below the feed (exists iff Follow is off
// or a jump is held; never mounted/unmounted by scroll, arrival, or reflow), independent floating
// Latest pill (>80 px away with visible posts; both can show together without overlap),
// Failures A/B/C regressions, 100-iteration scroll/arrival stability, AC1–AC4, and remaining invariants.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  hasButton,
  member,
  openPane,
  scrollFeed,
  settle,
  setup,
  textOf,
  type,
} from './harness.mjs'
import { setScopeFrom } from './board-scope.mjs'

const { READ_MARK_DELAY_MS } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const openedEnvs = []
const activeObservers = []
let restoreFlex = null
let restoreResizeObserver = null

async function teardown() {
  for (const observer of activeObservers.splice(0)) observer.disconnect()
  restoreResizeObserver?.()
  restoreResizeObserver = null
  restoreFlex?.()
  restoreFlex = null
  await cleanup()
  for (const env of openedEnvs.splice(0).reverse()) env.unload()
}

afterEach(teardown)

const ROSTER = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing ${sel}`)
  return el
}

const followOf = (pane) => req(pane, '[data-board-follow]').getAttribute('aria-checked')
const bottomOf = (feed) => Math.max(0, feed.scrollHeight - feed.clientHeight)
const realGapOf = (feed) => feed.scrollHeight - feed.scrollTop - feed.clientHeight
const markOf = (env) => env.ctx.storage.get('readMark.sw1', null)
const visibleSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const rectsOverlap = (a, b) => a.top < b.bottom && b.top < a.bottom
const clipToRect = (inner, outer) => {
  const top = Math.max(inner.top, outer.top)
  const bottom = Math.min(inner.bottom, outer.bottom)
  return {
    top,
    bottom,
    left: inner.left,
    right: inner.right,
    width: inner.width,
    height: Math.max(0, bottom - top),
  }
}

const makePosts = (n, special = null) =>
  Array.from({ length: n }, (_, i) => {
    const seq = i + 1
    const custom = special?.(seq)
    if (custom) return custom
    return { author: seq % 3 === 0 ? 'verifier' : 'impl-1', text: `post ${seq}` }
  })

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function parseCssPx(raw) {
  if (!raw) return 0
  const text = String(raw).trim()
  const value = parseFloat(text)
  if (!Number.isFinite(value)) return 0
  return text.endsWith('rem') ? value * 16 : value
}

function installResizeObserverSpy() {
  const origRO = globalThis.ResizeObserver
  let onResize = null
  globalThis.ResizeObserver = class {
    constructor(cb) {
      this.cb = cb
    }
    observe(target) {
      if (target?.hasAttribute?.('data-board-feed')) onResize = this.cb
    }
    unobserve() {}
    disconnect() {}
  }
  restoreResizeObserver = () => {
    if (origRO === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origRO
  }
  return () => onResize
}

function watchControlTransitions(root) {
  const counts = { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 }
  const countNode = (node, kind) => {
    if (!node || node.nodeType !== 1) return
    const hasBar = node.hasAttribute?.('data-board-resume-bar') || Boolean(node.querySelector?.('[data-board-resume-bar]'))
    const hasPill = node.hasAttribute?.('data-jump-latest') || Boolean(node.querySelector?.('[data-jump-latest]'))
    if (hasBar) counts[kind === 'add' ? 'barMounts' : 'barUnmounts'] += 1
    if (hasPill) counts[kind === 'add' ? 'pillMounts' : 'pillUnmounts'] += 1
  }
  const consume = (records) => {
    for (const rec of records) {
      for (const node of rec.addedNodes) countNode(node, 'add')
      for (const node of rec.removedNodes) countNode(node, 'remove')
    }
  }
  const observer = new window.MutationObserver(consume)
  observer.observe(root, { childList: true, subtree: true })
  activeObservers.push(observer)
  return {
    snapshot() {
      consume(observer.takeRecords())
      return { ...counts }
    },
    reset() {
      observer.takeRecords()
      counts.barMounts = 0
      counts.barUnmounts = 0
      counts.pillMounts = 0
      counts.pillUnmounts = 0
    },
    stop() {
      consume(observer.takeRecords())
      observer.disconnect()
      const idx = activeObservers.indexOf(observer)
      if (idx >= 0) activeObservers.splice(idx, 1)
    },
  }
}

async function settleResizePasses(feed, getOnResize, prev, maxPasses = 10) {
  let lastW = prev.width
  let lastH = prev.height
  let passes = 0
  while (passes < maxPasses && (feed.clientWidth !== lastW || feed.clientHeight !== lastH)) {
    lastW = feed.clientWidth
    lastH = feed.clientHeight
    passes += 1
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: lastW, height: lastH } }])
    })
  }
  return passes
}

/**
 * Flex-column geometry layered on `fakeFeedLayout`: when `[data-board-resume-bar]` is mounted as a
 * non-floating sibling of `[data-board-feed]` or its `position: relative` wrapper, `[data-board-feed]`
 * shrinks from `wrapHeight` to `wrapHeight - dockedBarHeight` and the bar occupies
 * `[wrapHeight - dockedBarHeight, wrapHeight]`. Floating `[data-jump-latest]` is positioned relative
 * to its `position: relative` parent: if `[data-board-resume-bar]` sits outside that parent, the pill
 * floats above the feed bottom (`feedClientHeight - bottom`); if both share the same parent, the pill
 * floats relative to `wrapHeight` (revealing any pill/bar collision). Optional `foldButtonHeight` adds
 * real height for mounted `[data-post-fold]` buttons so delayed `Post` fold commits expand `scrollHeight`.
 */
function installFlexLayout({
  wrapHeight = 300,
  clientWidth = 380,
  dockedBarHeight = 32,
  pillHeight = 28,
  postHeight = 100,
  lineHeight,
  bodyHeight,
  roundClientHeight = false,
  roundScrollTop = false,
  scrollbarWidth = 0,
  scrollbarWrapDelta = 0,
  foldButtonHeight = 0,
} = {}) {
  restoreFlex?.()
  let currentWrapHeight = wrapHeight
  let checkingScrollbar = false
  const baseHandle = fakeFeedLayout({ clientHeight: wrapHeight, clientWidth, postHeight, lineHeight, bodyHeight })
  const proto = window.HTMLElement.prototype
  const keys = ['clientHeight', 'scrollTop', 'getBoundingClientRect', 'offsetHeight', 'clientWidth', 'scrollHeight']
  const saved = keys.map((key) => [
    key,
    Object.getOwnPropertyDescriptor(proto, key) ?? Object.getOwnPropertyDescriptor(window.Element.prototype, key),
  ])
  const orig = Object.fromEntries(saved)
  const tops = new WeakMap()

  const isFeed = (el) => Boolean(el?.hasAttribute?.('data-board-feed'))
  const isBar = (el) => Boolean(el?.hasAttribute?.('data-board-resume-bar'))
  const isResumeBtn = (el) => Boolean(el?.hasAttribute?.('data-board-resume'))
  const isPill = (el) => Boolean(el?.hasAttribute?.('data-jump-latest'))
  const isFloating = (el) => el?.style?.position === 'absolute' || el?.style?.position === 'fixed'

  const dockedBarFor = (feed) => {
    const wrap = feed?.parentElement
    if (!wrap) return null
    for (const container of [wrap, wrap.parentElement]) {
      if (!container) continue
      for (let child = container.firstElementChild; child; child = child.nextElementSibling) {
        if (isBar(child) && !isFloating(child)) return child
      }
    }
    return null
  }

  const isInFeedColumn = (el) => {
    const parent = el?.parentElement
    if (!parent) return false
    for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
      if (isFeed(child) || child.querySelector?.('[data-board-feed]')) return true
    }
    return false
  }

  const foldExtraForChild = (child) =>
    foldButtonHeight > 0 && child?.querySelector?.('[data-post-fold]') ? foldButtonHeight : 0
  const foldExtraTotal = (feed) => {
    if (!(foldButtonHeight > 0)) return 0
    let extra = 0
    for (const child of feed.children) extra += foldExtraForChild(child)
    return extra
  }
  const foldExtraBefore = (feed, target) => {
    if (!(foldButtonHeight > 0)) return 0
    let extra = 0
    for (const child of feed.children) {
      if (child === target) return extra
      extra += foldExtraForChild(child)
    }
    return 0
  }

  const feedClientHeight = (feed) => {
    const raw = currentWrapHeight - (dockedBarFor(feed) ? dockedBarHeight : 0)
    return roundClientHeight ? Math.round(raw) : raw
  }
  const hasScrollbar = (feed) => {
    if (!(scrollbarWidth > 0) || checkingScrollbar) return false
    checkingScrollbar = true
    try {
      const rawScrollHeight = (orig.scrollHeight?.get?.call(feed) ?? 0) + foldExtraTotal(feed)
      return rawScrollHeight > feedClientHeight(feed)
    } finally {
      checkingScrollbar = false
    }
  }
  const feedScrollHeight = (feed) => {
    const raw = (orig.scrollHeight?.get?.call(feed) ?? 0) + foldExtraTotal(feed)
    return raw + (hasScrollbar(feed) ? scrollbarWrapDelta : 0)
  }
  const feedMaxTop = (feed) => Math.max(0, feedScrollHeight(feed) - feedClientHeight(feed))

  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get() {
      if (isFeed(this)) return feedClientHeight(this)
      return orig.clientHeight?.get?.call(this) ?? 0
    },
  })

  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get() {
      if (isFeed(this)) return hasScrollbar(this) ? clientWidth - scrollbarWidth : clientWidth
      return orig.clientWidth?.get?.call(this) ?? 0
    },
  })

  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get() {
      if (isFeed(this)) return feedScrollHeight(this)
      return orig.scrollHeight?.get?.call(this) ?? 0
    },
  })

  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get() {
      if (isBar(this)) {
        if (!isInFeedColumn(this)) return 30
        return roundClientHeight ? Math.round(dockedBarHeight) : dockedBarHeight
      }
      if (isResumeBtn(this)) {
        const bar = this.closest?.('[data-board-resume-bar]')
        if (!bar || !isInFeedColumn(bar)) return 30
        return roundClientHeight ? Math.round(dockedBarHeight) : dockedBarHeight
      }
      if (isPill(this)) return pillHeight
      if (isFeed(this)) return feedClientHeight(this)
      return orig.offsetHeight?.get?.call(this) ?? 0
    },
  })

  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get() {
      if (!isFeed(this)) return orig.scrollTop?.get?.call(this) ?? 0
      return Math.min(feedMaxTop(this), tops.get(this) ?? 0)
    },
    set(value) {
      if (!isFeed(this)) {
        orig.scrollTop?.set?.call(this, value)
        return
      }
      const clamped = Math.min(feedMaxTop(this), Math.max(0, Number(value) || 0))
      tops.set(this, roundScrollTop ? Math.floor(clamped) : clamped)
    },
  })

  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (isFeed(this)) {
      const h = feedClientHeight(this)
      const w = hasScrollbar(this) ? clientWidth - scrollbarWidth : clientWidth
      return { top: 0, bottom: h, left: 0, right: w, width: w, height: h, x: 0, y: 0 }
    }
    if (isBar(this) || isResumeBtn(this)) {
      const bar = isBar(this) ? this : this.closest?.('[data-board-resume-bar]')
      if (bar && isFloating(bar)) {
        const bottom = currentWrapHeight - parseCssPx(bar.style.bottom)
        const top = bottom - dockedBarHeight
        return { top, bottom, left: 0, right: clientWidth, width: clientWidth, height: dockedBarHeight, x: 0, y: top }
      }
      if (bar && !isInFeedColumn(bar)) {
        const width = Math.min(120, clientWidth)
        const left = Math.max(0, clientWidth - width)
        return { top: -30, bottom: 0, left, right: clientWidth, width, height: 30, x: left, y: -30 }
      }
      const top = currentWrapHeight - dockedBarHeight
      return {
        top,
        bottom: currentWrapHeight,
        left: 0,
        right: clientWidth,
        width: clientWidth,
        height: dockedBarHeight,
        x: 0,
        y: top,
      }
    }
    if (isPill(this)) {
      const parent = this.parentElement
      const feed = parent?.querySelector?.('[data-board-feed]')
      const barSharesRelativeParent = Boolean(
        parent && [...parent.children].some((child) => isBar(child) && !isFloating(child)),
      )
      const containingBottom = feed && !barSharesRelativeParent ? feedClientHeight(feed) : currentWrapHeight
      const bottom = isFloating(this) ? containingBottom - parseCssPx(this.style.bottom) : containingBottom
      const top = bottom - pillHeight
      return { top, bottom, left: 0, right: clientWidth, width: clientWidth, height: pillHeight, x: 0, y: top }
    }
    if (foldButtonHeight > 0 && this.hasAttribute?.('data-post-fold')) {
      const post = this.closest?.('[data-seq]')
      if (post) {
        const postRect = post.getBoundingClientRect()
        const top = postRect.bottom - foldButtonHeight
        return {
          top,
          bottom: postRect.bottom,
          left: postRect.left,
          right: postRect.right,
          width: postRect.width,
          height: foldButtonHeight,
          x: postRect.left,
          y: top,
        }
      }
    }
    if (foldButtonHeight > 0 && this.parentElement && isFeed(this.parentElement)) {
      const base = orig.getBoundingClientRect.value.call(this)
      const shift = foldExtraBefore(this.parentElement, this)
      const extra = foldExtraForChild(this)
      const top = base.top + shift
      const height = base.height + extra
      return { ...base, top, bottom: top + height, height, y: top }
    }
    return orig.getBoundingClientRect.value.call(this)
  }

  restoreFlex = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, key, descriptor)
      else delete proto[key]
    }
    restoreFlex = null
  }
  return {
    baseHandle,
    setWrapHeight(next) {
      currentWrapHeight = next
    },
  }
}

function assertDockedOutsideFeed(pane, expectedText) {
  const feed = req(pane, '[data-board-feed]')
  const bar = req(pane, '[data-board-resume-bar]')
  const btn = req(pane, '[data-board-resume]')
  const insideFeed = feed.contains(bar)
  const inFeedColumn =
    bar.parentElement !== null &&
    (bar.parentElement === feed.parentElement || bar.parentElement === feed.parentElement?.parentElement)
  const followsFeed = Boolean(feed.compareDocumentPosition(bar) & window.Node.DOCUMENT_POSITION_FOLLOWING)
  const barPos = bar.style.position || ''
  const btnPos = btn.style.position || ''
  const posts = pane.querySelectorAll('[data-seq]')
  const lastPost = posts.length ? posts[posts.length - 1] : null
  const feedRect = feed.getBoundingClientRect()
  const barRect = bar.getBoundingClientRect()
  const lastPostRect = lastPost ? clipToRect(lastPost.getBoundingClientRect(), feedRect) : null
  const overlapsPostText = lastPostRect ? rectsOverlap(lastPostRect, barRect) : false
  const pill = pane.querySelector('[data-jump-latest]')
  const pillRect = pill ? pill.getBoundingClientRect() : null
  const overlapsPill = pillRect && pillRect.height > 0 && barRect.height > 0 ? rectsOverlap(pillRect, barRect) : false
  assert.deepEqual(
    {
      insideFeed,
      inFeedColumn,
      followsFeed,
      barFloating: barPos === 'absolute' || barPos === 'fixed',
      btnFloating: btnPos === 'absolute' || btnPos === 'fixed',
      barEqualsBtn: textOf(bar) === textOf(btn),
      btnText: textOf(btn),
      overlapsPostText,
      overlapsPill,
      barBelowFeed: barRect.height === 0 || barRect.top >= feedRect.bottom,
    },
    {
      insideFeed: false,
      inFeedColumn: true,
      followsFeed: true,
      barFloating: false,
      btnFloating: false,
      barEqualsBtn: true,
      btnText: expectedText,
      overlapsPostText: false,
      overlapsPill: false,
      barBelowFeed: true,
    },
    'docked Resume bar sits below feed as a non-floating control, never overlaps post text or floating Latest, and has no status sentence',
  )
}

async function openBoard({
  posts,
  members = ROSTER,
  stall = null,
  language = 'en',
  layout = { clientHeight: 300, postHeight: 100 },
  flexLayout = null,
  openFilters = false,
  savedMark = null,
  startTab = 'board',
} = {}) {
  const flex = flexLayout ? installFlexLayout(flexLayout) : null
  if (!flexLayout) fakeFeedLayout(layout)
  const swarm = { id: 'sw1', title: 'Ship', members, posts, ...(stall ? { stall } : {}) }
  const env = await setup({ language, swarms: [swarm] })
  openedEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  if (savedMark !== null) env.ctx.storage.set('readMark.sw1', savedMark)
  if (startTab === 'board') {
    await click(req(pane, '[data-tab="board"]'))
    if (openFilters) await click(req(pane, '[data-board-filter-toggle]'))
  }
  return { env, pane, feed: startTab === 'board' ? req(pane, '[data-board-feed]') : null, flex }
}

const arrive = async (env, count, author = 'impl-1') => {
  env.backend.addPosts('sw1', count, author)
  await env.tick()
}

function installCenterScrollIntoView() {
  const origScrollIntoView = window.HTMLElement.prototype.scrollIntoView
  let moved = false
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {
    const f = this.closest?.('[data-board-feed]')
    if (!f) return
    const r = this.getBoundingClientRect()
    const before = f.scrollTop
    f.scrollTop = before + r.top - f.getBoundingClientRect().top + (r.height - f.clientHeight) / 2
    moved ||= before !== f.scrollTop
  }
  return {
    moved: () => moved,
    restore: () => {
      window.HTMLElement.prototype.scrollIntoView = origScrollIntoView
    },
  }
}

test('AC1a: end of feed hides pill; Follow off at max scroll shows docked Resume outside feed and clicking resumes Follow', async () => {
  const { pane, feed } = await openBoard({ posts: makePosts(10), openFilters: true })
  assert.equal(bottomOf(feed) - feed.scrollTop, 0, 'starts at end of feed')
  assert.deepEqual(
    {
      follow: followOf(pane),
      pillAbsent: absent(pane, '[data-jump-latest]'),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      resumeAbsent: absent(pane, '[data-board-resume]'),
    },
    { follow: 'true', pillAbsent: true, barAbsent: true, resumeAbsent: true },
    'at end with Follow ON, both floating pill and docked Resume are hidden',
  )

  await click(req(pane, '[data-board-follow]'))
  assert.deepEqual(
    {
      follow: followOf(pane),
      dist: bottomOf(feed) - feed.scrollTop,
      pillAbsent: absent(pane, '[data-jump-latest]'),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      resumeAbsent: absent(pane, '[data-board-resume]'),
    },
    { follow: 'false', dist: 0, pillAbsent: true, barAbsent: false, resumeAbsent: false },
    'at max scroll with Follow OFF, floating pill is hidden and docked Resume is shown',
  )
  assertDockedOutsideFeed(pane, 'Resume')

  await click(req(pane, '[data-board-resume]'))
  assert.deepEqual(
    {
      follow: followOf(pane),
      pillAbsent: absent(pane, '[data-jump-latest]'),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      resumeAbsent: absent(pane, '[data-board-resume]'),
    },
    { follow: 'true', pillAbsent: true, barAbsent: true, resumeAbsent: true },
    'clicking docked Resume turns Follow back ON and hides the bar',
  )
})

test('AC1b: pure 80 px threshold hides floating Latest at <= 80 px and shows it at > 80 px while docked Resume follows Follow state only', async () => {
  const { pane, feed } = await openBoard({ posts: makePosts(10), openFilters: true })
  const max = bottomOf(feed)
  assert.equal(max, 700, '10 posts * 100px - 300px viewport = 700px maxScroll')

  // Follow ON: <= 80 px hides both; > 80 px shows floating Latest only (Resume stays unmounted).
  for (const [dist, expectPill] of [
    [0, false],
    [60, false],
    [80, false],
    [81, true],
    [120, true],
  ]) {
    await scrollFeed(pane, max - dist)
    assert.deepEqual(
      { pillShown: !absent(pane, '[data-jump-latest]'), resumeShown: !absent(pane, '[data-board-resume]') },
      { pillShown: expectPill, resumeShown: false },
      `Follow ON at dist=${dist}px`,
    )
  }

  // Follow OFF: Resume stays mounted at EVERY distance; floating Latest uses pure > 80 px (both show together at > 80 px).
  await scrollFeed(pane, max)
  await click(req(pane, '[data-board-follow]'))
  for (const [dist, expectPill] of [
    [0, false],
    [60, false],
    [80, false],
    [81, true],
    [120, true],
    [81, true],
    [80, false],
  ]) {
    await scrollFeed(pane, max - dist)
    assert.deepEqual(
      { pillShown: !absent(pane, '[data-jump-latest]'), resumeShown: !absent(pane, '[data-board-resume]') },
      { pillShown: expectPill, resumeShown: true },
      `Follow OFF at dist=${dist}px`,
    )
  }
})

test('AC1c: #seq jump held state at end shows docked Resume on both short fitting and overflowing feeds until clicked', async () => {
  // Short fitting feed (3 posts * 70px = 210px <= 300px viewport).
  {
    const posts = makePosts(3, (seq) => (seq === 3 ? { author: 'coordinator', text: 'see #1' } : null))
    const { env, pane, feed } = await openBoard({
      posts,
      layout: { clientHeight: 300, postHeight: 70 },
      savedMark: 1,
    })
    assert.equal(feed.scrollHeight <= feed.clientHeight, true, 'short feed fits completely on screen')

    await click(req(pane, '[data-seq="3"] [data-seq-ref="1"]'))
    assert.equal(absent(pane, '[data-jump-latest]'), true, 'short feed jump hides floating pill')
    assertDockedOutsideFeed(pane, 'Resume')

    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.equal(markOf(env), 1, 'short feed jump keeps readMark held at 1')

    await click(req(pane, '[data-board-resume]'))
    assert.deepEqual(
      { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
      { pillAbsent: true, barAbsent: true },
      'clicking Resume hides docked bar on short feed',
    )
    await env.advance(READ_MARK_DELAY_MS)
    assert.equal(markOf(env), 3, 'clicking Resume releases hold and advances readMark after dwell')
  }

  await teardown()

  // Overflowing feed (12 posts * 100px = 1200px > 300px), jump to last post #12 via Stall pill.
  {
    const stall = { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }
    const { env, pane } = await openBoard({
      posts: makePosts(12),
      stall,
      layout: { clientHeight: 300, postHeight: 100 },
      savedMark: 1,
      startTab: 'overview',
    })
    await click(req(pane, '[data-stall-pill]'))
    const feed = req(pane, '[data-board-feed]')
    assert.equal(bottomOf(feed) - feed.scrollTop, 0, 'jump to #12 lands at end of overflowing feed')
    assert.equal(absent(pane, '[data-jump-latest]'), true, 'overflowing feed held-at-end hides floating pill')
    assertDockedOutsideFeed(pane, 'Resume')

    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.equal(markOf(env), 1, 'overflowing feed jump keeps readMark held at 1')

    await click(req(pane, '[data-board-resume]'))
    assert.deepEqual(
      { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
      { pillAbsent: true, barAbsent: true },
      'clicking Resume hides docked bar on overflowing feed',
    )
    await env.advance(READ_MARK_DELAY_MS)
    assert.equal(markOf(env), 12, 'clicking Resume advances readMark to 12 after dwell')

    await arrive(env, 1)
    assert.deepEqual(
      {
        atEnd: feed.scrollTop === bottomOf(feed),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
      },
      { atEnd: true, pillAbsent: true, barAbsent: true },
      'after Resume, next arrival is followed with both controls hidden',
    )
  }
})

test('AC1d: zero visible posts hides both floating pill and docked Resume while Clear filters and Follow stay available', async () => {
  // Empty feed with Follow ON and Follow OFF.
  {
    const { pane } = await openBoard({ posts: [], openFilters: true })
    assert.deepEqual(
      {
        follow: followOf(pane),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeAbsent: absent(pane, '[data-board-resume]'),
      },
      { follow: 'true', pillAbsent: true, barAbsent: true, resumeAbsent: true },
      'empty feed with Follow ON hides both controls',
    )
    await click(req(pane, '[data-board-follow]'))
    assert.deepEqual(
      {
        follow: followOf(pane),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeAbsent: absent(pane, '[data-board-resume]'),
      },
      { follow: 'false', pillAbsent: true, barAbsent: true, resumeAbsent: true },
      'empty feed with Follow OFF still hides both controls and keeps Follow toggleable',
    )
  }

  await teardown()

  // Search and scope filter with zero hits while scrolled up and with Follow OFF.
  {
    const { pane } = await openBoard({ posts: makePosts(10), openFilters: true })
    await scrollFeed(pane, 0)
    await click(req(pane, '[data-board-follow]'))
    assert.equal(absent(pane, '[data-jump-latest]'), false, 'precondition: floating pill shown when scrolled up')

    await type(req(pane, '[data-board-search]'), 'zzz-no-match-zzz')
    assert.deepEqual(
      {
        postsCount: visibleSeqs(pane).length,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeAbsent: absent(pane, '[data-board-resume]'),
        hasClearFilters: hasButton(pane, 'Clear filters'),
        follow: followOf(pane),
      },
      {
        postsCount: 0,
        pillAbsent: true,
        barAbsent: true,
        resumeAbsent: true,
        hasClearFilters: true,
        follow: 'false',
      },
      'no-match search hides both controls while keeping Clear filters and Follow available',
    )

    await click(button(pane, 'Clear filters'))
    assert.equal(visibleSeqs(pane).length, 10, 'Clear filters restores all posts')

    await click(req(pane, '[data-board-category="broadcast"]'))
    assert.deepEqual(
      {
        postsCount: visibleSeqs(pane).length,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeAbsent: absent(pane, '[data-board-resume]'),
        hasClearFilters: hasButton(pane, 'Clear filters'),
        follow: followOf(pane),
      },
      {
        postsCount: 0,
        pillAbsent: true,
        barAbsent: true,
        resumeAbsent: true,
        hasClearFilters: true,
        follow: 'false',
      },
      'zero-hit scope filter hides both controls while keeping Clear filters and Follow available',
    )
  }
})

test('AC2: fixed-size geometry at max scroll has zero intersection with last post (folded and tall expanded), no extra feed padding, and no Latest/Resume collision', async () => {
  const longText = Array.from({ length: 25 }, (_, i) => `final accepted result line ${i + 1}`).join('\n')
  const posts = makePosts(10, (seq) =>
    seq === 1 ? { author: 'coordinator', text: 'see #10' } : seq === 10 ? { author: 'impl-1', text: longText } : null,
  )
  const flex = {
    wrapHeight: 300,
    clientWidth: 380,
    dockedBarHeight: 32,
    pillHeight: 28,
    lineHeight: 20,
    bodyHeight: (_el, { seq }) => (seq === 10 ? 500 : 60),
  }
  const stall = { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }

  const assertNoFeedPadding = (feed, ctx) => {
    assert.deepEqual(
      { paddingBottom: feed.style.paddingBottom || '', padding: feed.style.padding || '' },
      { paddingBottom: '', padding: '' },
      `${ctx}: no extra padding added to [data-board-feed]`,
    )
  }

  const assertDockedGeometry = (pane, feed, ctx) => {
    const lastPost = req(pane, '[data-seq="10"]')
    const lastRect = lastPost.getBoundingClientRect()
    const feedRect = feed.getBoundingClientRect()
    const visibleLastRect = clipToRect(lastRect, feedRect)
    const pill = pane.querySelector('[data-jump-latest]')
    const pillOverlapsLast = pill ? rectsOverlap(visibleLastRect, pill.getBoundingClientRect()) : false
    assert.deepEqual(
      { pillAbsent: pill === null, pillOverlapsLast },
      { pillAbsent: true, pillOverlapsLast: false },
      `${ctx}: floating pill is absent and never intersects last post at max scroll`,
    )
    assertDockedOutsideFeed(pane, 'Resume')
    assertNoFeedPadding(feed, ctx)
    const bar = req(pane, '[data-board-resume-bar]')
    const btn = req(pane, '[data-board-resume]')
    const barRect = bar.getBoundingClientRect()
    const btnRect = btn.getBoundingClientRect()
    assert.deepEqual(
      {
        feedClipsOverflow: feed.style.overflowY === 'auto',
        lastHasHeight: lastRect.height > 0,
        visibleLastHasHeight: visibleLastRect.height > 0,
        barHasHeight: barRect.height > 0 && btnRect.height > 0,
        feedHeight: feedRect.height,
        barTopEqualsFeedBottom: barRect.top === feedRect.bottom,
        barBottomEqualsWrap: barRect.bottom === 300,
        outsideFeedViewport: !rectsOverlap(feedRect, barRect) && !rectsOverlap(feedRect, btnRect),
        lastBottomInsideFeed: lastRect.bottom <= feedRect.bottom,
        overlapsBar: rectsOverlap(visibleLastRect, barRect),
        overlapsBtn: rectsOverlap(visibleLastRect, btnRect),
      },
      {
        feedClipsOverflow: true,
        lastHasHeight: true,
        visibleLastHasHeight: true,
        barHasHeight: true,
        feedHeight: 268,
        barTopEqualsFeedBottom: true,
        barBottomEqualsWrap: true,
        outsideFeedViewport: true,
        lastBottomInsideFeed: true,
        overlapsBar: false,
        overlapsBtn: false,
      },
      `${ctx}: last post bounding box never intersects docked control`,
    )
  }

  // Follow ON, Follow OFF (folded + tall expanded), and scrolled > 80 px up (both controls together with zero overlap).
  {
    const { pane, feed } = await openBoard({ posts, flexLayout: flex, openFilters: true })
    assert.deepEqual(
      { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
      { pillAbsent: true, barAbsent: true },
      'Follow ON at max scroll: both controls absent',
    )
    assertNoFeedPadding(feed, 'Follow ON')

    // Follow OFF, folded last post at max scroll keeps end in view without manual scroll.
    await click(req(pane, '[data-board-follow]'))
    assert.equal(Math.abs(realGapOf(feed)) <= 1, true, 'turning Follow off at end keeps last post at max scroll')
    assertDockedGeometry(pane, feed, 'Follow OFF folded')

    // Expand tall 25-line last post and scroll to max scroll.
    await click(req(pane, '[data-seq="10"] [data-post-fold="more"]'))
    await scrollFeed(pane, 10_000)
    assert.equal(req(pane, '[data-seq="10"]').getBoundingClientRect().height >= 500, true, 'expanded #10 is tall')
    assertDockedGeometry(pane, feed, 'Follow OFF tall expanded')

    // Scroll > 80 px up with Follow OFF: docked bar stays below feed AND floating pill renders above it without overlapping.
    await scrollFeed(pane, 0)
    assertDockedOutsideFeed(pane, 'Resume')
    const pill = req(pane, '[data-jump-latest]')
    const bar = req(pane, '[data-board-resume-bar]')
    const pillRect = pill.getBoundingClientRect()
    const barRect = bar.getBoundingClientRect()
    const feedRect = feed.getBoundingClientRect()
    assert.deepEqual(
      {
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        position: pill.style.position,
        pillParentRelative: pill.parentElement?.style?.position === 'relative',
        pillInsideFeedTop: pillRect.top >= feedRect.top,
        pillAboveBar: pillRect.bottom <= barRect.top,
        pillOverlapsBar: rectsOverlap(pillRect, barRect),
        height: pillRect.height,
        feedHeight: feed.clientHeight,
      },
      {
        pillAbsent: false,
        barAbsent: false,
        position: 'absolute',
        pillParentRelative: true,
        pillInsideFeedTop: true,
        pillAboveBar: true,
        pillOverlapsBar: false,
        height: 28,
        feedHeight: 268,
      },
      'Follow OFF scrolled > 80 px away shows both floating Latest and docked Resume without overlapping',
    )

    // Click Latest to resume Follow ON, then scroll > 80 px up: floating pill only, docked bar absent.
    await click(pill)
    await scrollFeed(pane, 0)
    assert.deepEqual(
      {
        follow: followOf(pane),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        feedHeight: feed.clientHeight,
      },
      { follow: 'true', pillAbsent: false, barAbsent: true, feedHeight: 300 },
      'Follow ON scrolled > 80 px away shows floating Latest only with full 300 px feed height',
    )
  }

  await teardown()

  // Held state after #seq jump to #10 at max scroll (folded and expanded).
  {
    const { pane } = await openBoard({ posts, stall, flexLayout: flex, startTab: 'overview' })
    await click(req(pane, '[data-stall-pill]'))
    const feed = req(pane, '[data-board-feed]')
    await scrollFeed(pane, 10_000)
    assertDockedGeometry(pane, feed, 'Held folded')

    await click(req(pane, '[data-seq="10"] [data-post-fold="more"]'))
    await scrollFeed(pane, 10_000)
    assertDockedGeometry(pane, feed, 'Held tall expanded')
  }
})

test('AC3: EN and pt-BR visible labels, label-in-name aria-labels, and singular/plural counts for both floating pill and docked Resume', async () => {
  const cases = [
    {
      language: 'en',
      pill: [
        ['Latest', 'Latest: jump to the latest post'],
        ['Latest · 1 new', 'Latest · 1 new: jump to the latest post'],
        ['Latest · 3 new', 'Latest · 3 new: jump to the latest post'],
      ],
      docked: [
        ['Resume', 'Resume: follow the latest posts'],
        ['Resume · 1 new', 'Resume · 1 new: follow the latest posts'],
        ['Resume · 3 new', 'Resume · 3 new: follow the latest posts'],
      ],
    },
    {
      language: 'pt-BR',
      pill: [
        ['Mais recentes', 'Mais recentes: ir para as mensagens mais recentes'],
        ['Mais recentes · 1 novo', 'Mais recentes · 1 novo: ir para as mensagens mais recentes'],
        ['Mais recentes · 3 novos', 'Mais recentes · 3 novos: ir para as mensagens mais recentes'],
      ],
      docked: [
        ['Retomar', 'Retomar: voltar a seguir as mensagens mais recentes'],
        ['Retomar · 1 novo', 'Retomar · 1 novo: voltar a seguir as mensagens mais recentes'],
        ['Retomar · 3 novos', 'Retomar · 3 novos: voltar a seguir as mensagens mais recentes'],
      ],
    },
  ]

  for (const spec of cases) {
    // 1. Floating pill: scrolled > 80px up with 0, 1, 3 arrivals.
    {
      const { env, pane } = await openBoard({ posts: makePosts(10), language: spec.language })
      await scrollFeed(pane, 100)
      for (const [delta, [wantText, wantLabel]] of [
        [0, spec.pill[0]],
        [1, spec.pill[1]],
        [2, spec.pill[2]],
      ]) {
        if (delta > 0) await arrive(env, delta)
        const pill = req(pane, '[data-jump-latest]')
        const visibleText = textOf(pill)
        const ariaLabel = pill.getAttribute('aria-label') ?? ''
        assert.deepEqual(
          { text: visibleText, ariaLabel, startsWithVisible: ariaLabel.startsWith(visibleText) },
          { text: wantText, ariaLabel: wantLabel, startsWithVisible: true },
          `${spec.language} floating pill (delta=${delta})`,
        )
      }
    }
    await teardown()

    // 2. Docked Resume on short fitting feed while held with 0, 1, 3 arrivals.
    {
      const posts = makePosts(3, (seq) => (seq === 3 ? { author: 'coordinator', text: 'see #1' } : null))
      const { env, pane } = await openBoard({
        posts,
        language: spec.language,
        layout: { clientHeight: 300, postHeight: 40 },
      })
      await click(req(pane, '[data-seq="3"] [data-seq-ref="1"]'))
      for (const [delta, [wantText, wantLabel]] of [
        [0, spec.docked[0]],
        [1, spec.docked[1]],
        [2, spec.docked[2]],
      ]) {
        if (delta > 0) await arrive(env, delta)
        assert.equal(absent(pane, '[data-jump-latest]'), true, `${spec.language} short held hides pill`)
        assertDockedOutsideFeed(pane, wantText)
        const bar = req(pane, '[data-board-resume-bar]')
        const btn = req(pane, '[data-board-resume]')
        const visibleText = textOf(btn)
        const ariaLabel = btn.getAttribute('aria-label') ?? ''
        assert.deepEqual(
          {
            barText: textOf(bar),
            btnText: visibleText,
            ariaLabel,
            startsWithVisible: ariaLabel.startsWith(visibleText),
          },
          { barText: wantText, btnText: wantText, ariaLabel: wantLabel, startsWithVisible: true },
          `${spec.language} docked Resume short held (delta=${delta})`,
        )
      }
    }
    await teardown()

    // 3. Docked Resume on overflowing feed after End key while held with 3 arrivals.
    {
      const stall = { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }
      const { env, pane } = await openBoard({
        posts: makePosts(10),
        stall,
        language: spec.language,
        startTab: 'overview',
      })
      await click(req(pane, '[data-stall-pill]'))
      await arrive(env, 3)
      const pill = req(pane, '[data-jump-latest]')
      const pillText = textOf(pill)
      const pillAria = pill.getAttribute('aria-label') ?? ''
      assert.deepEqual(
        { text: pillText, ariaLabel: pillAria, startsWithVisible: pillAria.startsWith(pillText) },
        { text: spec.pill[2][0], ariaLabel: spec.pill[2][1], startsWithVisible: true },
        `${spec.language} overflowing held arrivals show floating pill before End`,
      )
      const feed = req(pane, '[data-board-feed]')
      await act(async () => {
        feed.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
      })
      await scrollFeed(pane, bottomOf(feed))
      assert.equal(absent(pane, '[data-jump-latest]'), true, `${spec.language} End while held hides floating pill`)
      assertDockedOutsideFeed(pane, spec.docked[2][0])
      const btn = req(pane, '[data-board-resume]')
      const btnText = textOf(btn)
      const btnAria = btn.getAttribute('aria-label') ?? ''
      assert.deepEqual(
        { text: btnText, ariaLabel: btnAria, startsWithVisible: btnAria.startsWith(btnText) },
        { text: spec.docked[2][0], ariaLabel: spec.docked[2][1], startsWithVisible: true },
        `${spec.language} End while held shows docked Resume with 3-new count`,
      )
    }
    await teardown()
  }
})

test('AC4: clicking floating Latest or docked Resume never changes active search, scope filter, or member chip', async () => {
  const posts = Array.from({ length: 18 }, (_, i) => {
    const seq = i + 1
    return seq <= 10
      ? { author: 'verifier', text: `needle match ${seq}` }
      : { author: 'impl-1', text: `other post ${seq}` }
  })
  const { pane, feed } = await openBoard({ posts, openFilters: true })

  await click(req(pane, '[data-member-chip="verifier"]'))
  await setScopeFrom(pane, 'verifier')
  await type(req(pane, '[data-board-search]'), 'needle')

  const filterState = () => ({
    query: req(pane, '[data-board-search]').value,
    scopeKind: req(pane, '[data-board-scope-kind]').value,
    chipPressed: req(pane, '[data-member-chip="verifier"]').getAttribute('aria-pressed'),
    scopeBarAbsent: absent(pane, '[data-board-scope-bar]'),
    seqs: visibleSeqs(pane),
  })
  const expected = {
    query: 'needle',
    scopeKind: 'from',
    chipPressed: 'true',
    scopeBarAbsent: false,
    seqs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  }
  assert.deepEqual(filterState(), expected, 'precondition: search, From @verifier scope, and member chip active')
  assert.equal(bottomOf(feed) > 80, true, 'precondition: filtered feed overflows past 80px')

  // Clicking floating [data-jump-latest] keeps all filters unchanged.
  await scrollFeed(pane, 100)
  assert.equal(absent(pane, '[data-jump-latest]'), false, 'floating pill shown when scrolled > 80px away')
  await click(req(pane, '[data-jump-latest]'))
  assert.deepEqual(
    { atEnd: feed.scrollTop === bottomOf(feed), follow: followOf(pane), pillAbsent: absent(pane, '[data-jump-latest]') },
    { atEnd: true, follow: 'true', pillAbsent: true },
    'floating Latest jumped to bottom and kept Follow ON',
  )
  assert.deepEqual(filterState(), expected, 'clicking floating Latest leaves search, scope, and member chip unchanged')

  // Clicking docked [data-board-resume] keeps all filters unchanged.
  await click(req(pane, '[data-board-follow]'))
  assertDockedOutsideFeed(pane, 'Resume')
  await click(req(pane, '[data-board-resume]'))
  assert.deepEqual(
    { follow: followOf(pane), barAbsent: absent(pane, '[data-board-resume-bar]') },
    { follow: 'true', barAbsent: true },
    'docked Resume turned Follow back ON and hid bar',
  )
  assert.deepEqual(filterState(), expected, 'clicking docked Resume leaves search, scope, and member chip unchanged')
})

test('State-driven bar rule: scrolling across 80/81/82/83/120 px with Follow off never unmounts Resume and Latest uses pure > 80 px', async () => {
  const getOnResize = installResizeObserverSpy()
  const { env, pane, feed } = await openBoard({
    posts: makePosts(18),
    flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
    openFilters: true,
  })
  await click(req(pane, '[data-board-follow]'))
  assertDockedOutsideFeed(pane, 'Resume')
  assert.equal(feed.clientHeight, 257, 'docked bar shrinks feed from 300 to 257 px')

  const transitions = watchControlTransitions(pane)
  for (const [dist, expectPill] of [
    [0, false],
    [60, false],
    [80, false],
    [81, true],
    [82, true],
    [83, true],
    [120, true],
    [82, true],
    [81, true],
    [80, false],
    [0, false],
  ]) {
    await scrollFeed(pane, bottomOf(feed) - dist)
    assert.deepEqual(
      {
        realGap: realGapOf(feed),
        clientHeight: feed.clientHeight,
        pillShown: !absent(pane, '[data-jump-latest]'),
        barShown: !absent(pane, '[data-board-resume-bar]'),
      },
      { realGap: dist, clientHeight: 257, pillShown: expectPill, barShown: true },
      `Follow OFF at dist=${dist} px keeps Resume docked and matches pure > 80 px for Latest`,
    )
    assertDockedOutsideFeed(pane, 'Resume')
  }
  const scrollCounts = transitions.snapshot()
  assert.deepEqual(
    { barMounts: scrollCounts.barMounts, barUnmounts: scrollCounts.barUnmounts },
    { barMounts: 0, barUnmounts: 0 },
    'scrolling across the 80 px boundary never mounts or unmounts the Resume bar',
  )

  // Repeated scroll, ResizeObserver, and poll passes at 81 px and 80 px produce zero transitions.
  for (const [dist, expectPill] of [
    [81, true],
    [80, false],
  ]) {
    await scrollFeed(pane, bottomOf(feed) - dist)
    transitions.reset()
    for (let pass = 1; pass <= 3; pass += 1) {
      await scrollFeed(pane, feed.scrollTop)
      await act(async () => {
        getOnResize()?.([{ target: feed, contentRect: { width: 380, height: feed.clientHeight } }])
      })
      await env.tick()
      assert.deepEqual(
        {
          realGap: realGapOf(feed),
          clientHeight: feed.clientHeight,
          pillShown: !absent(pane, '[data-jump-latest]'),
          barShown: !absent(pane, '[data-board-resume-bar]'),
        },
        { realGap: dist, clientHeight: 257, pillShown: expectPill, barShown: true },
        `pass ${pass} at dist=${dist} px stays stable`,
      )
    }
    assert.deepEqual(
      transitions.snapshot(),
      { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
      `zero bar/pill transitions across 3 resize/scroll/poll passes at dist=${dist} px`,
    )
  }
  transitions.stop()
})

test('Single 80 px threshold at 50 px from end: both Follow off and held #seq jump show docked Resume and hide floating pill', async () => {
  // 1. Follow OFF at exactly 50 px from the end (between NEAR_BOTTOM_PX=24 and LATEST_THRESHOLD_PX=80).
  {
    const { pane, feed } = await openBoard({ posts: makePosts(10), openFilters: true })
    const max = bottomOf(feed)
    await click(req(pane, '[data-board-follow]'))
    await scrollFeed(pane, max - 50)
    assert.equal(bottomOf(feed) - feed.scrollTop, 50, 'Follow off positioned exactly 50 px from end')
    assert.deepEqual(
      {
        follow: followOf(pane),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeAbsent: absent(pane, '[data-board-resume]'),
      },
      { follow: 'false', pillAbsent: true, barAbsent: false, resumeAbsent: false },
      'Follow off at 50 px hides floating pill and shows docked Resume',
    )
    assertDockedOutsideFeed(pane, 'Resume')

    await click(req(pane, '[data-board-resume]'))
    assert.deepEqual(
      {
        follow: followOf(pane),
        dist: bottomOf(feed) - feed.scrollTop,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
      },
      { follow: 'true', dist: 0, pillAbsent: true, barAbsent: true },
      'clicking docked Resume at 50 px resumes Follow, scrolls to end, and hides bar',
    )
  }

  await teardown()

  // 2. Held after a #seq jump landing directly at 50 px from the end (no extra scroll).
  {
    const posts = makePosts(10, (seq) => (seq === 10 ? { author: 'coordinator', text: 'see #9' } : null))
    const { env, pane, feed } = await openBoard({
      posts,
      layout: { clientHeight: 300, postHeight: 175 },
      savedMark: 1,
    })
    await click(req(pane, '[data-seq="10"] [data-seq-ref="9"]'))
    assert.equal(bottomOf(feed) - feed.scrollTop, 50, '#seq jump to #9 lands exactly 50 px from end')
    assert.equal(absent(pane, '[data-jump-latest]'), true, 'held jump at 50 px hides floating pill')
    assertDockedOutsideFeed(pane, 'Resume')

    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.equal(markOf(env), 1, 'held jump at 50 px keeps readMark at 1')

    await click(req(pane, '[data-board-resume]'))
    assert.deepEqual(
      {
        dist: bottomOf(feed) - feed.scrollTop,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
      },
      { dist: 0, pillAbsent: true, barAbsent: true },
      'clicking docked Resume at 50 px scrolls to end and hides bar',
    )
    await env.advance(READ_MARK_DELAY_MS)
    assert.equal(markOf(env), 10, 'clicking docked Resume at 50 px releases hold and advances readMark to 10')
  }
})

test('Failure A (nearly fitting feed): scrolling to #1, #7 -> #1 jump, and 4-row 100 px arrival never snap or clip #1 across 10 layout passes', async (t) => {
  // A1. 7 posts * 65 px = 455 px, wrapHeight = 400, dockedBarHeight = 43 -> docked clientHeight = 357, g = 98 > 80 at scrollTop = 0.
  await t.test('A1: Follow off scrolled to scrollTop=0 stays at #1 with zero snap across 10 layout/poll/resize passes', async () => {
    try {
      const getOnResize = installResizeObserverSpy()
      const { env, pane, feed } = await openBoard({
        posts: makePosts(7),
        flexLayout: { wrapHeight: 400, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 65 },
        openFilters: true,
      })
      await click(req(pane, '[data-board-follow]'))
      assertDockedOutsideFeed(pane, 'Resume')
      assert.deepEqual(
        { clientHeight: feed.clientHeight, realGap: realGapOf(feed) },
        { clientHeight: 357, realGap: 0 },
        'precondition: Follow off at bottom on 7 * 65 px near-fit feed',
      )

      const transitions = watchControlTransitions(pane)
      await scrollFeed(pane, 0)
      const firstRect = req(pane, '[data-seq="1"]').getBoundingClientRect()
      const feedRect = feed.getBoundingClientRect()
      assert.deepEqual(
        {
          scrollTop: feed.scrollTop,
          firstTop: firstRect.top - feedRect.top,
          realGap: realGapOf(feed),
          clientHeight: feed.clientHeight,
          pillShown: !absent(pane, '[data-jump-latest]'),
          barShown: !absent(pane, '[data-board-resume-bar]'),
        },
        { scrollTop: 0, firstTop: 0, realGap: 98, clientHeight: 357, pillShown: true, barShown: true },
        'scrolling to #1 keeps scrollTop=0, #1 fully visible at top=0, Resume docked, and Latest shown',
      )
      assertDockedOutsideFeed(pane, 'Resume')

      transitions.reset()
      for (let pass = 1; pass <= 10; pass += 1) {
        await act(async () => {
          getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
        })
        await scrollFeed(pane, feed.scrollTop)
        await env.tick()
        const r = req(pane, '[data-seq="1"]').getBoundingClientRect()
        assert.deepEqual(
          {
            scrollTop: feed.scrollTop,
            firstTop: r.top - feed.getBoundingClientRect().top,
            realGap: realGapOf(feed),
            clientHeight: feed.clientHeight,
            pillShown: !absent(pane, '[data-jump-latest]'),
            barShown: !absent(pane, '[data-board-resume-bar]'),
          },
          { scrollTop: 0, firstTop: 0, realGap: 98, clientHeight: 357, pillShown: true, barShown: true },
          `near-fit #1 pass ${pass}/10: stays at scrollTop=0 with #1 unclipped and both controls shown`,
        )
      }
      assert.deepEqual(
        transitions.snapshot(),
        { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
        'near-fit #1 has zero bar/pill transitions across 10 consecutive layout/poll/resize passes',
      )
      transitions.stop()
    } finally {
      await teardown()
    }
  })

  // A2. #7 -> #1 citation jump on that nearly fitting feed (both Follow off and Follow on).
  for (const followOffFirst of [false, true]) {
    await t.test(`A2: #7 -> #1 citation jump on near-fit feed (followOffFirst=${followOffFirst}) lands at top=0 and stays unclipped through poll and 2 dwells`, async () => {
      const siv = installCenterScrollIntoView()
      try {
        const posts = makePosts(7, (seq) => (seq === 7 ? { author: 'coordinator', text: 'see #1' } : null))
        const { env, pane, feed } = await openBoard({
          posts,
          flexLayout: { wrapHeight: 400, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 65 },
          openFilters: true,
        })
        if (followOffFirst) await click(req(pane, '[data-board-follow]'))

        const cite = req(pane, '[data-seq="7"] [data-seq-ref="1"]')
        cite.focus()
        await click(cite)
        if (siv.moved()) await scrollFeed(pane, feed.scrollTop)
        await env.tick()
        await env.advance(2 * READ_MARK_DELAY_MS)

        const firstRect = req(pane, '[data-seq="1"]').getBoundingClientRect()
        const feedRect = feed.getBoundingClientRect()
        assert.deepEqual(
          {
            scrollTop: feed.scrollTop,
            firstTop: firstRect.top - feedRect.top,
            firstUnclipped: firstRect.top >= feedRect.top && firstRect.bottom <= feedRect.bottom,
            realGap: realGapOf(feed),
            clientHeight: feed.clientHeight,
            pillShown: !absent(pane, '[data-jump-latest]'),
            barShown: !absent(pane, '[data-board-resume-bar]'),
            mark: markOf(env),
          },
          {
            scrollTop: 0,
            firstTop: 0,
            firstUnclipped: true,
            realGap: 98,
            clientHeight: 357,
            pillShown: true,
            barShown: true,
            mark: null,
          },
          `#7 -> #1 jump (followOffFirst=${followOffFirst}) keeps #1 at top=0 through poll and 2 dwells`,
        )
        assertDockedOutsideFeed(pane, 'Resume')
      } finally {
        siv.restore()
        await teardown()
      }
    })
  }

  // A3. 4-row 100 px arrival: wrapHeight=443, dockedBarHeight=43 -> docked clientHeight=400; 5th 100 px post arrives.
  await t.test('A3: 4-row 100 px arrival with Follow off keeps scrollTop=0, g=100, and both Latest · 1 new and Resume · 1 new across 10 polls', async () => {
    try {
      const getOnResize = installResizeObserverSpy()
      const { env, pane, feed } = await openBoard({
        posts: makePosts(4),
        flexLayout: { wrapHeight: 443, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
        openFilters: true,
      })
      await click(req(pane, '[data-board-follow]'))
      await env.advance(READ_MARK_DELAY_MS)
      assert.deepEqual(
        { scrollTop: feed.scrollTop, realGap: realGapOf(feed), clientHeight: feed.clientHeight, mark: markOf(env) },
        { scrollTop: 0, realGap: 0, clientHeight: 400, mark: 4 },
        'precondition: 4 * 100 px rows fit exactly in 400 px docked viewport at scrollTop=0',
      )

      const transitions = watchControlTransitions(pane)
      await arrive(env, 1, 'verifier')
      assert.deepEqual(
        {
          scrollTop: feed.scrollTop,
          realGap: realGapOf(feed),
          clientHeight: feed.clientHeight,
          pillText: textOf(pane.querySelector('[data-jump-latest]')),
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          mark: markOf(env),
        },
        {
          scrollTop: 0,
          realGap: 100,
          clientHeight: 400,
          pillText: 'Latest · 1 new',
          resumeText: 'Resume · 1 new',
          mark: 4,
        },
        '5th 100 px arrival leaves scrollTop=0, g=100, and shows both Latest · 1 new and Resume · 1 new',
      )
      assertDockedOutsideFeed(pane, 'Resume · 1 new')

      transitions.reset()
      for (let pass = 1; pass <= 10; pass += 1) {
        await act(async () => {
          getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
        })
        await env.tick()
        assert.deepEqual(
          {
            scrollTop: feed.scrollTop,
            realGap: realGapOf(feed),
            clientHeight: feed.clientHeight,
            pillText: textOf(pane.querySelector('[data-jump-latest]')),
            resumeText: textOf(pane.querySelector('[data-board-resume]')),
            mark: markOf(env),
          },
          {
            scrollTop: 0,
            realGap: 100,
            clientHeight: 400,
            pillText: 'Latest · 1 new',
            resumeText: 'Resume · 1 new',
            mark: 4,
          },
          `4-row 100 px arrival poll ${pass}/10: stays at scrollTop=0 with both controls shown`,
        )
      }
      assert.deepEqual(
        transitions.snapshot(),
        { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
        '4-row 100 px arrival has zero bar/pill transitions across 10 polls',
      )
      transitions.stop()
    } finally {
      await teardown()
    }
  })
})

test('Failure B (delayed scrollbar reflow + Post folds): turning Follow off at end when scrollbar causes 5-line posts to fold keeps end and last Show more in view', async (t) => {
  const fiveLineText = 'New build now passes all platform checks again.\nNext\nNext\nNext\nDone'

  // B1. Four five-line posts: clientWidth 356 -> 348 on scrollbar causes all 4 posts to wrap to 6 lines and fold with Show more buttons.
  await t.test('B1: four 5-line posts folding after scrollbar narrows width 356 -> 348 keep g=0 and 4th Show more in view through poll', async () => {
    try {
      const getOnResize = installResizeObserverSpy()
      const posts = Array.from({ length: 4 }, () => ({ author: 'impl-1', text: fiveLineText }))
      const { env, pane, feed } = await openBoard({
        posts,
        flexLayout: {
          wrapHeight: 560,
          clientWidth: 356,
          dockedBarHeight: 43,
          pillHeight: 28,
          lineHeight: 20,
          scrollbarWidth: 8,
          foldButtonHeight: 27,
          bodyHeight: (el) => ((el.closest?.('[data-board-feed]')?.clientWidth ?? 356) <= 348 ? 120 : 100),
        },
        openFilters: true,
      })
      assert.deepEqual(
        {
          clientWidth: feed.clientWidth,
          clientHeight: feed.clientHeight,
          scrollHeight: feed.scrollHeight,
          realGap: realGapOf(feed),
          foldButtons: pane.querySelectorAll('[data-post-fold="more"]').length,
        },
        { clientWidth: 356, clientHeight: 560, scrollHeight: 560, realGap: 0, foldButtons: 0 },
        'precondition: 4 five-line posts fit at width 356 with no scrollbar and no folds',
      )

      const prevSize = { width: feed.clientWidth, height: feed.clientHeight }
      await click(req(pane, '[data-board-follow]'))
      await settleResizePasses(feed, getOnResize, prevSize)

      const feedRect = feed.getBoundingClientRect()
      const barRect = req(pane, '[data-board-resume-bar]').getBoundingClientRect()
      const showMoreBtns = pane.querySelectorAll('[data-post-fold="more"]')
      const fourthShowMore = req(pane, '[data-seq="4"] [data-post-fold="more"]')
      const showMoreRect = fourthShowMore.getBoundingClientRect()
      assert.deepEqual(
        {
          clientWidth: feed.clientWidth,
          clientHeight: feed.clientHeight,
          scrollHeight: feed.scrollHeight,
          foldButtonCount: showMoreBtns.length,
          atEnd: Math.abs(realGapOf(feed)) <= 1,
          showMoreInView: showMoreRect.top >= feedRect.top && showMoreRect.bottom <= feedRect.bottom,
          showMoreOverlapsBar: rectsOverlap(showMoreRect, barRect),
          pillAbsent: absent(pane, '[data-jump-latest]'),
        },
        {
          clientWidth: 348,
          clientHeight: 517,
          scrollHeight: 668,
          foldButtonCount: 4,
          atEnd: true,
          showMoreInView: true,
          showMoreOverlapsBar: false,
          pillAbsent: true,
        },
        'after scrollbar narrows width 356 -> 348 and 4 Post folds mount Show more buttons, g stays 0 and 4th Show more stays in view',
      )
      assertDockedOutsideFeed(pane, 'Resume')

      // Stays pinned at g = 0 after a follow-up poll.
      await env.tick()
      const showMoreAfterPoll = req(pane, '[data-seq="4"] [data-post-fold="more"]').getBoundingClientRect()
      assert.deepEqual(
        {
          atEnd: Math.abs(realGapOf(feed)) <= 1,
          showMoreInView: showMoreAfterPoll.bottom <= feed.getBoundingClientRect().bottom,
        },
        { atEnd: true, showMoreInView: true },
        'g stays 0 and 4th Show more stays in view after a follow-up poll',
      )
    } finally {
      await teardown()
    }
  })

  // B2. Single folding 5-line post + 3 short posts (the 7 px single-fold variant from t334-review-r4.md).
  await t.test('B2: one 5-line post + three short posts folding after scrollbar narrows width 356 -> 348 keep g=0 and Show more in view', async () => {
    try {
      const getOnResize = installResizeObserverSpy()
      const posts = makePosts(4, (seq) => (seq === 4 ? { author: 'impl-1', text: fiveLineText } : null))
      const { env, pane, feed } = await openBoard({
        posts,
        flexLayout: {
          wrapHeight: 380,
          clientWidth: 356,
          dockedBarHeight: 43,
          pillHeight: 28,
          lineHeight: 20,
          scrollbarWidth: 8,
          foldButtonHeight: 27,
          bodyHeight: (el, { seq }) => {
            if (seq !== 4) return 40
            return (el.closest?.('[data-board-feed]')?.clientWidth ?? 356) <= 348 ? 120 : 100
          },
        },
        openFilters: true,
      })
      assert.deepEqual(
        { clientWidth: feed.clientWidth, scrollHeight: feed.scrollHeight, realGap: realGapOf(feed), foldButtons: pane.querySelectorAll('[data-post-fold="more"]').length },
        { clientWidth: 356, scrollHeight: 380, realGap: 0, foldButtons: 0 },
        'precondition: 3 short posts + 1 five-line post fit at width 356 with no scrollbar',
      )

      const prevSize = { width: feed.clientWidth, height: feed.clientHeight }
      await click(req(pane, '[data-board-follow]'))
      await settleResizePasses(feed, getOnResize, prevSize)
      await env.tick()

      const feedRect = feed.getBoundingClientRect()
      const showMoreRect = req(pane, '[data-seq="4"] [data-post-fold="more"]').getBoundingClientRect()
      assert.deepEqual(
        {
          clientWidth: feed.clientWidth,
          scrollHeight: feed.scrollHeight,
          foldButtonCount: pane.querySelectorAll('[data-post-fold="more"]').length,
          atEnd: Math.abs(realGapOf(feed)) <= 1,
          showMoreInView: showMoreRect.top >= feedRect.top && showMoreRect.bottom <= feedRect.bottom,
        },
        { clientWidth: 348, scrollHeight: 407, foldButtonCount: 1, atEnd: true, showMoreInView: true },
        'single fold after scrollbar appearance keeps g=0 and Show more in view',
      )
    } finally {
      await teardown()
    }
  })
})

test('Failure C (real Chrome wheel order): returning to end after citation jump clears newCount and advances readMark', async (t) => {
  const chromeWheelToGap = async (feed, targetGap) => {
    // Chrome updates scrollTop BEFORE dispatching the wheel event, then fires the queued scroll event.
    await act(async () => {
      feed.scrollTop = bottomOf(feed) - targetGap
      const WheelCtor = window.WheelEvent ?? window.Event
      feed.dispatchEvent(new WheelCtor('wheel', { bubbles: true, deltaY: 100 }))
    })
    await act(async () => {
      feed.dispatchEvent(new window.Event('scroll'))
    })
  }

  // C1. Exact 10-post g=124 -> 24 fixture with Follow off (t334-review-r4.md line 26).
  await t.test('C1: 10 posts Follow off, #10 -> #4, Chrome wheel order 124 -> 24 advances readMark to 10', async () => {
    try {
      const posts = makePosts(10, (seq) => (seq === 10 ? { author: 'coordinator', text: 'see #4' } : null))
      const { env, pane, feed } = await openBoard({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
        openFilters: true,
        savedMark: 1,
      })
      await click(req(pane, '[data-board-follow]'))
      await click(req(pane, '[data-seq="10"] [data-seq-ref="4"]'))
      await env.advance(2 * READ_MARK_DELAY_MS)
      assert.equal(markOf(env), 1, 'precondition: held at #4 keeps mark at 1')

      await scrollFeed(pane, bottomOf(feed) - 124)
      assert.equal(realGapOf(feed), 124, 'precondition: positioned at g=124')

      await chromeWheelToGap(feed, 24)
      await env.advance(READ_MARK_DELAY_MS)

      assert.deepEqual(
        {
          follow: followOf(pane),
          clientHeight: feed.clientHeight,
          realGap: realGapOf(feed),
          pillAbsent: absent(pane, '[data-jump-latest]'),
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          mark: markOf(env),
        },
        {
          follow: 'false',
          clientHeight: 257,
          realGap: 24,
          pillAbsent: true,
          resumeText: 'Resume',
          mark: 10,
        },
        'Chrome wheel order 124 -> 24 releases hold and advances readMark to 10',
      )
      assertDockedOutsideFeed(pane, 'Resume')
    } finally {
      await teardown()
    }
  })

  // C2 & C3. 10 posts + polled #11, Follow off, #10 -> #4, Chrome wheel order from g=124 to g=0 and g=24.
  for (const targetGap of [0, 24]) {
    await t.test(`C2/C3: 10 posts + #11 arrival Follow off, #10 -> #4, Chrome wheel order 124 -> ${targetGap} clears newCount and advances readMark to 11`, async () => {
      try {
        const posts = makePosts(10, (seq) => (seq === 10 ? { author: 'coordinator', text: 'see #4' } : null))
        const { env, pane, feed } = await openBoard({
          posts,
          flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
          openFilters: true,
          savedMark: 1,
        })
        await click(req(pane, '[data-board-follow]'))
        await click(req(pane, '[data-seq="10"] [data-seq-ref="4"]'))
        await arrive(env, 1, 'verifier')
        await env.advance(2 * READ_MARK_DELAY_MS)
        assert.deepEqual(
          { pillText: textOf(pane.querySelector('[data-jump-latest]')), mark: markOf(env) },
          { pillText: 'Latest · 1 new', mark: 1 },
          'precondition: held at #4 with #11 arrived shows 1 new and keeps mark at 1',
        )

        await scrollFeed(pane, bottomOf(feed) - 124)
        assert.equal(realGapOf(feed), 124, 'precondition: positioned at g=124')

        await chromeWheelToGap(feed, targetGap)
        await env.advance(READ_MARK_DELAY_MS)

        assert.deepEqual(
          {
            follow: followOf(pane),
            clientHeight: feed.clientHeight,
            realGap: realGapOf(feed),
            pillAbsent: absent(pane, '[data-jump-latest]'),
            resumeText: textOf(pane.querySelector('[data-board-resume]')),
            mark: markOf(env),
          },
          {
            follow: 'false',
            clientHeight: 257,
            realGap: targetGap,
            pillAbsent: true,
            resumeText: 'Resume',
            mark: 11,
          },
          `Chrome wheel order 124 -> ${targetGap} clears newCount and advances readMark to 11`,
        )
        assertDockedOutsideFeed(pane, 'Resume')
      } finally {
        await teardown()
      }
    })
  }

  // C4. Follow ON variant: #10 -> #4 + #11 arrival, Chrome wheel order 124 -> 0 releases hold, unmounts bar, and advances readMark to 11.
  await t.test('C4: 10 posts + #11 arrival Follow ON, #10 -> #4, Chrome wheel order 124 -> 0 releases hold, unmounts bar, and advances readMark to 11', async () => {
    try {
      const posts = makePosts(10, (seq) => (seq === 10 ? { author: 'coordinator', text: 'see #4' } : null))
      const { env, pane, feed } = await openBoard({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
        openFilters: true,
        savedMark: 1,
      })
      await click(req(pane, '[data-seq="10"] [data-seq-ref="4"]'))
      await arrive(env, 1, 'verifier')
      await scrollFeed(pane, bottomOf(feed) - 124)

      await chromeWheelToGap(feed, 0)
      await env.advance(READ_MARK_DELAY_MS)

      assert.deepEqual(
        {
          follow: followOf(pane),
          realGap: realGapOf(feed),
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          mark: markOf(env),
        },
        { follow: 'true', realGap: 0, pillAbsent: true, barAbsent: true, mark: 11 },
        'Follow ON Chrome wheel return to g=0 releases hold, unmounts bar, and advances readMark to 11',
      )
    } finally {
      await teardown()
    }
  })
})

test('State-driven stability: 100 random scroll positions and post arrivals never mount or unmount Resume bar (Latest matches g > 80 on 100/100)', async (t) => {
  const runFuzz = async (followOff, seed) => {
    const getOnResize = installResizeObserverSpy()
    const { env, pane, feed } = await openBoard({
      posts: makePosts(12),
      flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
      openFilters: true,
    })
    if (followOff) await click(req(pane, '[data-board-follow]'))
    const expectedClientHeight = followOff ? 257 : 300
    assert.deepEqual(
      { barShown: !absent(pane, '[data-board-resume-bar]'), clientHeight: feed.clientHeight },
      { barShown: followOff, clientHeight: expectedClientHeight },
      `precondition (followOff=${followOff})`,
    )

    const transitions = watchControlTransitions(pane)
    const rng = mulberry32(seed)
    const boundaryGaps = [0, 20, 24, 25, 50, 79, 80, 81, 82, 83, 120]

    for (let i = 1; i <= 100; i += 1) {
      const roll = rng()
      if (roll < 0.65) {
        const max = bottomOf(feed)
        let targetTop
        if (roll < 0.25) {
          const gap = boundaryGaps[Math.floor(rng() * boundaryGaps.length)]
          targetTop = Math.max(0, max - gap)
        } else {
          targetTop = Math.floor(rng() * (max + 1))
        }
        await scrollFeed(pane, targetTop)
      } else if (roll < 0.9) {
        const count = 1 + Math.floor(rng() * 3)
        await arrive(env, count, i % 2 === 0 ? 'verifier' : 'impl-1')
      } else {
        await act(async () => {
          getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
        })
        await env.tick()
      }

      const gap = realGapOf(feed)
      const expectPill = gap > 80
      const pill = pane.querySelector('[data-jump-latest]')
      const bar = pane.querySelector('[data-board-resume-bar]')
      const posts = pane.querySelectorAll('[data-seq]')
      const lastPost = posts[posts.length - 1]
      const feedRect = feed.getBoundingClientRect()
      const visibleLastRect = clipToRect(lastPost.getBoundingClientRect(), feedRect)
      const barRect = bar ? bar.getBoundingClientRect() : null
      const pillRect = pill ? pill.getBoundingClientRect() : null

      assert.deepEqual(
        {
          barShown: bar !== null,
          pillShown: pill !== null,
          clientHeight: feed.clientHeight,
          barOverlapsPost: barRect ? rectsOverlap(visibleLastRect, barRect) : false,
          pillOverlapsBar: pillRect && barRect ? rectsOverlap(pillRect, barRect) : false,
        },
        {
          barShown: followOff,
          pillShown: expectPill,
          clientHeight: expectedClientHeight,
          barOverlapsPost: false,
          pillOverlapsBar: false,
        },
        `followOff=${followOff} iter ${i}/100 (gap=${gap}, scrollTop=${feed.scrollTop})`,
      )
    }

    const counts = transitions.snapshot()
    assert.deepEqual(
      { barMounts: counts.barMounts, barUnmounts: counts.barUnmounts },
      { barMounts: 0, barUnmounts: 0 },
      `followOff=${followOff}: 0 Resume bar mounts/unmounts across 100 random scroll positions and arrivals`,
    )
    transitions.stop()
  }

  await t.test('Follow OFF: Resume stays mounted on 100/100 random scroll positions and arrivals (0 mounts/unmounts)', async () => {
    try {
      await runFuzz(true, 0x33400501)
    } finally {
      await teardown()
    }
  })

  await t.test('Follow ON (not held): Resume stays unmounted on 100/100 random scroll positions and arrivals (0 mounts/unmounts)', async () => {
    try {
      await runFuzz(false, 0x33400502)
    } finally {
      await teardown()
    }
  })
})

test('Real-gap 80 px threshold on arrival with Follow off: 100 px shows both Latest · 1 new and Resume · 1 new for 10 layout passes; 60 px keeps Resume · 1 new only', async () => {
  // 1. 100 px arrival leaves 100 px out of view (> 80 px) -> Resume · 1 new STAYS docked AND Latest · 1 new shows,
  // with zero transitions across 10 consecutive layout/poll/resize passes.
  {
    const getOnResize = installResizeObserverSpy()
    const { env, pane, feed } = await openBoard({
      posts: makePosts(18),
      flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
      openFilters: true,
    })
    await click(req(pane, '[data-board-follow]'))
    assertDockedOutsideFeed(pane, 'Resume')
    assert.deepEqual(
      {
        realGap: realGapOf(feed),
        clientHeight: feed.clientHeight,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
      },
      { realGap: 0, clientHeight: 257, pillAbsent: true, barAbsent: false },
      'precondition: Follow off at max scroll shows docked Resume below feed',
    )

    const transitions = watchControlTransitions(pane)
    const topBeforeArrival = feed.scrollTop
    await arrive(env, 1, 'verifier')
    assert.deepEqual(
      {
        scrollTopUnchanged: feed.scrollTop === topBeforeArrival,
        realGap: realGapOf(feed),
        clientHeight: feed.clientHeight,
        pillText: textOf(pane.querySelector('[data-jump-latest]')),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        barMounts: transitions.snapshot().barMounts,
        barUnmounts: transitions.snapshot().barUnmounts,
      },
      {
        scrollTopUnchanged: true,
        realGap: 100,
        clientHeight: 257,
        pillText: 'Latest · 1 new',
        resumeText: 'Resume · 1 new',
        barMounts: 0,
        barUnmounts: 0,
      },
      '100 px arrival with Follow off keeps docked Resume · 1 new mounted and shows floating Latest · 1 new',
    )
    assertDockedOutsideFeed(pane, 'Resume · 1 new')

    transitions.reset()
    for (let pass = 1; pass <= 10; pass += 1) {
      await act(async () => {
        getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
      })
      await scrollFeed(pane, feed.scrollTop)
      await env.tick()
      assert.deepEqual(
        {
          realGap: realGapOf(feed),
          clientHeight: feed.clientHeight,
          pillText: textOf(pane.querySelector('[data-jump-latest]')),
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
        },
        { realGap: 100, clientHeight: 257, pillText: 'Latest · 1 new', resumeText: 'Resume · 1 new' },
        `100 px arrival Follow off pass ${pass}/10: stays stable with both controls shown`,
      )
    }
    assert.deepEqual(
      transitions.snapshot(),
      { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
      '100 px arrival Follow off has zero bar/pill transitions across 10 consecutive layout/poll/resize passes',
    )
    transitions.stop()
  }

  await teardown()

  // 2. 60 px arrival leaves 60 px out of view (<= 80 px) -> docked Resume · 1 new below feed, pill hidden.
  {
    const { env, pane, feed } = await openBoard({
      posts: makePosts(18),
      flexLayout: {
        wrapHeight: 300,
        clientWidth: 380,
        dockedBarHeight: 43,
        pillHeight: 28,
        lineHeight: 20,
        bodyHeight: (_el, { seq }) => (seq === 19 ? 20 : 60),
      },
      openFilters: true,
    })
    assert.equal(feed.scrollHeight, 1800, 'precondition: 18 initial posts total 1800 px')
    await click(req(pane, '[data-board-follow]'))
    await arrive(env, 1, 'verifier')
    assert.deepEqual(
      {
        realGap: realGapOf(feed),
        clientHeight: feed.clientHeight,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
      },
      { realGap: 60, clientHeight: 257, pillAbsent: true, barAbsent: false, resumeText: 'Resume · 1 new' },
      '60 px arrival with Follow off leaves 60 px out of view -> docked Resume · 1 new, pill hidden',
    )
    assertDockedOutsideFeed(pane, 'Resume · 1 new')
  }
})

test('Real-gap 80 px threshold on arrival when held after #seq jump (#18 -> #17): 100 px shows both controls for 10 layout passes; 60 px keeps Resume only', async () => {
  const posts = makePosts(18, (seq) => (seq === 18 ? { author: 'coordinator', text: 'see #17' } : null))

  // 1. 100 px arrival while held at end after #18 -> #17 keeps docked Resume · 1 new and shows Latest · 1 new.
  {
    const getOnResize = installResizeObserverSpy()
    const { env, pane, feed } = await openBoard({
      posts,
      flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
      savedMark: 1,
    })
    await click(req(pane, '[data-seq="18"] [data-seq-ref="17"]'))
    assertDockedOutsideFeed(pane, 'Resume')
    // Under Round 5, mounting the bar after #18 -> #17 does not move #17 (topRel stays 100, so realGap is 43 <= 80).
    assert.deepEqual(
      {
        realGap: realGapOf(feed),
        clientHeight: feed.clientHeight,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
      },
      { realGap: 43, clientHeight: 257, pillAbsent: true, barAbsent: false, resumeText: 'Resume' },
      'precondition: held jump #18 -> #17 leaves #17 unmoved (realGap=43) with docked Resume below feed',
    )

    const transitions = watchControlTransitions(pane)
    await arrive(env, 1, 'verifier')
    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.deepEqual(
      {
        realGap: realGapOf(feed),
        clientHeight: feed.clientHeight,
        pillText: textOf(pane.querySelector('[data-jump-latest]')),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        barMounts: transitions.snapshot().barMounts,
        barUnmounts: transitions.snapshot().barUnmounts,
        mark: markOf(env),
      },
      {
        realGap: 143,
        clientHeight: 257,
        pillText: 'Latest · 1 new',
        resumeText: 'Resume · 1 new',
        barMounts: 0,
        barUnmounts: 0,
        mark: 1,
      },
      '100 px arrival while held keeps docked Resume · 1 new, shows floating Latest · 1 new, and keeps mark held',
    )
    assertDockedOutsideFeed(pane, 'Resume · 1 new')

    transitions.reset()
    for (let pass = 1; pass <= 10; pass += 1) {
      await act(async () => {
        getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
      })
      await scrollFeed(pane, feed.scrollTop)
      await env.tick()
      assert.deepEqual(
        {
          realGap: realGapOf(feed),
          clientHeight: feed.clientHeight,
          pillText: textOf(pane.querySelector('[data-jump-latest]')),
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          mark: markOf(env),
        },
        { realGap: 143, clientHeight: 257, pillText: 'Latest · 1 new', resumeText: 'Resume · 1 new', mark: 1 },
        `100 px arrival held pass ${pass}/10: stays stable with both controls shown`,
      )
    }
    assert.deepEqual(
      transitions.snapshot(),
      { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
      '100 px arrival while held has zero bar/pill transitions across 10 consecutive layout/poll/resize passes',
    )
    transitions.stop()
  }

  await teardown()

  // 2. 60 px arrival while held at end (scroll clamped to bottom without input after #18 -> #17) -> docked Resume · 1 new, pill hidden.
  {
    const { env, pane, feed } = await openBoard({
      posts,
      flexLayout: {
        wrapHeight: 300,
        clientWidth: 380,
        dockedBarHeight: 43,
        pillHeight: 28,
        lineHeight: 20,
        bodyHeight: (_el, { seq }) => (seq === 19 ? 20 : 60),
      },
      savedMark: 1,
    })
    await click(req(pane, '[data-seq="18"] [data-seq-ref="17"]'))
    await scrollFeed(pane, bottomOf(feed))
    await arrive(env, 1, 'verifier')
    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.deepEqual(
      {
        realGap: realGapOf(feed),
        clientHeight: feed.clientHeight,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        mark: markOf(env),
      },
      { realGap: 60, clientHeight: 257, pillAbsent: true, barAbsent: false, resumeText: 'Resume · 1 new', mark: 1 },
      '60 px arrival while held at end keeps docked Resume · 1 new, hides pill, and keeps mark held',
    )
    assertDockedOutsideFeed(pane, 'Resume · 1 new')
  }
})

test('Mid-feed citation jump (#28 -> #15) lands at exact main top/center/scrollTop from both live bottom and 200 px up while keeping Resume docked', async () => {
  const posts = makePosts(30, (seq) => (seq === 28 ? { author: 'coordinator', text: 'see #15' } : null))

  const runJump = async (startOffsetUp) => {
    const { env, pane, feed } = await openBoard({
      posts,
      flexLayout: { wrapHeight: 1027, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
      savedMark: 1,
    })
    const siv = installCenterScrollIntoView()
    try {
      if (startOffsetUp > 0) await scrollFeed(pane, bottomOf(feed) - startOffsetUp)
      const citePostRect = req(pane, '[data-seq="28"]').getBoundingClientRect()
      const feedRectBefore = feed.getBoundingClientRect()
      assert.equal(
        citePostRect.top >= feedRectBefore.top && citePostRect.bottom <= feedRectBefore.bottom,
        true,
        `startOffsetUp=${startOffsetUp}: #28 is fully visible before clicking citation`,
      )
      const cite = req(pane, '[data-seq="28"] [data-seq-ref="15"]')
      cite.focus()
      await click(cite)
      if (siv.moved()) await scrollFeed(pane, feed.scrollTop)
      await env.tick()
      await env.advance(2 * READ_MARK_DELAY_MS)

      assertDockedOutsideFeed(pane, 'Resume')
      const targetRect = req(pane, '[data-seq="15"]').getBoundingClientRect()
      const feedRect = feed.getBoundingClientRect()
      return {
        topRel: targetRect.top - feedRect.top,
        centerY: targetRect.top - feedRect.top + targetRect.height / 2,
        scrollTop: feed.scrollTop,
        clientHeight: feed.clientHeight,
        mark: markOf(env),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
      }
    } finally {
      siv.restore()
      await teardown()
    }
  }

  const fromBottom = await runJump(0)
  const from200Up = await runJump(200)

  assert.deepEqual(
    from200Up,
    {
      topRel: 463.5,
      centerY: 513.5,
      scrollTop: 1036.5,
      clientHeight: 984,
      mark: 1,
      pillAbsent: false,
      barAbsent: false,
    },
    'mid-feed jump from 200 px up lands at exact main top/center/scrollTop with both Latest and docked Resume shown',
  )
  assert.deepEqual(
    fromBottom,
    from200Up,
    'mid-feed jump from live bottom lands at the exact same top (463.5), center (513.5), and scrollTop (1036.5) as from 200 px up',
  )
})

test('State-driven Follow off / Resume transitions: keeps end at g=0 at bottom, keeps scrollTop away from end, and never unmounts bar on arrivals', async () => {
  const { env, pane, feed } = await openBoard({
    posts: makePosts(18),
    flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
    openFilters: true,
    savedMark: 1,
  })

  // 1. Turning Follow OFF at max scroll mounts bar below feed and keeps g=0 with post #18 fully above bar.
  assert.deepEqual(
    { g: realGapOf(feed), clientHeight: feed.clientHeight },
    { g: 0, clientHeight: 300 },
    'precondition: Follow ON at max scroll occupies full 300 px viewport',
  )
  await click(req(pane, '[data-board-follow]'))
  assertDockedOutsideFeed(pane, 'Resume')
  const lastPostRect = req(pane, '[data-seq="18"]').getBoundingClientRect()
  const feedRectAfterMount = feed.getBoundingClientRect()
  const barRectAfterMount = req(pane, '[data-board-resume-bar]').getBoundingClientRect()
  assert.deepEqual(
    {
      clientHeight: feed.clientHeight,
      atEnd: Math.abs(realGapOf(feed)) <= 1,
      lastPostAboveBar: lastPostRect.bottom <= feedRectAfterMount.bottom && !rectsOverlap(lastPostRect, barRectAfterMount),
    },
    { clientHeight: 257, atEnd: true, lastPostAboveBar: true },
    'turning Follow OFF at end keeps g=0 and never covers last post text',
  )

  // Clicking docked Resume unmounts bar and keeps g=0.
  await click(req(pane, '[data-board-resume]'))
  assert.deepEqual(
    {
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      clientHeight: feed.clientHeight,
      atEnd: Math.abs(realGapOf(feed)) <= 1,
    },
    { barAbsent: true, clientHeight: 300, atEnd: true },
    'clicking docked Resume unmounts bar and keeps g=0',
  )

  // 2. Turning Follow OFF while scrolled away keeps scrollTop unchanged (feed simply loses bar height at bottom).
  await scrollFeed(pane, 1000)
  await click(req(pane, '[data-board-follow]'))
  assert.deepEqual(
    {
      scrollTop: feed.scrollTop,
      clientHeight: feed.clientHeight,
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      pillAbsent: absent(pane, '[data-jump-latest]'),
    },
    { scrollTop: 1000, clientHeight: 257, barAbsent: false, pillAbsent: false },
    'turning Follow OFF while away keeps scrollTop=1000 and shows both docked Resume and floating Latest',
  )
  assertDockedOutsideFeed(pane, 'Resume')

  // Arrival while away keeps bar mounted, keeps scrollTop=1000, increments count on both controls, and keeps mark=1.
  await arrive(env, 1, 'verifier')
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      scrollTop: feed.scrollTop,
      clientHeight: feed.clientHeight,
      pillText: textOf(pane.querySelector('[data-jump-latest]')),
      resumeText: textOf(pane.querySelector('[data-board-resume]')),
      mark: markOf(env),
    },
    { scrollTop: 1000, clientHeight: 257, pillText: 'Latest · 1 new', resumeText: 'Resume · 1 new', mark: 1 },
    'arrival while away keeps scrollTop, shows 1 new on both controls, and keeps mark=1',
  )

  // 3. 100 px arrival at max scroll with Follow OFF keeps bar mounted, leaves scrollTop unchanged, and never clears count or advances mark.
  await scrollFeed(pane, bottomOf(feed))
  assertDockedOutsideFeed(pane, 'Resume')
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 19, 'precondition: dwell at max scroll settles readMark at #19 before #20 arrives')
  const topBeforeArrival = feed.scrollTop
  await arrive(env, 1, 'verifier')
  await act(async () => {
    feed.dispatchEvent(new window.Event('scroll'))
  })
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      scrollTop: feed.scrollTop,
      clientHeight: feed.clientHeight,
      realGap: realGapOf(feed),
      pillText: textOf(pane.querySelector('[data-jump-latest]')),
      resumeText: textOf(pane.querySelector('[data-board-resume]')),
      mark: markOf(env),
    },
    {
      scrollTop: topBeforeArrival,
      clientHeight: 257,
      realGap: 100,
      pillText: 'Latest · 1 new',
      resumeText: 'Resume · 1 new',
      mark: 19,
    },
    '100 px arrival at max scroll keeps Resume mounted, scrollTop unchanged, and never advances readMark past #19',
  )
})

test('Invariant 1 (no oscillation): fractional bar height (42.75 px) and scrollbar-induced line wrap settle cleanly with zero oscillation', async (t) => {
  // 1a. Fractional bar height 42.75 px with rounded clientHeight (Math.round(300 - 42.75) = 257).
  await t.test('fractional bar height 42.75 px with rounded clientHeight never toggles bar across 80 / 81 px', async () => {
    try {
      const getOnResize = installResizeObserverSpy()
      const { env, pane, feed } = await openBoard({
        posts: makePosts(18),
        flexLayout: {
          wrapHeight: 300,
          clientWidth: 380,
          dockedBarHeight: 42.75,
          pillHeight: 28,
          postHeight: 100,
          roundClientHeight: true,
        },
        openFilters: true,
      })
      await click(req(pane, '[data-board-follow]'))
      const transitions = watchControlTransitions(pane)

      await scrollFeed(pane, bottomOf(feed) - 80)
      assert.deepEqual(
        { clientHeight: feed.clientHeight, realGap: realGapOf(feed), pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
        { clientHeight: 257, realGap: 80, pillAbsent: true, barAbsent: false },
        'fractional bar height 42.75 px at g=80 hides Latest and keeps Resume docked',
      )

      transitions.reset()
      for (let i = 0; i < 3; i += 1) {
        await scrollFeed(pane, feed.scrollTop)
        await act(async () => {
          getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
        })
        await env.tick()
      }
      assert.deepEqual(
        transitions.snapshot(),
        { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
        'zero bar/pill transitions across subsequent scroll/resize/poll passes',
      )
      transitions.stop()
    } finally {
      await teardown()
    }
  })

  // 1b. Fractional bar height 42.75 px with integer-truncated scrollTop (realGap = 80.75 > 80 -> both controls stay stable with zero oscillation).
  await t.test('fractional bar height 42.75 px with truncated scrollTop (g=80.75) stays stable with zero oscillation', async () => {
    try {
      const getOnResize = installResizeObserverSpy()
      const { env, pane, feed } = await openBoard({
        posts: makePosts(18),
        flexLayout: {
          wrapHeight: 300,
          clientWidth: 380,
          dockedBarHeight: 42.75,
          pillHeight: 28,
          postHeight: 100,
          roundScrollTop: true,
        },
        openFilters: true,
      })
      await click(req(pane, '[data-board-follow]'))
      const transitions = watchControlTransitions(pane)

      // maxTop = 1800 - 257.25 = 1542.75; setting scrollTop = 1462.75 floors to 1462 -> realGap = 80.75 > 80.
      await scrollFeed(pane, bottomOf(feed) - 80)
      assert.deepEqual(
        {
          realGap: realGapOf(feed),
          pillShown: !absent(pane, '[data-jump-latest]'),
          barShown: !absent(pane, '[data-board-resume-bar]'),
          barMounts: transitions.snapshot().barMounts,
          barUnmounts: transitions.snapshot().barUnmounts,
        },
        { realGap: 80.75, pillShown: true, barShown: true, barMounts: 0, barUnmounts: 0 },
        'subpixel scrollTop truncation (g=80.75 > 80) keeps Resume docked and shows Latest with 0 bar mounts/unmounts',
      )
      assertDockedOutsideFeed(pane, 'Resume')

      transitions.reset()
      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
        })
        await env.tick()
      }
      assert.deepEqual(
        transitions.snapshot(),
        { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
        'truncated fractional scrollTop stays completely stable on follow-up resize and poll',
      )
      transitions.stop()
    } finally {
      await teardown()
    }
  })

  // 1c. Scrollbar appearing when the bar mounts below feed narrows width and wraps extra lines.
  await t.test('scrollbar appearing on mount wrapping extra lines settles in <= 1 extra pass with g=0', async () => {
    try {
      const getOnResize = installResizeObserverSpy()
      const { env, pane, feed } = await openBoard({
        posts: makePosts(3),
        flexLayout: {
          wrapHeight: 300,
          clientWidth: 380,
          dockedBarHeight: 43,
          pillHeight: 28,
          postHeight: 98,
          scrollbarWidth: 15,
          scrollbarWrapDelta: 91,
        },
        openFilters: true,
      })
      assert.deepEqual(
        { scrollHeight: feed.scrollHeight, clientHeight: feed.clientHeight, clientWidth: feed.clientWidth },
        { scrollHeight: 294, clientHeight: 300, clientWidth: 380 },
        'precondition: 3 posts fit without scrollbar before Follow is turned off',
      )

      const prevSize = { width: feed.clientWidth, height: feed.clientHeight }
      const transitions = watchControlTransitions(pane)
      await click(req(pane, '[data-board-follow]'))
      const extraPasses = await settleResizePasses(feed, getOnResize, prevSize)
      const counts = transitions.snapshot()
      assert.deepEqual(
        {
          scrollHeight: feed.scrollHeight,
          clientHeight: feed.clientHeight,
          clientWidth: feed.clientWidth,
          atEnd: Math.abs(realGapOf(feed)) <= 1,
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          settledWithinOnePass: extraPasses <= 1,
          barMounts: counts.barMounts,
          barUnmounts: counts.barUnmounts,
          pillMounts: counts.pillMounts,
        },
        {
          scrollHeight: 385,
          clientHeight: 257,
          clientWidth: 365,
          atEnd: true,
          pillAbsent: true,
          barAbsent: false,
          settledWithinOnePass: true,
          barMounts: 1,
          barUnmounts: 0,
          pillMounts: 0,
        },
        'docking Resume below feed causes scrollbar + rewrap, stays at g=0, and settles in <= 1 extra pass',
      )
      assertDockedOutsideFeed(pane, 'Resume')

      transitions.reset()
      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
        })
        await env.tick()
      }
      assert.deepEqual(
        transitions.snapshot(),
        { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
        'zero bar/pill transitions across subsequent resize and poll passes',
      )
      transitions.stop()
    } finally {
      await teardown()
    }
  })
})

test('Invariant 2 (end stays in view): Follow off scrolled into 24 px end zone (20 px) clears newCount and advances readMark while Resume stays docked', async () => {
  const { env, pane, feed } = await openBoard({
    posts: makePosts(12),
    flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
    openFilters: true,
    savedMark: 1,
  })
  await scrollFeed(pane, 200)
  await click(req(pane, '[data-board-follow]'))
  await arrive(env, 1, 'verifier')
  assert.deepEqual(
    {
      pillText: textOf(pane.querySelector('[data-jump-latest]')),
      resumeText: textOf(pane.querySelector('[data-board-resume]')),
      clientHeight: feed.clientHeight,
      mark: markOf(env),
    },
    { pillText: 'Latest · 1 new', resumeText: 'Resume · 1 new', clientHeight: 257, mark: 1 },
    'precondition: away with Follow off shows both Latest · 1 new and Resume · 1 new and keeps mark at 1',
  )

  const transitions = watchControlTransitions(pane)
  await scrollFeed(pane, bottomOf(feed) - 20)
  assert.deepEqual(
    {
      follow: followOf(pane),
      clientHeight: feed.clientHeight,
      realGap: realGapOf(feed),
      within24: realGapOf(feed) <= 24,
      pillAbsent: absent(pane, '[data-jump-latest]'),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      resumeText: textOf(pane.querySelector('[data-board-resume]')),
      barMounts: transitions.snapshot().barMounts,
      barUnmounts: transitions.snapshot().barUnmounts,
    },
    {
      follow: 'false',
      clientHeight: 257,
      realGap: 20,
      within24: true,
      pillAbsent: true,
      barAbsent: false,
      resumeText: 'Resume',
      barMounts: 0,
      barUnmounts: 0,
    },
    'scrolling to 20 px from end with Follow off hides Latest, clears count on docked Resume, and keeps g=20 <= 24',
  )
  assertDockedOutsideFeed(pane, 'Resume')
  transitions.stop()

  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 13, 'visit becomes live at 20 px from end so readMark advances to 13 after dwell')
})

test('Invariant 4 (jump visibility): focused post #10 stays fully inside [feed.top, feed.bottom] when docked bar mounts below feed after #1 -> #10 jump', async () => {
  const posts = makePosts(11, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #10' } : null))
  const { pane, feed } = await openBoard({
    posts,
    flexLayout: {
      wrapHeight: 300,
      clientWidth: 380,
      dockedBarHeight: 43,
      pillHeight: 28,
      lineHeight: 50,
      bodyHeight: (_el, { seq }) => (seq === 11 ? 10 : 200),
    },
  })
  const siv = installCenterScrollIntoView()
  try {
    await scrollFeed(pane, 0)
    assert.deepEqual(
      { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
      { pillAbsent: false, barAbsent: true },
      'precondition: scrolled to top with Follow ON, dock unmounted and floating pill visible',
    )

    const cite = req(pane, '[data-seq="1"] [data-seq-ref="10"]')
    cite.focus()
    await click(cite)
    if (siv.moved()) await scrollFeed(pane, feed.scrollTop)

    assertDockedOutsideFeed(pane, 'Resume')
    const targetRect = req(pane, '[data-seq="10"]').getBoundingClientRect()
    const feedRect = feed.getBoundingClientRect()
    const barRect = req(pane, '[data-board-resume-bar]').getBoundingClientRect()
    assert.deepEqual(
      {
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        fullyVisibleTop: targetRect.top >= feedRect.top,
        fullyVisibleBottom: targetRect.bottom <= feedRect.bottom,
        overlapsBar: rectsOverlap(targetRect, barRect),
        feedBottom: feedRect.bottom,
        barTop: barRect.top,
      },
      {
        pillAbsent: true,
        barAbsent: false,
        fullyVisibleTop: true,
        fullyVisibleBottom: true,
        overlapsBar: false,
        feedBottom: 257,
        barTop: 257,
      },
      'focused post #10 remains completely inside [feed.top, feed.bottom] with bar docked below feed at y=257',
    )
  } finally {
    siv.restore()
  }
})

test('Invariant 5 (programmatic scrolls are not reading): deferred programmatic scrolls after jump, resize, or clip-only dock adjustment never release hold or move readMark', async (t) => {
  await t.test('deferred scroll at writtenTop after jump + viewport grow with wheel armed never releases hold or clears newCount', async () => {
    const getOnResize = installResizeObserverSpy()
    const posts = makePosts(15, (seq) => (seq === 15 ? { author: 'coordinator', text: 'see #11' } : null))
    const { env, pane, feed, flex } = await openBoard({
      posts,
      flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
      savedMark: 1,
    })
    const siv = installCenterScrollIntoView()
    try {
      await click(req(pane, '[data-seq="15"] [data-seq-ref="11"]'))
      const writtenScrollTop = feed.scrollTop
      await arrive(env, 1, 'verifier')
      assert.deepEqual(
        {
          pillText: textOf(pane.querySelector('[data-jump-latest]')),
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          mark: markOf(env),
        },
        { pillText: 'Latest · 1 new', resumeText: 'Resume · 1 new', mark: 1 },
        'precondition: held jump with 1 arrival keeps mark at 1 and shows both controls with 1 new',
      )

      await act(async () => {
        const WheelCtor = window.WheelEvent ?? window.Event
        feed.dispatchEvent(new WheelCtor('wheel', { bubbles: true }))
      })
      flex.setWrapHeight(723)
      await act(async () => {
        getOnResize()?.([{ target: feed, contentRect: { width: 380, height: 680 } }])
      })
      assert.equal(feed.scrollTop, writtenScrollTop, 'scrollTop still equals programmatic writtenTop')

      await act(async () => {
        feed.dispatchEvent(new window.Event('scroll'))
      })
      await env.advance(2 * READ_MARK_DELAY_MS)

      assertDockedOutsideFeed(pane, 'Resume · 1 new')
      assert.deepEqual(
        {
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          mark: markOf(env),
        },
        { pillAbsent: true, barAbsent: false, resumeText: 'Resume · 1 new', mark: 1 },
        'deferred programmatic scroll at writtenTop never releases hold, clears newCount, or advances readMark',
      )
    } finally {
      siv.restore()
      await teardown()
    }
  })

  await t.test('deferred scroll after clip-only jump scroll (#1 -> #10) with wheel armed never releases hold or advances readMark', async () => {
    const posts = makePosts(11, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #10' } : null))
    const { env, pane, feed } = await openBoard({
      posts,
      flexLayout: {
        wrapHeight: 300,
        clientWidth: 380,
        dockedBarHeight: 43,
        pillHeight: 28,
        lineHeight: 50,
        bodyHeight: (_el, { seq }) => (seq === 11 ? 10 : 200),
      },
      savedMark: 1,
    })
    const siv = installCenterScrollIntoView()
    try {
      await scrollFeed(pane, 0)
      await click(req(pane, '[data-seq="1"] [data-seq-ref="10"]'))
      await act(async () => {
        const WheelCtor = window.WheelEvent ?? window.Event
        feed.dispatchEvent(new WheelCtor('wheel', { bubbles: true }))
      })
      await act(async () => {
        feed.dispatchEvent(new window.Event('scroll'))
      })
      await env.advance(2 * READ_MARK_DELAY_MS)

      assertDockedOutsideFeed(pane, 'Resume')
      assert.deepEqual(
        { barAbsent: absent(pane, '[data-board-resume-bar]'), mark: markOf(env) },
        { barAbsent: false, mark: 1 },
        'deferred scroll at clip-only jump writtenTop never releases hold or advances readMark',
      )
    } finally {
      siv.restore()
      await teardown()
    }
  })
})

test('Invariant 6 (focus handoff): focus stays on mounted Resume across arrivals and transfers whenever a focused control actually unmounts', async (t) => {
  const focusedControlOf = () => {
    const active = document.activeElement
    if (active?.hasAttribute?.('data-jump-latest')) return 'latest'
    if (active?.hasAttribute?.('data-board-resume')) return 'resume'
    return active?.tagName ?? null
  }

  // 1. Focused Resume stays mounted on 100 px and 200 px poll arrivals -> focus STAYS on Resume (not stolen by Latest).
  await t.test('focused Resume stays focused on 100 px and 200 px poll arrivals because Resume never unmounts', async () => {
    try {
      const { env, pane, feed } = await openBoard({
        posts: makePosts(18),
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 },
        openFilters: true,
      })
      await click(req(pane, '[data-board-follow]'))
      assertDockedOutsideFeed(pane, 'Resume')
      req(pane, '[data-board-resume]').focus()
      assert.equal(focusedControlOf(), 'resume', 'precondition: docked Resume has focus before poll arrivals')

      await arrive(env, 1, 'verifier')
      assert.deepEqual(
        {
          clientHeight: feed.clientHeight,
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          focused: focusedControlOf(),
        },
        { clientHeight: 257, pillAbsent: false, barAbsent: false, focused: 'resume' },
        '100 px arrival keeps Resume mounted and keeps focus on Resume',
      )

      await arrive(env, 2, 'verifier')
      assert.deepEqual(
        {
          clientHeight: feed.clientHeight,
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          focused: focusedControlOf(),
        },
        { clientHeight: 257, pillAbsent: false, barAbsent: false, focused: 'resume' },
        '200 px arrival keeps Resume mounted and keeps focus on Resume',
      )
    } finally {
      await teardown()
    }
  })

  // 2. Focused Latest -> hides at <= 80 px while Resume is present -> focus moves cleanly to Resume.
  await t.test('focused Latest hiding at <= 80 px while Resume is present transfers focus to Resume', async () => {
    try {
      const { env, pane, feed, flex } = await openBoard({
        posts: makePosts(18),
        flexLayout: {
          wrapHeight: 300,
          clientWidth: 380,
          dockedBarHeight: 43,
          pillHeight: 28,
          lineHeight: 20,
          bodyHeight: (_el, { seq }) => (seq === 19 ? 0 : 60),
        },
        openFilters: true,
      })
      await click(req(pane, '[data-board-follow]'))
      await scrollFeed(pane, bottomOf(feed) - 200)
      req(pane, '[data-jump-latest]').focus()
      assert.deepEqual(
        { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]'), focused: focusedControlOf() },
        { pillAbsent: false, barAbsent: false, focused: 'latest' },
        'precondition: floating Latest has focus 200 px from end while Resume is docked',
      )

      // Viewport grows and next poll drops real gap to <= 80 px, unmounting Latest while Resume stays mounted.
      flex.setWrapHeight(500)
      await arrive(env, 1, 'verifier')
      assertDockedOutsideFeed(pane, 'Resume · 1 new')
      assert.deepEqual(
        {
          clientHeight: feed.clientHeight,
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          focused: focusedControlOf(),
        },
        { clientHeight: 457, pillAbsent: true, barAbsent: false, focused: 'resume' },
        'unmounting focused Latest while Resume stays present moves focus to Resume',
      )
    } finally {
      await teardown()
    }
  })

  // 3. Focused Resume -> unmounts while Latest stays present (pending jump defers bar while Follow ON) -> focus moves to Latest.
  await t.test('focused Resume unmounting while Latest is present transfers focus to Latest rather than BODY', async () => {
    let releasePage = null
    try {
      const posts = makePosts(18, (seq) =>
        seq === 18
          ? { author: 'coordinator', text: 'see #10' }
          : seq === 10
            ? { author: 'coordinator', text: 'see #1' }
            : null,
      )
      installFlexLayout({ wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100 })
      const env = await setup({ language: 'en', swarms: [{ id: 'sw1', title: 'Ship', members: ROSTER, posts }] })
      openedEnvs.push(env)
      const origDetail = env.backend.detail.bind(env.backend)
      env.backend.detail = (swarm, query) => {
        const res = origDetail(swarm, query)
        if (!res.unchanged && res.mode === 'full' && res.messages.length > 15) {
          return { ...res, messages: res.messages.slice(-15), has_more: true }
        }
        return res
      }
      const pane = await openPane(env)
      await click(button(pane, /Ship/))
      await env.tick()
      await click(req(pane, '[data-tab="board"]'))

      // Jump #18 -> #10: Follow ON, held at #10 (> 80 px from end), so both Resume and Latest are shown.
      await click(req(pane, '[data-seq="18"] [data-seq-ref="10"]'))
      req(pane, '[data-board-resume]').focus()
      assert.deepEqual(
        {
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          focused: focusedControlOf(),
        },
        { pillAbsent: false, barAbsent: false, focused: 'resume' },
        'precondition: held at #10 with Follow ON shows both controls and Resume has focus',
      )

      // Pause history paging for #1 so the jump stays pending (jumpDeferred unmounts Resume while Latest stays mounted).
      const origHandle = env.backend.handle.bind(env.backend)
      env.backend.handle = async (requestPath, opts) => {
        if (requestPath.includes('before_seq=')) {
          await new Promise((resolve) => {
            releasePage = resolve
          })
        }
        return origHandle(requestPath, opts)
      }
      await act(async () => {
        req(pane, '[data-seq="10"] [data-seq-ref="1"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      })

      assert.deepEqual(
        {
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          focused: focusedControlOf(),
        },
        { pillAbsent: false, barAbsent: true, focused: 'latest' },
        'unmounting focused Resume while floating Latest stays present transfers focus to Latest',
      )
    } finally {
      releasePage?.()
      await settle()
      await teardown()
    }
  })
})
