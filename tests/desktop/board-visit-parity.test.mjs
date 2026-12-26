// Board visit-mark, hold-release, and jump-scroll parity regression tests.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { setScopeFrom } from './board-scope.mjs'
import { React, absent, act, button, click, hasButton, member, mount, readMarkKey, scrollFeed, textOf, type, unmount } from './harness.mjs'
import {
  READ_MARK_DELAY_MS,
  assertLanded,
  jumpNotice,
  makePosts,
  onTeardown,
  openBoard,
  readerScrollFeed,
  req,
  shownSeqs,
  teardown,
} from './seq-jump.mjs'

afterEach(teardown)

const LAYOUT = { clientHeight: 300, postHeight: 100, fast: true }
const TINY_LAYOUT = { clientHeight: 560, postHeight: 100, fast: true }
const FOLD_LAYOUT = {
  clientHeight: 300,
  lineHeight: 20,
  bodyHeight: (_el, { seq }) => (seq === 12 ? 500 : 40),
  fast: true,
}

const ROSTER = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1', { last_post_seq: 12 }),
  member('verifier', { role: 'verifier' }),
]

// Short 12-post fixture for visit-parity probes: #12 cites #11, #3, #99; #11 & #12 match `alpha` from impl-1.
const REVIEW_POSTS = makePosts(12, (s) => {
  if (s === 11) return { author: 'impl-1', text: 'alpha post 11' }
  if (s === 12) return { author: 'impl-1', text: 'alpha see #11 and #3 and #99' }
  return null
})

const TINY_POSTS = [
  { author: 'coordinator', text: 'post 1' },
  { author: 'impl-1', text: 'alpha see #1' },
]

