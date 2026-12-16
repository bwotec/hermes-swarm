// Board jump, late-fold, and pending-navigation regressions:
// 1. A resize clamp after a citation jump keeps the held reading mark, docked Resume bar, and count.
// 2. Late folds settling after a backward jump keep the focused post (and its Show more) fully in view.
// 3. A pending jump waiting for an older page keeps a one-click way back that cancels the landing.
// 4. All three paths add zero extra REST or gateway requests once settled.
// Never pass a DOM node, document, or window to any assert.* call.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  act,
  button,
  click,
  fakeFeedLayout,
  member,
  openPane,
  scrollFeed,
  settle,
  setup,
  textOf,
} from './harness.mjs'
import {
  READ_MARK_DELAY_MS,
  assertLanded,
  assertNotice,
  holdMessages,
  httpErr,
  jumpNotice,
  readerScrollFeed,
  req,
  shownSeqs,
  teardown as seqJumpTeardown,
} from './seq-jump.mjs'

const SWARM_ID = 'sw-356'
const SWARM_TITLE = 'Near-fit thread'
const MARK_KEY = `readMark.${SWARM_ID}`

const ROSTER = [
  member('coordinator', { role: 'coordinator' }),
  member('builder'),
  member('checker', { role: 'verifier' }),
]

const STALL = {
  stalled: true,
  reason: 'no_activity',
  idle_seconds: 900,
  threshold_seconds: 600,
  last_activity_at: 1,
}

const FIVE_LINE_POST = 'Verification sweep completed across all checks.\nDetail A\nDetail B\nDetail C\nSummary'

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
  await seqJumpTeardown()
  for (const env of openedEnvs.splice(0).reverse()) env.unload()
}

afterEach(teardown)

const bottomOf = (feed) => Math.max(0, feed.scrollHeight - feed.clientHeight)
const realGapOf = (feed) => feed.scrollHeight - feed.scrollTop - feed.clientHeight
const markOf = (env) => env.ctx.storage.get(MARK_KEY, null)
const rectsOverlap = (a, b) => a.top < b.bottom && b.top < a.bottom

const makeThreadPosts = (count, custom = null) =>
  Array.from({ length: count }, (_, i) => {
    const seq = i + 1
    return custom?.(seq) ?? { author: seq % 2 === 1 ? 'coordinator' : 'builder', text: `note ${seq}` }
  })

function parseCssPx(raw) {
  if (!raw) return 0
  const text = String(raw).trim()
  const value = parseFloat(text)
  if (!Number.isFinite(value)) return 0
  return text.endsWith('rem') ? value * 16 : value
}

// Copied pattern from board-latest.test.mjs:103-120.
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

// Flex layout layered on fakeFeedLayout (adapted from board-latest.test.mjs:178-419), with dynamic
// wrapHeight and clientWidth updates for resize clamp and width-reflow tests.
function installFlexLayout({
  wrapHeight = 300,
  clientWidth = 380,
  dockedBarHeight = 43,
  pillHeight = 28,
  postHeight = 100,
  lineHeight,
  bodyHeight,
  scrollbarWidth = 0,
  foldButtonHeight = 0,
  fast = false,
} = {}) {
  restoreFlex?.()
  let currentWrapHeight = wrapHeight
  let currentClientWidth = clientWidth
  let checkingScrollbar = false
  const baseHandle = fakeFeedLayout({ clientHeight: wrapHeight, clientWidth, postHeight, lineHeight, bodyHeight, fast })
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

  const feedClientHeight = (feed) => currentWrapHeight - (dockedBarFor(feed) ? dockedBarHeight : 0)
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
  const feedScrollHeight = (feed) => (orig.scrollHeight?.get?.call(feed) ?? 0) + foldExtraTotal(feed)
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
      if (isFeed(this)) return hasScrollbar(this) ? currentClientWidth - scrollbarWidth : currentClientWidth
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
      if (isBar(this) || isResumeBtn(this)) return dockedBarHeight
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
      tops.set(this, Math.min(feedMaxTop(this), Math.max(0, Number(value) || 0)))
    },
  })

  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (isFeed(this)) {
      const h = feedClientHeight(this)
      const w = hasScrollbar(this) ? currentClientWidth - scrollbarWidth : currentClientWidth
      return { top: 0, bottom: h, left: 0, right: w, width: w, height: h, x: 0, y: 0 }
    }
    if (isBar(this) || isResumeBtn(this)) {
      const top = currentWrapHeight - dockedBarHeight
      return {
        top,
        bottom: currentWrapHeight,
        left: 0,
        right: currentClientWidth,
        width: currentClientWidth,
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
      return { top, bottom, left: 0, right: currentClientWidth, width: currentClientWidth, height: pillHeight, x: 0, y: top }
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
    setClientWidth(next) {
      currentClientWidth = next
      baseHandle.setWidth(next)
    },
  }
}

// Copied pattern from board-latest.test.mjs:502-519.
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

async function openThread({
  posts,
  members = ROSTER,
  stall = null,
  flexLayout = { wrapHeight: 570, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 70 },
  savedMark = 1,
  startTab = 'board',
  openFilters = false,
} = {}) {
  const flex = installFlexLayout(flexLayout)
  const swarm = { id: SWARM_ID, title: SWARM_TITLE, members, posts, ...(stall ? { stall } : {}) }
  const env = await setup({ language: 'en', swarms: [swarm] })
  openedEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, new RegExp(SWARM_TITLE)))
  await env.tick()
  if (savedMark !== null) env.ctx.storage.set(MARK_KEY, savedMark)
  if (startTab === 'board') {
    await click(req(pane, '[data-tab="board"]'))
    if (openFilters) await click(req(pane, '[data-board-filter-toggle]'))
  }
  return { env, pane, feed: startTab === 'board' ? req(pane, '[data-board-feed]') : null, flex }
}

async function arrive(env, count = 1, author = 'checker') {
  env.backend.addPosts(SWARM_ID, count, author)
  await env.tick()
}

async function pointerDownOnPostText(pane, seq) {
  const body = req(pane, `[data-seq="${seq}"] [data-post-body]`)
  const PointerCtor = window.PointerEvent ?? window.MouseEvent
  await act(async () => {
    body.dispatchEvent(new PointerCtor('pointerdown', { bubbles: true }))
  })
}

async function wheelTo(feed, targetTop, deltaY) {
  // Real Chrome order: scrollTop updates, wheel fires, then queued scroll event fires.
  await act(async () => {
    feed.scrollTop = targetTop
    const WheelCtor = window.WheelEvent ?? window.Event
    feed.dispatchEvent(new WheelCtor('wheel', { bubbles: true, deltaY }))
  })
  await act(async () => {
    feed.dispatchEvent(new window.Event('scroll'))
  })
}

// Copied pattern from seq-jump-hold.test.mjs:180-186.
async function citeWithHeldPage(pane, env, fromSeq = 230, toSeq = 3) {
  env.ctx.storage.set(MARK_KEY, 1)
  const ctrl = holdMessages(env)
  await click(req(pane, `[data-seq="${fromSeq}"] [data-seq-ref="${toSeq}"]`))
  ctrl.hold = false
  return ctrl
}

// ── 1. Path 1: resize clamp after citation jump ──────────────────────────────────────────────────