const FOLD_POSTS = makePosts(12, (s) =>
  s === 12 ? { author: 'impl-1', text: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') } : null,
)

const maxTop = (pane) => {
  const feed = req(pane, '[data-board-feed]')
  return Math.max(0, feed.scrollHeight - feed.clientHeight)
}
const markOf = (env, id = 'sw1') => env.ctx.storage.get(readMarkKey(id), null)

async function showBoard(env, pane, title = /Ship/) {
  for (let step = 0; step < 6 && absent(pane, '[data-board-feed]'); step++) {
    if (absent(pane, '[data-tab="board"]')) {
      if (hasButton(pane, title)) await click(button(pane, title))
    } else if (pane.querySelector('[data-tab="board"]').getAttribute('aria-selected') !== 'true') {
      await click(req(pane, '[data-tab="board"]'))
    }
    await env.tick()
  }
  req(pane, '[data-board-feed]')
  return pane
}

async function hostInZones(env, pane) {
  const render = env.fake.lastWorkspace().options.render
  let relocate = null
  function Zones() {
    const [zone, setZone] = React.useState(0)
    relocate = () => setZone((z) => z + 1)
    return React.createElement(React.Fragment, { key: zone }, render())
  }
  const zones = await mount(React.createElement(Zones))
  await unmount(pane)
  await showBoard(env, zones)
  return {
    pane: zones,
    async move() {
      const before = zones.querySelector('[data-board-feed]')
      await act(async () => { relocate() })
      assert.equal(before.isConnected, false, 'the zone move remounted the Board')
      return showBoard(env, zones)
    },
  }
}

async function moveWithGap(env, pane) {
  const render = env.fake.lastWorkspace().options.render
  await unmount(pane)
  await env.tick()
  await env.advance(3 * READ_MARK_DELAY_MS)
  return showBoard(env, await mount(render()))
}

async function openMovable(spec, { layout = LAYOUT, zoned = false } = {}) {
  const opened = await openBoard({ members: ROSTER, ...spec }, { layout })
  const env = opened.env
  const zones = zoned ? await hostInZones(env, opened.pane) : null
  const pane = zones ? zones.pane : opened.pane
  return {
    env,
    pane,
    remount: () => (zones ? zones.move() : moveWithGap(env, pane)),
  }
}

async function ensureFilterPanel(pane) {
  if (absent(pane, '[data-board-filter-panel]')) {
    await click(req(pane, '[data-board-filter-toggle]'))
  }
}

async function followChecked(pane) {
  await ensureFilterPanel(pane)
  return req(pane, '[data-board-follow]').getAttribute('aria-checked')
}

async function toggleFollowOff(pane) {
  await ensureFilterPanel(pane)
  if (req(pane, '[data-board-follow]').getAttribute('aria-checked') === 'true') {
    await click(req(pane, '[data-board-follow]'))
  }
  assert.equal(req(pane, '[data-board-follow]').getAttribute('aria-checked'), 'false', 'precondition: Follow is off')
}

function focusPaintOf(pane, seq) {
  const post = req(pane, `[data-board-feed] article[data-seq="${seq}"]`)
  const feed = req(pane, '[data-board-feed]')
  const feedRect = feed.getBoundingClientRect()
  const rect = post.getBoundingClientRect()
  const outline = post.style.outline || ''
  const background = post.style.background || ''
  return {
    visible: rect.top >= feedRect.top && rect.bottom <= feedRect.bottom,
    focusedAttr: post.getAttribute('data-focused'),
    hasAccentOutline: outline.includes('2px solid'),
    outlineCleared: outline === '' || outline === 'none',
    hasFocusedBackground: background.includes('--portal-surface-brand-card') || background.includes('--theme-accent-soft'),
    outline,
    background,
  }
}

const MOVES = [
  ['in one commit', true],
  ['with a gap', false],
]

// ── Finding A ─────────────────────────────────────────────────────────────────

test('Finding A: Back to filter before moving, tiny 2-post feed, and missing+search-edit keep the hold, and Resume ends it', async (t) => {
  for (const [kind, zoned] of MOVES) {
    await t.test(`A1 (12-post Back to filter -> move ${kind})`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: REVIEW_POSTS }, { zoned })
        env.ctx.storage.set(readMarkKey(), 1)

        await ensureFilterPanel(pane)
        await type(req(pane, '[data-board-search]'), 'alpha')
        await setScopeFrom(pane, 'impl-1')
        assert.equal(shownSeqs(pane).includes(3), false, `${kind}: #3 hidden by alpha + From @impl-1`)

        await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
        assertLanded(pane, 3, `${kind}: landed on #3`)
        assert.equal(jumpNotice(pane).actionText, 'Back to filter', `${kind}: Back to filter action shown`)

        await click(req(pane, '[data-board-jump-action="back"]'))
        assert.deepEqual(
          {
            query: req(pane, '[data-board-search]').value,
            hasScopeBar: !absent(pane, '[data-board-scope-bar]'),
            has3: shownSeqs(pane).includes(3),
            noticePresent: jumpNotice(pane).present,
          },
          { query: 'alpha', hasScopeBar: true, has3: false, noticePresent: false },
          `${kind}: Back to filter restores alpha + From @impl-1 before move`,
        )

        const moved = await remount()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            query: req(moved, '[data-board-search]').value,
            scopeCleared: absent(moved, '[data-board-scope-bar]'),
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
          },
          {
            query: '',
            scopeCleared: true,
            scrollTop: 900,
            maxTop: maxTop(moved),
            latestAbsent: false,
            mark: 1,
          },
          `${kind}: replacement opens unfiltered at the target #3, with Latest and the mark held at 1`,
        )

        await click(req(moved, '[data-board-resume]'))
        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
          },
          { scrollTop: 0, maxTop: maxTop(moved), latestAbsent: true, mark: 13 },
          `${kind}: arrival #13 stays at the newest edge with Latest absent and advances mark to 13`,
        )
      } finally {
        await teardown()
      }
    })
  }

  for (const [kind, zoned] of MOVES) {
    await t.test(`A2 (tiny 2-post feed Back to filter -> move ${kind})`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: TINY_POSTS }, { layout: TINY_LAYOUT, zoned })
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          { maxTop: maxTop(pane), mark: markOf(env) },
          { maxTop: 0, mark: 2 },
          `${kind}: tiny 2-post feed has no scrollbar and starts read at 2`,
        )

        await type(req(pane, '[data-board-search]'), 'alpha')
        assert.deepEqual(shownSeqs(pane), [2], `${kind}: #1 hidden by search alpha`)

        await click(req(pane, '[data-seq="2"] [data-seq-ref="1"]'))
        assertLanded(pane, 1, `${kind}: landed on #1`)
        await click(req(pane, '[data-board-jump-action="back"]'))
        assert.equal(req(pane, '[data-board-search]').value, 'alpha', `${kind}: Back to filter restores alpha`)

        const moved = await remount()
        await env.advance(2 * READ_MARK_DELAY_MS)
        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 3' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
          },
          { maxTop: 0, latestAbsent: true, mark: 2 },
          `${kind}: tiny feed after Back+move leaves arrival #3 unread until the reader resumes`,
        )
        assert.equal(textOf(req(moved, '[data-board-resume]')), 'Resume · 1 new')
        await click(req(moved, '[data-board-resume]'))
        await env.advance(READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 3, `${kind}: Resume marks arrival #3 read`)
      } finally {
        await teardown()
      }
    })
  }

  for (const [kind, zoned] of MOVES) {
    await t.test(`A3 (missing #99 -> edit search to alpha -> move ${kind})`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: REVIEW_POSTS }, { zoned })
        env.ctx.storage.set(readMarkKey(), 1)

        await click(req(pane, '[data-seq="12"] [data-seq-ref="99"]'))
        assert.equal(jumpNotice(pane).present, true, `${kind}: missing #99 notice shown`)
        await type(req(pane, '[data-board-search]'), 'alpha')
        assert.equal(jumpNotice(pane).present, false, `${kind}: search edit clears missing notice`)

        const moved = await remount()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            query: req(moved, '[data-board-search]').value,
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
          },
          {
            query: '',
            scrollTop: 0,
            maxTop: maxTop(moved),
            latestAbsent: true,
            mark: 1,
          },
          `${kind}: replacement stays at the newest edge, held like before the move`,
        )
        await click(req(moved, '[data-board-resume]'))
        await env.advance(READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 12, `${kind}: Resume advances the mark to 12`)
      } finally {
        await teardown()
      }
    })
  }
})