test('Path 1 (resize): near-fit #1 -> #7 jump + #8 + pointerdown on #7 + grow clamp keeps mark 1, Resume · 1 new, Latest absent', async () => {
  const getOnResize = installResizeObserverSpy()
  const posts = makeThreadPosts(7, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #7' } : null))
  const { env, pane, feed, flex } = await openThread({ posts })
  const siv = installCenterScrollIntoView()
  try {
    assert.deepEqual(
      { scrollHeight: feed.scrollHeight, clientHeight: feed.clientHeight, scrollTop: feed.scrollTop },
      { scrollHeight: 560, clientHeight: 570, scrollTop: 0 },
      'precondition: 7 * 70 px posts + unread divider fit cleanly before docked bar mounts',
    )

    await click(req(pane, '[data-seq="1"] [data-seq-ref="7"]'))
    await scrollFeed(pane, feed.scrollTop) // consume deferred scroll at clamped dock offset 33
    assert.deepEqual(
      { clientHeight: feed.clientHeight, scrollTop: feed.scrollTop, barAbsent: absent(pane, '[data-board-resume-bar]') },
      { clientHeight: 527, scrollTop: 33, barAbsent: false },
      'precondition: jump mounts 43 px bar and moves scrollTop to 33 to keep #7 visible',
    )

    await arrive(env, 1)
    await pointerDownOnPostText(pane, 7)
    await env.advance(READ_MARK_DELAY_MS)
    assert.deepEqual(
      {
        scrollTop: feed.scrollTop,
        realGap: realGapOf(feed),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      },
      { scrollTop: 33, realGap: 70, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'precondition: after #8 arrival, pointerdown on #7 without scroll, and dwell, hold and count persist',
    )

    // Grow feed so scrollTop clamps 33 -> 0 and Chrome fires scroll at clamped top followed by ResizeObserver.
    flex.setWrapHeight(700)
    await act(async () => {
      feed.dispatchEvent(new window.Event('scroll'))
    })
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
    })
    await env.advance(2 * READ_MARK_DELAY_MS)

    assert.deepEqual(
      {
        scrollTop: feed.scrollTop,
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      },
      { scrollTop: 0, barAbsent: false, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'grow-resize clamp keeps mark 1, Resume · 1 new, and Latest absent across two dwells',
    )
  } finally {
    siv.restore()
  }
})

test('Path 1 (resize): Overview Stall link to newest post + #8 + pointerdown + grow clamp keeps mark 1, Resume · 1 new, Latest absent', async () => {
  const getOnResize = installResizeObserverSpy()
  const { env, pane, flex } = await openThread({
    posts: makeThreadPosts(7),
    stall: STALL,
    startTab: 'overview',
    openFilters: false,
  })
  const siv = installCenterScrollIntoView()
  try {
    await click(req(pane, '[data-stall-pill]'))
    const feed = req(pane, '[data-board-feed]')
    await scrollFeed(pane, feed.scrollTop)
    assert.deepEqual(
      { clientHeight: feed.clientHeight, scrollTop: feed.scrollTop, focused: req(pane, '[data-seq="7"]').getAttribute('data-focused') },
      { clientHeight: 527, scrollTop: 33, focused: 'true' },
      'precondition: Overview Stall link lands on #7 with docked bar at scrollTop=33',
    )

    await arrive(env, 1)
    await pointerDownOnPostText(pane, 7)
    await env.advance(READ_MARK_DELAY_MS)
    assert.deepEqual(
      { resumeText: textOf(pane.querySelector('[data-board-resume]')), pillAbsent: absent(pane, '[data-jump-latest]'), mark: markOf(env) },
      { resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'precondition: held at mark 1 with Resume · 1 new before resize',
    )

    flex.setWrapHeight(700)
    await act(async () => {
      feed.dispatchEvent(new window.Event('scroll'))
    })
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
    })
    await env.advance(2 * READ_MARK_DELAY_MS)

    assert.deepEqual(
      {
        scrollTop: feed.scrollTop,
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      },
      { scrollTop: 0, barAbsent: false, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'Stall link jump keeps mark 1, Resume · 1 new, and Latest absent after grow-resize clamp',
    )
  } finally {
    siv.restore()
  }
})

test('Path 1 (resize): -10 wheel away after #1 -> #7 jump + #8 before grow clamp keeps mark 1, Resume · 1 new, Latest absent', async () => {
  const getOnResize = installResizeObserverSpy()
  const posts = makeThreadPosts(7, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #7' } : null))
  const { env, pane, feed, flex } = await openThread({ posts })
  const siv = installCenterScrollIntoView()
  try {
    await click(req(pane, '[data-seq="1"] [data-seq-ref="7"]'))
    await scrollFeed(pane, feed.scrollTop)
    await arrive(env, 1)

    await wheelTo(feed, feed.scrollTop - 10, -10)
    await env.advance(READ_MARK_DELAY_MS)
    assert.deepEqual(
      {
        scrollTop: feed.scrollTop,
        realGap: realGapOf(feed),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      },
      { scrollTop: 23, realGap: 80, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'precondition: -10 wheel away moves scrollTop 33 -> 23 while staying held at mark 1',
    )

    flex.setWrapHeight(700)
    await act(async () => {
      feed.dispatchEvent(new window.Event('scroll'))
    })
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
    })
    await env.advance(2 * READ_MARK_DELAY_MS)

    assert.deepEqual(
      {
        scrollTop: feed.scrollTop,
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      },
      { scrollTop: 0, barAbsent: false, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'grow-resize clamp after -10 wheel away keeps mark 1, Resume · 1 new, and Latest absent',
    )
  } finally {
    siv.restore()
  }
})

test('Path 1 (resize): width-only resize clamp keeps mark 1, Resume · 1 new, and Latest absent', async () => {
  const getOnResize = installResizeObserverSpy()
  const posts = makeThreadPosts(7, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #7' } : null))
  const { env, pane, feed, flex } = await openThread({
    posts,
    flexLayout: {
      wrapHeight: 592,
      clientWidth: 360,
      dockedBarHeight: 43,
      pillHeight: 28,
      lineHeight: 20,
      bodyHeight: (_el, { width }) => (width <= 400 ? 40 : 10),
    },
  })
  const siv = installCenterScrollIntoView()
  try {
    await click(req(pane, '[data-seq="1"] [data-seq-ref="7"]'))
    await scrollFeed(pane, feed.scrollTop)
    await arrive(env, 1)
    await pointerDownOnPostText(pane, 7)
    await env.advance(READ_MARK_DELAY_MS)
    assert.deepEqual(
      {
        clientWidth: feed.clientWidth,
        clientHeight: feed.clientHeight,
        scrollTop: feed.scrollTop,
        realGap: realGapOf(feed),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      },
      { clientWidth: 360, clientHeight: 549, scrollTop: 43, realGap: 80, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'precondition: narrow width leaves scrollTop=43 and realGap=80 with hold active',
    )

    // Widening alone unwraps lines (8 * 50 + 32 = 432 <= 549), clamping scrollTop 43 -> 0 with clientHeight unchanged.
    flex.setClientWidth(640)
    await act(async () => {
      feed.dispatchEvent(new window.Event('scroll'))
    })
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
    })
    await env.advance(2 * READ_MARK_DELAY_MS)

    assert.deepEqual(
      {
        clientWidth: feed.clientWidth,
        clientHeight: feed.clientHeight,
        scrollTop: feed.scrollTop,
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      },
      { clientWidth: 640, clientHeight: 549, scrollTop: 0, barAbsent: false, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
      'width-only unwrap clamp keeps mark 1, Resume · 1 new, and Latest absent across two dwells',
    )
  } finally {
    siv.restore()
  }
})

test('Path 1 (resize control): shrink resize keeps mark 1 and Resume · 1 new, and later wheel return still releases', async () => {
  const getOnResize = installResizeObserverSpy()
  const posts = makeThreadPosts(7, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #7' } : null))
  const { env, pane, feed, flex } = await openThread({ posts })
  const siv = installCenterScrollIntoView()
  try {
    await click(req(pane, '[data-seq="1"] [data-seq-ref="7"]'))
    await scrollFeed(pane, feed.scrollTop)
    await arrive(env, 1)
    await pointerDownOnPostText(pane, 7)
    await env.advance(READ_MARK_DELAY_MS)

    // Shrink wrapHeight 570 -> 490: clientHeight 527 -> 447, realGap 70 -> 150 (> 80).
    flex.setWrapHeight(490)
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
    })
    await env.advance(2 * READ_MARK_DELAY_MS)

    assert.deepEqual(
      {
        clientHeight: feed.clientHeight,
        scrollTop: feed.scrollTop,
        realGap: realGapOf(feed),
        resumeText: textOf(pane.querySelector('[data-board-resume]')),
        pillText: textOf(pane.querySelector('[data-jump-latest]')),
        mark: markOf(env),
      },
      {
        clientHeight: 447,
        scrollTop: 33,
        realGap: 150,
        resumeText: 'Resume · 1 new',
        pillText: 'Latest · 1 new',
        mark: 1,
      },
      'shrink resize keeps mark 1 and Resume · 1 new (and shows Latest · 1 new once gap > 80)',
    )

    // A genuine wheel return after the shrink still releases hold cleanly.
    await wheelTo(feed, bottomOf(feed), 200)
    await env.advance(READ_MARK_DELAY_MS)
    assert.deepEqual(
      { barAbsent: absent(pane, '[data-board-resume-bar]'), pillAbsent: absent(pane, '[data-jump-latest]'), mark: markOf(env) },
      { barAbsent: true, pillAbsent: true, mark: 8 },
      'wheel return to end after shrink releases hold to mark 8 with bar gone and count cleared',
    )
  } finally {
    siv.restore()
  }
})

test('Path 1 (controls): wheel, touchmove, and pointer drag release to mark 8 with bar gone and count cleared; End key does not', async (t) => {
  const openNearFitWithArrival = async () => {
    const posts = makeThreadPosts(7, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #7' } : null))
    const opened = await openThread({ posts })
    const siv = installCenterScrollIntoView()
    await click(req(opened.pane, '[data-seq="1"] [data-seq-ref="7"]'))
    await scrollFeed(opened.pane, opened.feed.scrollTop)
    await arrive(opened.env, 1)
    assert.deepEqual(
      { resumeText: textOf(opened.pane.querySelector('[data-board-resume]')), mark: markOf(opened.env) },
      { resumeText: 'Resume · 1 new', mark: 1 },
      'precondition: held on #7 with #8 arrived',
    )
    return { ...opened, siv }
  }

  for (const [label, returnToEnd] of [
    ['wheel return to end', async ({ feed }) => wheelTo(feed, bottomOf(feed), 120)],
    ['touchmove return to end', async ({ pane, feed }) => readerScrollFeed(pane, bottomOf(feed), 'touchmove')],
    ['pointer drag return to end', async ({ pane, feed }) => readerScrollFeed(pane, bottomOf(feed), 'pointerdown')],
  ]) {
    await t.test(label, async () => {
      const ctx = await openNearFitWithArrival()
      try {
        await returnToEnd(ctx)
        await ctx.env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            barAbsent: absent(ctx.pane, '[data-board-resume-bar]'),
            pillAbsent: absent(ctx.pane, '[data-jump-latest]'),
            mark: markOf(ctx.env),
          },
          { barAbsent: true, pillAbsent: true, mark: 8 },
          `${label}: releases hold to mark 8 with bar gone and count cleared`,
        )

        // Follow-up arrival confirms count cleared and live Follow restored.
        await arrive(ctx.env, 1)
        assert.deepEqual(
          {
            realGap: realGapOf(ctx.feed),
            barAbsent: absent(ctx.pane, '[data-board-resume-bar]'),
            pillAbsent: absent(ctx.pane, '[data-jump-latest]'),
          },
          { realGap: 0, barAbsent: true, pillAbsent: true },
          `${label}: count stays cleared and next arrival is followed`,
        )
      } finally {
        ctx.siv.restore()
        await teardown()
      }
    })
  }

  await t.test('End key does not release hold', async () => {
    const ctx = await openNearFitWithArrival()
    try {
      await act(async () => {
        ctx.feed.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
      })
      await scrollFeed(ctx.pane, bottomOf(ctx.feed))
      await ctx.env.advance(2 * READ_MARK_DELAY_MS)
      assert.deepEqual(
        {
          barAbsent: absent(ctx.pane, '[data-board-resume-bar]'),
          resumeText: textOf(ctx.pane.querySelector('[data-board-resume]')),
          pillAbsent: absent(ctx.pane, '[data-jump-latest]'),
          mark: markOf(ctx.env),
        },
        { barAbsent: false, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
        'End key keeps mark 1, Resume · 1 new, and Latest absent',
      )
    } finally {
      ctx.siv.restore()
      await teardown()
    }
  })
})

// ── 2. Path 2: late folds after backward jump ────────────────────────────────────────────────────

test('Path 2 (late folds): 4 five-line posts + short #5 see #4 keeps #4 and its Show more inside feed after late folds, poll, and dwell', async () => {
  const getOnResize = installResizeObserverSpy()
  const posts = [
    ...Array.from({ length: 4 }, () => ({ author: 'builder', text: FIVE_LINE_POST })),
    { author: 'coordinator', text: 'see #4' },
  ]
  const { env, pane, feed } = await openThread({
    posts,
    flexLayout: {
      wrapHeight: 640,
      clientWidth: 356,
      dockedBarHeight: 43,
      pillHeight: 28,
      lineHeight: 20,
      scrollbarWidth: 8,
      foldButtonHeight: 27,
      bodyHeight: (el, { seq }) => {
        if (seq === 5) return 40
        return (el.closest?.('[data-board-feed]')?.clientWidth ?? 356) <= 348 ? 120 : 100
      },
    },
    savedMark: null,
  })
  const siv = installCenterScrollIntoView()
  try {
    await env.advance(READ_MARK_DELAY_MS)
    assert.deepEqual(
      {
        clientWidth: feed.clientWidth,
        clientHeight: feed.clientHeight,
        scrollHeight: feed.scrollHeight,
        foldButtons: pane.querySelectorAll('[data-post-fold="more"]').length,
        mark: markOf(env),
      },
      { clientWidth: 356, clientHeight: 640, scrollHeight: 640, foldButtons: 0, mark: 5 },
      'precondition: 4 five-line posts + short #5 fit without scrollbar or folds before jump',
    )

    const prevSize = { width: feed.clientWidth, height: feed.clientHeight }
    await click(req(pane, '[data-seq="5"] [data-seq-ref="4"]'))
    // Bar introduces scrollbar (width 356 -> 348); 4 folds commit only once ResizeObserver delivers the narrower width.
    assert.equal(pane.querySelectorAll('[data-post-fold="more"]').length, 0, 'precondition: folds have not committed before ResizeObserver')

    await settleResizePasses(feed, getOnResize, prevSize)
    await env.tick()
    await env.advance(READ_MARK_DELAY_MS)

    const feedRect = feed.getBoundingClientRect()
    const targetRect = req(pane, '[data-seq="4"]').getBoundingClientRect()
    const showMoreRect = req(pane, '[data-seq="4"] [data-post-fold="more"]').getBoundingClientRect()
    const barRect = req(pane, '[data-board-resume-bar]').getBoundingClientRect()
    assert.deepEqual(
      {
        clientWidth: feed.clientWidth,
        foldButtons: pane.querySelectorAll('[data-post-fold="more"]').length,
        targetFocused: req(pane, '[data-seq="4"]').getAttribute('data-focused'),
        targetTopInside: targetRect.top >= feedRect.top,
        targetBottomInside: targetRect.bottom <= feedRect.bottom,
        showMoreTopInside: showMoreRect.top >= feedRect.top,
        showMoreBottomInside: showMoreRect.bottom <= feedRect.bottom,
        showMoreOverlapsBar: rectsOverlap(showMoreRect, barRect),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
      },
      {
        clientWidth: 348,
        foldButtons: 4,
        targetFocused: 'true',
        targetTopInside: true,
        targetBottomInside: true,
        showMoreTopInside: true,
        showMoreBottomInside: true,
        showMoreOverlapsBar: false,
        barAbsent: false,
      },
      'after late folds, poll, and dwell, #4 and its Show more lie fully inside [feed.top, feed.bottom]',
    )
  } finally {
    siv.restore()
  }
})

test('Path 2 (controls): already visible target moves 0 px, tall target keeps its top, and reader wheel after landing is not pulled back', async (t) => {
  await t.test('already visible target moves by 0 px when late folds settle', async () => {
    const getOnResize = installResizeObserverSpy()
    const posts = makeThreadPosts(7, (seq) =>
      seq === 5 || seq === 6
        ? { author: 'builder', text: FIVE_LINE_POST }
        : seq === 7
          ? { author: 'coordinator', text: 'see #5' }
          : null,
    )
    const { env, pane, feed } = await openThread({
      posts,
      flexLayout: {
        wrapHeight: 680,
        clientWidth: 356,
        dockedBarHeight: 43,
        pillHeight: 28,
        lineHeight: 20,
        scrollbarWidth: 8,
        foldButtonHeight: 27,
        bodyHeight: (el, { seq }) => {
          if (seq !== 5 && seq !== 6) return 40
          return (el.closest?.('[data-board-feed]')?.clientWidth ?? 356) <= 348 ? 120 : 100
        },
      },
      savedMark: null,
    })
    const siv = installCenterScrollIntoView()
    try {
      const prevSize = { width: feed.clientWidth, height: feed.clientHeight }
      await click(req(pane, '[data-seq="7"] [data-seq-ref="5"]'))
      const scrollTopBefore = feed.scrollTop
      const targetTopBefore = req(pane, '[data-seq="5"]').getBoundingClientRect().top - feed.getBoundingClientRect().top

      await settleResizePasses(feed, getOnResize, prevSize)
      await env.tick()
      await env.advance(READ_MARK_DELAY_MS)

      const feedRect = feed.getBoundingClientRect()
      const targetRect = req(pane, '[data-seq="5"]').getBoundingClientRect()
      assert.deepEqual(
        {
          foldButtons: pane.querySelectorAll('[data-post-fold="more"]').length,
          scrollDelta: feed.scrollTop - scrollTopBefore,
          topDelta: targetRect.top - feedRect.top - targetTopBefore,
          fullyVisible: targetRect.top >= feedRect.top && targetRect.bottom <= feedRect.bottom,
        },
        { foldButtons: 2, scrollDelta: 0, topDelta: 0, fullyVisible: true },
        'already visible target #5 moves by 0 px when late folds settle',
      )
    } finally {
      siv.restore()
      await teardown()
    }
  })

  await t.test('target taller than feed keeps its top when late fold makes it exceed viewport height', async () => {
    const getOnResize = installResizeObserverSpy()
    const posts = [
      { author: 'coordinator', text: 'opening note' },
      { author: 'builder', text: FIVE_LINE_POST },
      { author: 'coordinator', text: 'see #2' },
    ]
    const { env, pane, feed, flex } = await openThread({
      posts,
      flexLayout: {
        wrapHeight: 250,
        clientWidth: 380,
        dockedBarHeight: 43,
        pillHeight: 28,
        lineHeight: 40,
        foldButtonHeight: 27,
        bodyHeight: (_el, { seq, width }) => (seq === 2 ? (width <= 350 ? 240 : 150) : 40),
      },
      savedMark: null,
    })
    const siv = installCenterScrollIntoView()
    try {
      await click(req(pane, '[data-seq="3"] [data-seq-ref="2"]'))
      await scrollFeed(pane, feed.scrollTop)
      const scrollTopBefore = feed.scrollTop
      const topBefore = req(pane, '[data-seq="2"]').getBoundingClientRect().top - feed.getBoundingClientRect().top
      assert.equal(topBefore >= 0, true, 'precondition: #2 top is visible before late fold')

      flex.setClientWidth(348)
      await act(async () => {
        getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
      })
      await env.tick()
      await env.advance(READ_MARK_DELAY_MS)

      const feedRect = feed.getBoundingClientRect()
      const targetRect = req(pane, '[data-seq="2"]').getBoundingClientRect()
      assert.deepEqual(
        {
          foldButtons: pane.querySelectorAll('[data-post-fold="more"]').length,
          tallerThanFeed: targetRect.height > feed.clientHeight,
          topUnchanged: targetRect.top - feedRect.top === topBefore,
          topVisible: targetRect.top >= feedRect.top,
          scrollTopUnchanged: feed.scrollTop === scrollTopBefore,
        },
        { foldButtons: 1, tallerThanFeed: true, topUnchanged: true, topVisible: true, scrollTopUnchanged: true },
        'target taller than feed keeps its top visible instead of scrolling its top out of view',
      )
    } finally {
      siv.restore()
      await teardown()
    }
  })

  await t.test('reader wheel after landing followed by late fold is not pulled back', async () => {
    const getOnResize = installResizeObserverSpy()
    const posts = [
      ...Array.from({ length: 4 }, () => ({ author: 'builder', text: FIVE_LINE_POST })),
      { author: 'coordinator', text: 'see #4' },
    ]
    const { env, pane, feed } = await openThread({
      posts,
      flexLayout: {
        wrapHeight: 640,
        clientWidth: 356,
        dockedBarHeight: 43,
        pillHeight: 28,
        lineHeight: 20,
        scrollbarWidth: 8,
        foldButtonHeight: 27,
        bodyHeight: (el, { seq }) => {
          if (seq === 5) return 40
          return (el.closest?.('[data-board-feed]')?.clientWidth ?? 356) <= 348 ? 120 : 100
        },
      },
      savedMark: null,
    })
    const siv = installCenterScrollIntoView()
    try {
      const prevSize = { width: feed.clientWidth, height: feed.clientHeight }
      await click(req(pane, '[data-seq="5"] [data-seq-ref="4"]'))
      await scrollFeed(pane, feed.scrollTop)
      assert.equal(feed.scrollTop, 43, 'precondition: jump settled at scrollTop=43 before reader wheel')

      // Reader wheels up away from #4 (still held, realGap=113 > 24) before ResizeObserver delivers folds.
      await wheelTo(feed, 10, -33)
      assert.equal(feed.scrollTop, 10, 'precondition: reader wheeled to scrollTop=10')

      await settleResizePasses(feed, getOnResize, prevSize)
      await env.tick()
      await env.advance(READ_MARK_DELAY_MS)

      assert.deepEqual(
        {
          foldButtons: pane.querySelectorAll('[data-post-fold="more"]').length,
          scrollTop: feed.scrollTop,
          barAbsent: absent(pane, '[data-board-resume-bar]'),
        },
        { foldButtons: 4, scrollTop: 10, barAbsent: false },
        'late folds never pull back a reader who already wheeled after landing',
      )
    } finally {
      siv.restore()
      await teardown()
    }
  })
})

// ── 3. Path 3: pending jump waiting for an older page ────────────────────────────────────────────

test('Path 3 (pending): #230 -> #3 from bottom keeps one way back with arrival count, and clicking it cancels landing and advances mark', async (t) => {
  const posts230 = makeThreadPosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null))

  await t.test('with arrival during wait: one way back shows 1 new, click + release cancels landing and writes mark 231', async () => {
    try {
      // 35 px rows keep g = 43 + 35 = 78 <= 80 after one arrival so Latest stays hidden and Resume is the sole way back.
      const { env, pane, feed } = await openThread({
        posts: posts230,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 35, fast: true },
        savedMark: 1,
      })
      assert.equal(realGapOf(feed), 0, 'precondition: starts at bottom with Follow on')

      const ctrl = await citeWithHeldPage(pane, env, 230, 3)
      assert.equal(ctrl.count(), 1, 'precondition: before_seq page is held')

      const wayBackCountBeforeArrival =
        (absent(pane, '[data-board-resume]') ? 0 : 1) + (absent(pane, '[data-jump-latest]') ? 0 : 1)
      assert.deepEqual(
        {
          wayBackCount: wayBackCountBeforeArrival,
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          pillAbsent: absent(pane, '[data-jump-latest]'),
        },
        { wayBackCount: 1, resumeText: 'Resume', pillAbsent: true },
        'during pending wait at bottom, exactly one way back (Resume) is visible',
      )

      await arrive(env, 1)
      await env.advance(READ_MARK_DELAY_MS)
      const wayBackCountAfterArrival =
        (absent(pane, '[data-board-resume]') ? 0 : 1) + (absent(pane, '[data-jump-latest]') ? 0 : 1)
      assert.deepEqual(
        {
          wayBackCount: wayBackCountAfterArrival,
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          pillAbsent: absent(pane, '[data-jump-latest]'),
          mark: markOf(env),
        },
        { wayBackCount: 1, resumeText: 'Resume · 1 new', pillAbsent: true, mark: 1 },
        'arrival during pending wait increments count on the single visible way back while mark stays 1',
      )

      await click(req(pane, '[data-board-resume]'))
      await ctrl.releaseAll()
      await env.tick()
      await env.advance(READ_MARK_DELAY_MS)

      const seqs = shownSeqs(pane)
      assert.deepEqual(
        {
          hasTarget3: seqs.includes(3),
          hasHead231: seqs.includes(231),
          targetFocused: pane.querySelector('[data-seq="3"]')?.getAttribute('data-focused') ?? null,
          activeSeq: document.activeElement?.getAttribute?.('data-seq') ?? null,
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          pillAbsent: absent(pane, '[data-jump-latest]'),
          realGap: realGapOf(feed),
          mark: markOf(env),
        },
        {
          hasTarget3: false,
          hasHead231: true,
          targetFocused: null,
          activeSeq: null,
          barAbsent: true,
          pillAbsent: true,
          realGap: 0,
          mark: 231,
        },
        'clicking way back then releasing held page cancels landing, drops bar, stays at end, and writes mark 231',
      )
    } finally {
      await teardown()
    }
  })

  await t.test('without arrival during wait: click + release cancels landing and writes mark 230', async () => {
    try {
      const { env, pane, feed } = await openThread({
        posts: posts230,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
        savedMark: 1,
      })
      const ctrl = await citeWithHeldPage(pane, env, 230, 3)
      assert.deepEqual(
        {
          resumeText: textOf(pane.querySelector('[data-board-resume]')),
          pillAbsent: absent(pane, '[data-jump-latest]'),
        },
        { resumeText: 'Resume', pillAbsent: true },
        'during pending wait at bottom without arrival, docked Resume is the single visible way back',
      )

      await click(req(pane, '[data-board-resume]'))
      await ctrl.releaseAll()
      await env.tick()
      await env.advance(READ_MARK_DELAY_MS)

      assert.deepEqual(
        {
          hasTarget3: shownSeqs(pane).includes(3),
          hasHead230: shownSeqs(pane).includes(230),
          activeSeq: document.activeElement?.getAttribute?.('data-seq') ?? null,
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          pillAbsent: absent(pane, '[data-jump-latest]'),
          realGap: realGapOf(feed),
          mark: markOf(env),
        },
        {
          hasTarget3: false,
          hasHead230: true,
          activeSeq: null,
          barAbsent: true,
          pillAbsent: true,
          realGap: 0,
          mark: 230,
        },
        'clicking way back without arrival then releasing page cancels landing and writes mark 230',
      )
    } finally {
      await teardown()
    }
  })
})

test('Path 3 (pending): starting 40-79 px from end keeps way back with zero oscillation across 10 layout passes and 2 polls', async () => {
  const getOnResize = installResizeObserverSpy()
  const posts = makeThreadPosts(230, (seq) => (seq === 229 ? { author: 'coordinator', text: 'see #3' } : null))
  const { env, pane, feed } = await openThread({
    posts,
    flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
    savedMark: 1,
  })

  // Position 60 px from the end (inside 40-79 px: <= 80 before bar mounts, > 80 once 43 px bar mounts).
  await scrollFeed(pane, bottomOf(feed) - 60)
  assert.deepEqual(
    { realGap: realGapOf(feed), pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
    { realGap: 60, pillAbsent: true, barAbsent: true },
    'precondition: at g=60 with Follow on, neither control is visible before pending jump',
  )

  const transitions = watchControlTransitions(pane)
  const ctrl = await citeWithHeldPage(pane, env, 229, 3)
  const initialCounts = transitions.snapshot()
  assert.deepEqual(
    {
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      barMounts: initialCounts.barMounts,
      barUnmounts: initialCounts.barUnmounts,
      pillUnmounts: initialCounts.pillUnmounts,
    },
    { barAbsent: false, barMounts: 1, barUnmounts: 0, pillUnmounts: 0 },
    'pending jump started at g=60 mounts docked Resume cleanly once without oscillating',
  )

  transitions.reset()
  for (let pass = 1; pass <= 10; pass += 1) {
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
    })
    await scrollFeed(pane, feed.scrollTop)
    if (pass === 5 || pass === 10) await env.tick()
    assert.equal(absent(pane, '[data-board-resume-bar]'), false, `pass ${pass}/10: docked Resume stays mounted`)
  }
  assert.deepEqual(
    transitions.snapshot(),
    { barMounts: 0, barUnmounts: 0, pillMounts: 0, pillUnmounts: 0 },
    'zero bar/pill mounts or unmounts across 10 layout passes and 2 polls during pending wait',
  )
  transitions.stop()

  await click(req(pane, '[data-board-resume]'))
  await ctrl.releaseAll()
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      hasTarget3: shownSeqs(pane).includes(3),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      pillAbsent: absent(pane, '[data-jump-latest]'),
      realGap: realGapOf(feed),
      mark: markOf(env),
    },
    { hasTarget3: false, barAbsent: true, pillAbsent: true, realGap: 0, mark: 230 },
    'clicking Resume from 60 px start cancels pending landing and writes mark 230',
  )
})