// ── Finding B ─────────────────────────────────────────────────────────────────

test('Finding B: a scrolled reader keeps the place; Follow-off/expand and Follow-off wheel release open at the newest edge with Follow on', async (t) => {
  for (const [kind, zoned] of MOVES) {
    await t.test(`B1 (read.away: scroll up to 420 with Follow on -> move ${kind})`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: REVIEW_POSTS }, { zoned })
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          { scrollTop: req(pane, '[data-board-feed]').scrollTop, maxTop: maxTop(pane), mark: markOf(env) },
          { scrollTop: 0, maxTop: 900, mark: 12 },
          `${kind}: starts read at 900/900`,
        )

        await scrollFeed(pane, 420)
        assert.equal(req(pane, '[data-board-feed]').scrollTop, 420, `${kind}: scrolled up to 420`)
        assert.equal(absent(pane, '[data-jump-latest]'), false, `${kind}: Latest shown while scrolled away`)

        const moved = await remount()
        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
            follow: await followChecked(moved),
          },
          { scrollTop: 620, maxTop: maxTop(moved), latestAbsent: false, mark: 12, follow: 'true' },
          `${kind}: replacement keeps the reading post in place below arrival #13 and the divider, with Latest, and marks nothing`,
        )
      } finally {
        await teardown()
      }
    })
  }

  for (const [kind, zoned] of MOVES) {
    await t.test(`B2 (read.off: at the newest edge, toggle Follow OFF -> move ${kind})`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: REVIEW_POSTS }, { zoned })
        await env.advance(READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 12, `${kind}: starts read at 12`)

        await toggleFollowOff(pane)
        assert.equal(req(pane, '[data-board-feed]').scrollTop, 0, `${kind}: stays at the newest edge`)

        const moved = await remount()
        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
            follow: await followChecked(moved),
          },
          { scrollTop: 0, maxTop: maxTop(moved), latestAbsent: true, mark: 13, follow: 'true' },
          `${kind}: replacement opens at the newest edge with Follow on, Latest absent, and marks #13`,
        )
      } finally {
        await teardown()
      }
    })
  }

  for (const [kind, zoned] of MOVES) {
    await t.test(`B3 (no jump, expand folded post -> move ${kind})`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: FOLD_POSTS }, { layout: FOLD_LAYOUT, zoned })
        await env.advance(READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 12, `${kind}: starts read at 12`)

        await click(req(pane, '[data-seq="12"] [data-post-fold="more"]'))
        assert.equal(await followChecked(pane), 'false', `${kind}: expanding folded post turns Follow off`)

        const moved = await remount()
        assert.deepEqual(
          {
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            follow: await followChecked(moved),
          },
          { scrollTop: 0, maxTop: maxTop(moved), latestAbsent: true, follow: 'true' },
          `${kind}: replacement after folded expand opens at the newest edge with Follow on and Latest absent`,
        )
      } finally {
        await teardown()
      }
    })
  }

  for (const [kind, zoned] of MOVES) {
    await t.test(`B4 (Follow-off wheel release -> move ${kind})`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: REVIEW_POSTS }, { zoned })
        env.ctx.storage.set(readMarkKey(), 1)

        await toggleFollowOff(pane)
        await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
        assertLanded(pane, 3, `${kind}: landed on #3 with Follow off`)
        await env.advance(2 * READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 1, `${kind}: mark held at 1 on #3`)

        await readerScrollFeed(pane, 0, 'wheel')
        await env.advance(READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 12, `${kind}: wheel to the newest edge releases hold and advances mark to 12`)

        const centerCalls = []
        const origScrollIntoView = HTMLElement.prototype.scrollIntoView
        HTMLElement.prototype.scrollIntoView = function trackedScrollIntoView(...args) {
          centerCalls.push(this.getAttribute?.('data-seq') ?? null)
          return origScrollIntoView.apply(this, args)
        }
        onTeardown(() => { HTMLElement.prototype.scrollIntoView = origScrollIntoView })

        const moved = await remount()
        assert.deepEqual(centerCalls, [], `${kind}: replacement does not re-center #3`)

        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            centerCalls,
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
            follow: await followChecked(moved),
          },
          {
            centerCalls: [],
            scrollTop: 0,
            maxTop: maxTop(moved),
            latestAbsent: true,
            mark: 13,
            follow: 'true',
          },
          `${kind}: Follow-off wheel release opens at the newest edge on move, Follow on, Latest absent, marks #13`,
        )
      } finally {
        await teardown()
      }
    })
  }
})