test('Path 3 (controls): starting away from end aligns with board-latest.test.mjs:2727-2748, and failed/budget pages keep notice and Retry', async (t) => {
  const focusedControlOf = () => {
    const active = document.activeElement
    if (active?.hasAttribute?.('data-jump-latest')) return 'latest'
    if (active?.hasAttribute?.('data-board-resume')) return 'resume'
    return active?.tagName ?? null
  }

  await t.test('scrolled away with Follow on keeps Latest as the way back and cancels on click', async () => {
    try {
      const posts = makeThreadPosts(230, (seq) => (seq === 210 ? { author: 'coordinator', text: 'see #3' } : null))
      const { env, pane, feed } = await openThread({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
        savedMark: 1,
      })
      await scrollFeed(pane, bottomOf(feed) - 2000)
      assert.deepEqual(
        { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
        { pillAbsent: false, barAbsent: true },
        'precondition: away from end with Follow on shows Latest only',
      )

      const ctrl = await citeWithHeldPage(pane, env, 210, 3)
      assert.deepEqual(
        { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
        { pillAbsent: false, barAbsent: true },
        'pending jump started away from end keeps floating Latest only',
      )

      await arrive(env, 1)
      assert.equal(textOf(req(pane, '[data-jump-latest]')), 'Latest · 1 new', 'Latest shows arrival count during wait')

      await click(req(pane, '[data-jump-latest]'))
      await ctrl.releaseAll()
      await env.advance(READ_MARK_DELAY_MS)
      assert.deepEqual(
        {
          hasTarget3: shownSeqs(pane).includes(3),
          pillAbsent: absent(pane, '[data-jump-latest]'),
          barAbsent: absent(pane, '[data-board-resume-bar]'),
          realGap: realGapOf(feed),
          mark: markOf(env),
        },
        { hasTarget3: false, pillAbsent: true, barAbsent: true, realGap: 0, mark: 231 },
        'clicking Latest during pending wait cancels landing and writes mark 231',
      )
    } finally {
      await teardown()
    }
  })

  await t.test('second pending jump while Latest floats unmounts focused Resume and hands focus to Latest (board-latest.test.mjs:2727-2748)', async () => {
    try {
      const posts = makeThreadPosts(230, (seq) =>
        seq === 230
          ? { author: 'coordinator', text: 'see #140' }
          : seq === 140
            ? { author: 'coordinator', text: 'see #3' }
            : null,
      )
      const { env, pane, feed } = await openThread({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
        savedMark: 1,
      })

      // First jump #230 -> #140 (loaded, > 80 px away): both controls shown; focus Resume.
      await click(req(pane, '[data-seq="230"] [data-seq-ref="140"]'))
      req(pane, '[data-board-resume]').focus()
      assert.deepEqual(
        { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]'), focused: focusedControlOf() },
        { pillAbsent: false, barAbsent: false, focused: 'resume' },
        'precondition: held at #140 shows both controls with focus on Resume',
      )

      // Second jump #140 -> #3 needs older page while Latest floats: Resume unmounts and focus moves to Latest.
      const ctrl = holdMessages(env)
      await act(async () => {
        req(pane, '[data-seq="140"] [data-seq-ref="3"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      })
      ctrl.hold = false

      assert.deepEqual(
        { pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]'), focused: focusedControlOf() },
        { pillAbsent: false, barAbsent: true, focused: 'latest' },
        'second pending jump while Latest floats unmounts Resume and transfers focus to Latest',
      )

      await click(req(pane, '[data-jump-latest]'))
      await ctrl.releaseAll()
      await env.advance(READ_MARK_DELAY_MS)
      assert.deepEqual(
        { hasTarget3: shownSeqs(pane).includes(3), realGap: realGapOf(feed), mark: markOf(env) },
        { hasTarget3: false, realGap: 0, mark: 230 },
        'clicking Latest cancels second pending jump and writes mark 230',
      )
    } finally {
      await teardown()
    }
  })

  await t.test('failed page keeps notice and working Retry', async () => {
    try {
      const posts = makeThreadPosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null))
      const { env, pane } = await openThread({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
        savedMark: 1,
      })
      const ctrl = await citeWithHeldPage(pane, env, 230, 3)
      await ctrl.rejectAll(httpErr(503, 'db_unavailable', 'down'))
      assertNotice(pane, 'Could not load post #3.', 'Retry', 'failed page shows notice and Retry')

      await env.advance(2 * READ_MARK_DELAY_MS)
      assert.equal(markOf(env), 1, 'failed page leaves mark held at 1')

      await click(req(pane, '[data-board-jump-notice] [data-board-jump-action]'))
      assertLanded(pane, 3, 'Retry after failed page lands on #3')
      assert.equal(jumpNotice(pane).present, false, 'notice clears after Retry lands')
    } finally {
      await teardown()
    }
  })

  await t.test('budget page keeps notice and working Retry', async () => {
    try {
      const posts = makeThreadPosts(5250, (seq) => (seq === 5250 ? { author: 'coordinator', text: 'see #10' } : null))
      const { env, pane } = await openThread({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
        savedMark: 1,
      })
      await click(req(pane, '[data-seq="5250"] [data-seq-ref="10"]'))
      assertNotice(pane, 'Stopped after 5000 earlier posts without reaching #10.', 'Retry', 'budget page shows notice and Retry')

      await env.advance(2 * READ_MARK_DELAY_MS)
      assert.equal(markOf(env), 1, 'budget stop leaves mark held at 1')

      await click(req(pane, '[data-board-jump-notice] [data-board-jump-action]'))
      assertLanded(pane, 10, 'Retry after budget stop lands on #10')
      assert.equal(jumpNotice(pane).present, false, 'notice clears after budget Retry lands')
    } finally {
      await teardown()
    }
  })
})

// ── 4. Requests: zero extra requests across all three paths (counters never reset) ───────────────

test('Requests: with fake SDK settled, all three paths add zero extra env.calls and env.fake.requests (no counter reset)', async (t) => {
  await t.test('Path 1 (resize clamp after jump) adds 0 REST and 0 gateway requests', async () => {
    const getOnResize = installResizeObserverSpy()
    const posts = makeThreadPosts(7, (seq) => (seq === 1 ? { author: 'coordinator', text: 'see #7' } : null))
    const { env, pane, feed, flex } = await openThread({ posts })
    const siv = installCenterScrollIntoView()
    try {
      const callsBeforeJump = env.calls.length
      const rpcBeforeJump = env.fake.requests.length

      await click(req(pane, '[data-seq="1"] [data-seq-ref="7"]'))
      await scrollFeed(pane, feed.scrollTop)
      assert.deepEqual(
        { addedRest: env.calls.length - callsBeforeJump, addedRpc: env.fake.requests.length - rpcBeforeJump },
        { addedRest: 0, addedRpc: 0 },
        'loaded jump #1 -> #7 adds 0 requests',
      )

      await arrive(env, 1)
      const callsBeforeResize = env.calls.length
      const rpcBeforeResize = env.fake.requests.length

      await pointerDownOnPostText(pane, 7)
      await env.advance(READ_MARK_DELAY_MS)
      flex.setWrapHeight(700)
      await act(async () => {
        feed.dispatchEvent(new window.Event('scroll'))
      })
      await act(async () => {
        getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
      })
      await env.advance(2 * READ_MARK_DELAY_MS)

      assert.deepEqual(
        { addedRest: env.calls.length - callsBeforeResize, addedRpc: env.fake.requests.length - rpcBeforeResize },
        { addedRest: 0, addedRpc: 0 },
        'pointerdown + grow-resize clamp + dwells add 0 REST and 0 gateway requests',
      )
    } finally {
      siv.restore()
      await teardown()
    }
  })

  await t.test('Path 2 (late folds after backward jump) adds 0 REST and 0 gateway requests', async () => {
    const getOnResize = installResizeObserverSpy()
    const posts = [
      ...Array.from({ length: 4 }, () => ({ author: 'builder', text: FIVE_LINE_POST })),
      { author: 'coordinator', text: 'see #4' },
    ]
    const { env, pane, feed } = await openThread({
      posts,
      flexLayout: {
        wrapHeight: 640,
        clientWidth: 356,
        dockedBarHeight: 43,
        pillHeight: 28,
        lineHeight: 20,
        scrollbarWidth: 8,
        foldButtonHeight: 27,
        bodyHeight: (el, { seq }) => {
          if (seq === 5) return 40
          return (el.closest?.('[data-board-feed]')?.clientWidth ?? 356) <= 348 ? 120 : 100
        },
      },
      savedMark: null,
    })
    const siv = installCenterScrollIntoView()
    try {
      await env.advance(READ_MARK_DELAY_MS)
      const callsBefore = env.calls.length
      const rpcBefore = env.fake.requests.length

      const prevSize = { width: feed.clientWidth, height: feed.clientHeight }
      await click(req(pane, '[data-seq="5"] [data-seq-ref="4"]'))
      await settleResizePasses(feed, getOnResize, prevSize)
      await env.advance(READ_MARK_DELAY_MS)

      assert.deepEqual(
        { addedRest: env.calls.length - callsBefore, addedRpc: env.fake.requests.length - rpcBefore },
        { addedRest: 0, addedRpc: 0 },
        'backward jump + late folds + clip adjustment + dwell add 0 REST and 0 gateway requests',
      )
    } finally {
      siv.restore()
      await teardown()
    }
  })

  await t.test('Path 3 (pending jump cancel from bottom) adds 0 extra requests beyond the single held page', async () => {
    try {
      const posts = makeThreadPosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null))
      const { env, pane } = await openThread({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
        savedMark: 1,
      })
      const callsBeforeJump = env.calls.length
      const rpcBeforeJump = env.fake.requests.length

      const ctrl = await citeWithHeldPage(pane, env, 230, 3)
      const jumpAdded = env.calls.slice(callsBeforeJump).map((c) => c.path)
      assert.deepEqual(
        { jumpAddedCount: jumpAdded.length, isBefore31: jumpAdded[0]?.includes('before_seq=31') ?? false, addedRpc: env.fake.requests.length - rpcBeforeJump },
        { jumpAddedCount: 1, isBefore31: true, addedRpc: 0 },
        'pending #230 -> #3 issues exactly the one before_seq=31 page request and 0 gateway requests',
      )

      const callsWhilePending = env.calls.length
      const rpcWhilePending = env.fake.requests.length
      await click(req(pane, '[data-board-resume]'))
      await ctrl.releaseAll()
      await env.advance(READ_MARK_DELAY_MS)

      assert.deepEqual(
        { addedRest: env.calls.length - callsWhilePending, addedRpc: env.fake.requests.length - rpcWhilePending },
        { addedRest: 0, addedRpc: 0 },
        'cancelling pending jump via Resume + releasing page + dwell adds 0 REST and 0 gateway requests',
      )
    } finally {
      await teardown()
    }
  })

  await t.test('Path 3 (control: pending jump cancel from away via Latest) adds 0 extra requests beyond the single held page', async () => {
    try {
      const posts = makeThreadPosts(230, (seq) => (seq === 210 ? { author: 'coordinator', text: 'see #3' } : null))
      const { env, pane, feed } = await openThread({
        posts,
        flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 100, fast: true },
        savedMark: 1,
      })
      await scrollFeed(pane, bottomOf(feed) - 2000)

      const callsBeforeJump = env.calls.length
      const rpcBeforeJump = env.fake.requests.length
      const ctrl = await citeWithHeldPage(pane, env, 210, 3)
      assert.deepEqual(
        { addedRest: env.calls.length - callsBeforeJump, addedRpc: env.fake.requests.length - rpcBeforeJump },
        { addedRest: 1, addedRpc: 0 },
        'pending #210 -> #3 issues exactly 1 before_seq page request and 0 gateway requests',
      )

      const callsWhilePending = env.calls.length
      const rpcWhilePending = env.fake.requests.length
      await click(req(pane, '[data-jump-latest]'))
      await ctrl.releaseAll()
      await env.advance(READ_MARK_DELAY_MS)

      assert.deepEqual(
        { addedRest: env.calls.length - callsWhilePending, addedRpc: env.fake.requests.length - rpcWhilePending },
        { addedRest: 0, addedRpc: 0 },
        'cancelling pending jump via Latest + releasing page + dwell adds 0 REST and 0 gateway requests',
      )
    } finally {
      await teardown()
    }
  })
})

// ── 5. Path 3 (Fix round 1): one-way promotion to Resume when floating Latest hides ─────────────

test('Path 3 (pending promotion): second citation #230 -> #226 -> #3 at 81 -> 38 px promotes Resume once, keeps way back through poll and dwell, and cancels landing', async () => {
  const posts = makeThreadPosts(230, (seq) =>
    seq === 230
      ? { author: 'coordinator', text: 'see #226 and #3' }
      : seq === 226
        ? { author: 'coordinator', text: 'see #3' }
        : null,
  )
  // Centering #226 (4 posts below) in 464 px gives 4.5 * 60 - 464 / 2 = 38 px without the 43 px bar,
  // and 38 + 43 = 81 px (> 80 px Latest threshold) while the bar is mounted.
  const { env, pane, feed } = await openThread({
    posts,
    flexLayout: { wrapHeight: 464, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 60, fast: true },
    savedMark: 1,
  })
  const siv = installCenterScrollIntoView()
  try {
    await click(req(pane, '[data-seq="230"] [data-seq-ref="226"]'))
    await scrollFeed(pane, feed.scrollTop)

    const feedRect = feed.getBoundingClientRect()
    const post226Rect = req(pane, '[data-seq="226"]').getBoundingClientRect()
    assert.deepEqual(
      {
        clientHeight: feed.clientHeight,
        realGap: realGapOf(feed),
        gapWithoutBar: realGapOf(feed) - 43,
        post226Visible: post226Rect.top >= feedRect.top && post226Rect.bottom <= feedRect.bottom,
        pillAbsent: absent(pane, '[data-jump-latest]'),
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        mark: markOf(env),
      },
      {
        clientHeight: 421,
        realGap: 81,
        gapWithoutBar: 38,
        post226Visible: true,
        pillAbsent: false,
        barAbsent: false,
        mark: 1,
      },
      'precondition: #230 -> #226 leaves #226 visible at gap 81 px (38 px without bar) with both Latest and Resume shown',
    )

    const focusedStateOf = () => {
      const active = document.activeElement
      return {
        isLatest: Boolean(active?.hasAttribute?.('data-jump-latest')),
        isResume: Boolean(active?.hasAttribute?.('data-board-resume')),
        ref: active?.getAttribute?.('data-seq-ref') ?? null,
        seq: active?.getAttribute?.('data-seq') ?? null,
      }
    }
    const hasWayBackOf = () => !absent(pane, '[data-jump-latest]') || !absent(pane, '[data-board-resume]')

    const transitions = watchControlTransitions(pane)
    req(pane, '[data-seq="226"] [data-seq-ref="3"]').focus()
    const ctrl = await citeWithHeldPage(pane, env, 226, 3)
    assert.deepEqual(
      { heldCount: ctrl.count(), heldSeqs: ctrl.seqs() },
      { heldCount: 1, heldSeqs: [31] },
      'precondition: before_seq=31 page is held for #226 -> #3',
    )

    const afterClick = transitions.snapshot()
    const focusAfterClick = focusedStateOf()
    assert.deepEqual(
      {
        hasWayBack: hasWayBackOf(),
        barAbsent: absent(pane, '[data-board-resume]'),
        barMounts: afterClick.barMounts,
        stoleFocus: focusAfterClick.isLatest || focusAfterClick.isResume,
        activeRef: focusAfterClick.ref,
      },
      {
        hasWayBack: true,
        barAbsent: false,
        barMounts: 1,
        stoleFocus: false,
        activeRef: '3',
      },
      'immediately after #226 -> #3 click, one-way promotion mounts Resume once without stealing focus',
    )
    const unmountsAfterPromotion = afterClick.barUnmounts

    await env.tick()
    const afterPoll = transitions.snapshot()
    const focusAfterPoll = focusedStateOf()
    assert.deepEqual(
      {
        hasWayBack: hasWayBackOf(),
        barAbsent: absent(pane, '[data-board-resume]'),
        barMounts: afterPoll.barMounts,
        extraBarUnmounts: afterPoll.barUnmounts - unmountsAfterPromotion,
        stoleFocus: focusAfterPoll.isLatest || focusAfterPoll.isResume,
        mark: markOf(env),
      },
      {
        hasWayBack: true,
        barAbsent: false,
        barMounts: 1,
        extraBarUnmounts: 0,
        stoleFocus: false,
        mark: 1,
      },
      'after poll during wait, at least one control remains, Resume stays mounted once without stealing focus, and mark stays 1',
    )

    await env.advance(READ_MARK_DELAY_MS)
    const afterDwell = transitions.snapshot()
    const focusAfterDwell = focusedStateOf()
    assert.deepEqual(
      {
        hasWayBack: hasWayBackOf(),
        barAbsent: absent(pane, '[data-board-resume]'),
        barMounts: afterDwell.barMounts,
        extraBarUnmounts: afterDwell.barUnmounts - unmountsAfterPromotion,
        stoleFocus: focusAfterDwell.isLatest || focusAfterDwell.isResume,
        mark: markOf(env),
      },
      {
        hasWayBack: true,
        barAbsent: false,
        barMounts: 1,
        extraBarUnmounts: 0,
        stoleFocus: false,
        mark: 1,
      },
      'after dwell during wait, at least one control remains, Resume stays mounted once without stealing focus, and mark stays 1',
    )
    transitions.stop()

    req(pane, '[data-board-resume]').focus()
    await click(req(pane, '[data-board-resume]'))
    await ctrl.releaseAll()
    await env.tick()
    await env.advance(READ_MARK_DELAY_MS)

    const seqs = shownSeqs(pane)
    const focusAfterCancel = focusedStateOf()
    assert.deepEqual(
      {
        hasTarget3: seqs.includes(3),
        hasHead230: seqs.includes(230),
        targetFocused: pane.querySelector('[data-seq="3"]')?.getAttribute('data-focused') ?? null,
        activeSeq: focusAfterCancel.seq,
        barAbsent: absent(pane, '[data-board-resume-bar]'),
        pillAbsent: absent(pane, '[data-jump-latest]'),
        realGap: realGapOf(feed),
        mark: markOf(env),
      },
      {
        hasTarget3: false,
        hasHead230: true,
        targetFocused: null,
        activeSeq: null,
        barAbsent: true,
        pillAbsent: true,
        realGap: 0,
        mark: 230,
      },
      'clicking promoted Resume then releasing held page cancels landing on #3, clears controls, returns to gap 0, and writes mark 230',
    )
  } finally {
    siv.restore()
  }
})