// ── Finding C ─────────────────────────────────────────────────────────────────

test('Finding C: a still-held jump in the replacement is released by the keyboard reaching the newest post', async (t) => {
  for (const [kind, zoned] of MOVES) {
    await t.test(`C1 (mixed: wheel partway to 430 -> move ${kind} -> Home releases the hold)`, async () => {
      try {
        const { env, pane, remount } = await openMovable({ posts: REVIEW_POSTS }, { zoned })
        env.ctx.storage.set(readMarkKey(), 1)

        await click(req(pane, '[data-seq="12"] [data-seq-ref="3"]'))
        assertLanded(pane, 3, `${kind}: landed on #3`)

        await readerScrollFeed(pane, 430, 'wheel')
        assert.equal(req(pane, '[data-board-feed]').scrollTop, 430, `${kind}: wheeled partway to 430 (off the newest edge)`)
        await env.advance(2 * READ_MARK_DELAY_MS)
        assert.deepEqual(
          { mark: markOf(env), latestAbsent: absent(pane, '[data-jump-latest]') },
          { mark: 1, latestAbsent: false },
          `${kind}: hold remains active before move`,
        )

        const moved = await remount()
        assertLanded(moved, 3, `${kind}: replacement re-focuses #3`)

        const target = document.activeElement ?? req(moved, '[data-board-feed]')
        await act(async () => {
          target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
        })
        await scrollFeed(moved, 0)

        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            scrollTop: req(moved, '[data-board-feed]').scrollTop,
            maxTop: maxTop(moved),
            latestAbsent: absent(moved, '[data-jump-latest]'),
            mark: markOf(env),
          },
          { scrollTop: 0, maxTop: maxTop(moved), latestAbsent: true, mark: 13 },
          `${kind}: the keyboard at the newest edge releases hold, follows the arrival and advances mark to 13`,
        )
      } finally {
        await teardown()
      }
    })
  }
})

// ── Finding D ─────────────────────────────────────────────────────────────────