test('Path 3 (pending promotion): starting with Latest floating then scrolling within 80 px promotes Resume and clicking it cancels landing', async () => {
  const posts = makeThreadPosts(230, (seq) => (seq === 226 ? { author: 'coordinator', text: 'see #3' } : null))
  const { env, pane, feed } = await openThread({
    posts,
    flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 60, fast: true },
    savedMark: 1,
  })

  await wheelTo(feed, bottomOf(feed) - 130, -130)
  const feedRect = feed.getBoundingClientRect()
  const post226Rect = req(pane, '[data-seq="226"]').getBoundingClientRect()
  assert.deepEqual(
    {
      realGap: realGapOf(feed),
      post226Visible: post226Rect.top >= feedRect.top && post226Rect.bottom <= feedRect.bottom,
      pillAbsent: absent(pane, '[data-jump-latest]'),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
    },
    { realGap: 130, post226Visible: true, pillAbsent: false, barAbsent: true },
    'precondition: scrolled 130 px away with Follow on keeps #226 visible and shows floating Latest alone',
  )

  req(pane, '[data-seq="226"] [data-seq-ref="3"]').focus()
  const ctrl = await citeWithHeldPage(pane, env, 226, 3)
  assert.deepEqual(
    {
      heldCount: ctrl.count(),
      heldSeqs: ctrl.seqs(),
      pillAbsent: absent(pane, '[data-jump-latest]'),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
    },
    { heldCount: 1, heldSeqs: [31], pillAbsent: false, barAbsent: true },
    'precondition: pending #226 -> #3 started while scrolled away shows floating Latest alone',
  )

  const hasWayBackOf = () => !absent(pane, '[data-jump-latest]') || !absent(pane, '[data-board-resume]')
  const controlStoleFocus = () => {
    const active = document.activeElement
    return Boolean(active?.hasAttribute?.('data-jump-latest') || active?.hasAttribute?.('data-board-resume'))
  }

  const transitions = watchControlTransitions(pane)
  await wheelTo(feed, bottomOf(feed) - 60, 70)
  const afterScroll = transitions.snapshot()
  assert.deepEqual(
    {
      hasWayBack: hasWayBackOf(),
      barAbsent: absent(pane, '[data-board-resume]'),
      barMounts: afterScroll.barMounts,
      barUnmounts: afterScroll.barUnmounts,
      stoleFocus: controlStoleFocus(),
    },
    { hasWayBack: true, barAbsent: false, barMounts: 1, barUnmounts: 0, stoleFocus: false },
    'scrolling into 60 px gap promotes Resume once without losing way back or stealing focus',
  )

  await env.tick()
  const afterPoll = transitions.snapshot()
  assert.deepEqual(
    {
      hasWayBack: hasWayBackOf(),
      barAbsent: absent(pane, '[data-board-resume]'),
      barMounts: afterPoll.barMounts,
      barUnmounts: afterPoll.barUnmounts,
      stoleFocus: controlStoleFocus(),
      mark: markOf(env),
    },
    { hasWayBack: true, barAbsent: false, barMounts: 1, barUnmounts: 0, stoleFocus: false, mark: 1 },
    'after poll during wait, promoted Resume stays available and mark stays 1',
  )

  await env.advance(READ_MARK_DELAY_MS)
  const afterDwell = transitions.snapshot()
  assert.deepEqual(
    {
      hasWayBack: hasWayBackOf(),
      barAbsent: absent(pane, '[data-board-resume]'),
      barMounts: afterDwell.barMounts,
      barUnmounts: afterDwell.barUnmounts,
      stoleFocus: controlStoleFocus(),
      mark: markOf(env),
    },
    { hasWayBack: true, barAbsent: false, barMounts: 1, barUnmounts: 0, stoleFocus: false, mark: 1 },
    'after dwell during wait, promoted Resume stays available and mark stays 1',
  )
  transitions.stop()

  req(pane, '[data-board-resume]').focus()
  await click(req(pane, '[data-board-resume]'))
  await ctrl.releaseAll()
  await env.tick()
  await env.advance(READ_MARK_DELAY_MS)

  const seqs = shownSeqs(pane)
  assert.deepEqual(
    {
      hasTarget3: seqs.includes(3),
      hasHead230: seqs.includes(230),
      targetFocused: pane.querySelector('[data-seq="3"]')?.getAttribute('data-focused') ?? null,
      activeSeq: document.activeElement?.getAttribute?.('data-seq') ?? null,
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      pillAbsent: absent(pane, '[data-jump-latest]'),
      realGap: realGapOf(feed),
      mark: markOf(env),
    },
    {
      hasTarget3: false,
      hasHead230: true,
      targetFocused: null,
      activeSeq: null,
      barAbsent: true,
      pillAbsent: true,
      realGap: 0,
      mark: 230,
    },
    'clicking surviving Resume then releasing held page cancels landing on #3, clears controls, returns to gap 0, and writes mark 230',
  )
})

test('Path 3 (pending promotion): no oscillation (barMounts: 1, barUnmounts: 0) across promotion, 10 layout passes, and 2 polls, with zero extra history or gateway requests', async () => {
  const getOnResize = installResizeObserverSpy()
  const posts = makeThreadPosts(230, (seq) => (seq === 226 ? { author: 'coordinator', text: 'see #3' } : null))
  const { env, pane, feed } = await openThread({
    posts,
    flexLayout: { wrapHeight: 300, clientWidth: 380, dockedBarHeight: 43, pillHeight: 28, postHeight: 60, fast: true },
    savedMark: 1,
  })

  await wheelTo(feed, bottomOf(feed) - 130, -130)
  assert.deepEqual(
    { realGap: realGapOf(feed), pillAbsent: absent(pane, '[data-jump-latest]'), barAbsent: absent(pane, '[data-board-resume-bar]') },
    { realGap: 130, pillAbsent: false, barAbsent: true },
    'precondition: scrolled 130 px away shows floating Latest alone before pending jump',
  )

  const callsBeforeJump = env.calls.length
  const rpcBeforeJump = env.fake.requests.length
  const ctrl = await citeWithHeldPage(pane, env, 226, 3)
  const jumpPaths = env.calls.slice(callsBeforeJump).map((c) => c.path)
  assert.deepEqual(
    {
      heldCount: ctrl.count(),
      jumpAddedRest: jumpPaths.length,
      isBefore31: jumpPaths[0]?.includes('before_seq=31') ?? false,
      jumpAddedRpc: env.fake.requests.length - rpcBeforeJump,
      pillAbsent: absent(pane, '[data-jump-latest]'),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
    },
    { heldCount: 1, jumpAddedRest: 1, isBefore31: true, jumpAddedRpc: 0, pillAbsent: false, barAbsent: true },
    'precondition: pending #226 -> #3 issues 1 before_seq=31 page request, 0 gateway requests, and keeps Latest alone',
  )

  const hasWayBackOf = () => !absent(pane, '[data-jump-latest]') || !absent(pane, '[data-board-resume]')
  const transitions = watchControlTransitions(pane)
  const callsBeforePromote = env.calls.length
  const rpcBeforePromote = env.fake.requests.length

  await wheelTo(feed, bottomOf(feed) - 60, 70)
  const afterPromote = transitions.snapshot()
  assert.deepEqual(
    {
      hasWayBack: hasWayBackOf(),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      barMounts: afterPromote.barMounts,
      barUnmounts: afterPromote.barUnmounts,
      addedRest: env.calls.length - callsBeforePromote,
      addedRpc: env.fake.requests.length - rpcBeforePromote,
    },
    { hasWayBack: true, barAbsent: false, barMounts: 1, barUnmounts: 0, addedRest: 0, addedRpc: 0 },
    'scrolling within 80 px promotes Resume once (barMounts: 1, barUnmounts: 0) with 0 extra requests',
  )

  for (let pass = 1; pass <= 10; pass += 1) {
    const callsBeforePass = env.calls.length
    const rpcBeforePass = env.fake.requests.length
    await act(async () => {
      getOnResize()?.([{ target: feed, contentRect: { width: feed.clientWidth, height: feed.clientHeight } }])
    })
    // Cross the 80 px Latest threshold in both directions while staying outside the 24 px release zone:
    // Latest may mount or unmount, while promoted Resume must stay mounted without oscillating.
    const nextTop = pass === 6 ? bottomOf(feed) - 53 : pass === 8 ? bottomOf(feed) - 103 : feed.scrollTop
    await scrollFeed(pane, nextTop)
    if (pass === 5 || pass === 10) {
      await env.tick()
    } else {
      assert.deepEqual(
        { addedRest: env.calls.length - callsBeforePass, addedRpc: env.fake.requests.length - rpcBeforePass },
        { addedRest: 0, addedRpc: 0 },
        `pass ${pass}/10: layout pass without poll adds 0 REST and 0 gateway requests`,
      )
    }
    assert.deepEqual(
      { hasWayBack: hasWayBackOf(), barAbsent: absent(pane, '[data-board-resume-bar]') },
      { hasWayBack: true, barAbsent: false },
      `pass ${pass}/10: at least one control is present and promoted Resume stays mounted`,
    )
  }

  const finalTransitions = transitions.snapshot()
  transitions.stop()
  const historyCallsSinceJump = env.calls.slice(callsBeforeJump).filter((c) => c.path.includes('/messages'))
  assert.deepEqual(
    {
      barMounts: finalTransitions.barMounts,
      barUnmounts: finalTransitions.barUnmounts,
      historyCallCount: historyCallsSinceJump.length,
      addedRpc: env.fake.requests.length - rpcBeforeJump,
    },
    { barMounts: 1, barUnmounts: 0, historyCallCount: 1, addedRpc: 0 },
    'promotion + 10 layout passes + 2 polls have barMounts: 1, barUnmounts: 0, only the 1 held page request, and 0 gateway requests',
  )

  const callsBeforeCancel = env.calls.length
  const rpcBeforeCancel = env.fake.requests.length
  await click(req(pane, '[data-board-resume]'))
  await ctrl.releaseAll()
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      hasTarget3: shownSeqs(pane).includes(3),
      barAbsent: absent(pane, '[data-board-resume-bar]'),
      pillAbsent: absent(pane, '[data-jump-latest]'),
      realGap: realGapOf(feed),
      mark: markOf(env),
      addedRest: env.calls.length - callsBeforeCancel,
      addedRpc: env.fake.requests.length - rpcBeforeCancel,
    },
    { hasTarget3: false, barAbsent: true, pillAbsent: true, realGap: 0, mark: 230, addedRest: 0, addedRpc: 0 },
    'clicking promoted Resume after 10 layout passes cancels landing with 0 extra requests and writes mark 230',
  )
})