test('Finding D: visible citation highlight parity on Latest, search edit, and Board tab reselect', async (t) => {
  await t.test('D1 (outline.latest: jump nearby #11 -> Latest keeps visible highlight)', async () => {
    try {
      const { pane } = await openBoard({ members: ROSTER, posts: REVIEW_POSTS }, { layout: LAYOUT })

      await click(req(pane, '[data-seq="12"] [data-seq-ref="11"]'))
      assertLanded(pane, 11, 'landed on #11')
      const before = focusPaintOf(pane, 11)
      assert.deepEqual(
        {
          focusedAttr: before.focusedAttr,
          hasAccentOutline: before.hasAccentOutline,
          hasFocusedBackground: before.hasFocusedBackground,
        },
        { focusedAttr: 'true', hasAccentOutline: true, hasFocusedBackground: true },
        'precondition: #11 shows focused attribute, 2px solid outline, and focused background',
      )

      assert.equal(absent(pane, '[data-jump-latest]'), false, 'floating Latest stays visible away from the newest edge while held')
      await click(req(pane, '[data-board-resume]'))
      const after = focusPaintOf(pane, 11)
      assert.deepEqual(
        {
          visible: after.visible,
          focusedAttr: after.focusedAttr,
          hasAccentOutline: after.hasAccentOutline,
          hasFocusedBackground: after.hasFocusedBackground,
        },
        { visible: true, focusedAttr: 'true', hasAccentOutline: true, hasFocusedBackground: true },
        'Latest keeps still-visible #11 highlighted with data-focused, 2px solid outline, and focused background',
      )
    } finally {
      await teardown()
    }
  })

  await t.test('D2 (outline.search: jump nearby #11 -> search alpha keeps visible highlight)', async () => {
    try {
      const { pane } = await openBoard({ members: ROSTER, posts: REVIEW_POSTS }, { layout: LAYOUT })

      await click(req(pane, '[data-seq="12"] [data-seq-ref="11"]'))
      assertLanded(pane, 11, 'landed on #11')

      await type(req(pane, '[data-board-search]'), 'alpha')
      const after = focusPaintOf(pane, 11)
      assert.deepEqual(
        {
          visible: after.visible,
          focusedAttr: after.focusedAttr,
          hasAccentOutline: after.hasAccentOutline,
          hasFocusedBackground: after.hasFocusedBackground,
        },
        { visible: true, focusedAttr: 'true', hasAccentOutline: true, hasFocusedBackground: true },
        'typing alpha keeps still-visible #11 highlighted with data-focused, 2px solid outline, and focused background',
      )
    } finally {
      await teardown()
    }
  })

  for (const [label, viaLatest] of [
    ['D3a (outline.reselect: directly after jump -> click Board tab clears #11 highlight)', false],
    ['D3b (outline.reselect: after Latest -> click Board tab clears #11 highlight)', true],
  ]) {
    await t.test(label, async () => {
      try {
        const { pane } = await openBoard({ members: ROSTER, posts: REVIEW_POSTS }, { layout: LAYOUT })

        await click(req(pane, '[data-seq="12"] [data-seq-ref="11"]'))
        assertLanded(pane, 11, `${label}: landed on #11`)
        if (viaLatest) {
          assert.equal(absent(pane, '[data-jump-latest]'), false, `${label}: floating Latest stays visible away from the newest edge while held`)
          await click(req(pane, '[data-board-resume]'))
          const mid = focusPaintOf(pane, 11)
          assert.deepEqual(
            { focusedAttr: mid.focusedAttr, hasAccentOutline: mid.hasAccentOutline },
            { focusedAttr: 'true', hasAccentOutline: true },
            `${label}: #11 still highlighted before reselecting Board tab`,
          )
        }

        await click(req(pane, '[data-tab="board"]'))
        const after = focusPaintOf(pane, 11)
        assert.deepEqual(
          {
            focusedAttr: after.focusedAttr,
            outlineCleared: after.outlineCleared,
            hasFocusedBackground: after.hasFocusedBackground,
          },
          { focusedAttr: null, outlineCleared: true, hasFocusedBackground: false },
          `${label}: clicking already-selected Board tab clears data-focused, outline, and focused background`,
        )
      } finally {
        await teardown()
      }
    })
  }
})
