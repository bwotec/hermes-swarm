// Fix round 1 (R1/R2 + Option 2): visit-mark hold ends only on at-bottom scroll after wheel/touchmove/pointerdown, or Latest.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { React, absent, act, button, click, hasButton, member, mount, scrollFeed, type, unmount } from './harness.mjs'
import {
  READ_MARK_DELAY_MS,
  assertLanded,
  assertNotice,
  holdMessages,
  httpErr,
  jumpNotice,
  makePosts,
  onTeardown,
  openBoard,
  openSwarm,
  readerInput,
  readerScrollFeed,
  req,
  teardown,
} from './seq-jump.mjs'

afterEach(teardown)

const STALL = { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }
const ROSTER = [member('coordinator', { role: 'coordinator' }), member('impl-1', { last_post_seq: 12 })]
const maxTop = (pane) => { const f = req(pane, '[data-board-feed]'); return Math.max(0, f.scrollHeight - f.clientHeight) }
const markOf = (env) => env.ctx.storage.get('readMark.sw1', null)
const onlyGet = (env) => env.calls.every((c) => !c.opts?.method || c.opts.method === 'GET')

async function openShortStalled(special = null) {
  const { env, pane } = await openSwarm(
    { members: ROSTER, posts: makePosts(12, special), stall: STALL },
    { layout: { clientHeight: 300, postHeight: 100, fast: true } },
  )
  env.ctx.storage.set('readMark.sw1', 1)
  return { env, pane }
}

test('R1: jump to folding 35-line newest post keeps mark 1 across Stall pill, Members Last post, and Replay stamp', async (t) => {
  const longText = Array.from({ length: 35 }, (_, i) => `line ${i}`).join('\n')
  const origins = [
    ['Stall pill', async (pane) => req(pane, '[data-stall-pill]')],
    ['Members Last post', async (pane) => { await click(req(pane, '[data-tab="members"]')); return req(pane, '[data-member-control="last-post"]') }],
    ['Replay stamp', async (pane) => {
      await click(req(pane, '[data-tab="graph"]'))
      await click(req(pane, '[data-replay-control="back"]'))
      await type(req(pane, '[data-replay-slider]'), '12')
      return req(pane, '[data-replay-caption-seq]')
    }],
  ]

  for (const [label, pickOrigin] of origins) {
    await t.test(label, async () => {
      try {
        const { env, pane } = await openSwarm(
          { members: ROSTER, posts: makePosts(12, (s) => (s === 12 ? { author: 'impl-1', text: longText } : null)), stall: STALL },
          { layout: { clientHeight: 320, lineHeight: 20, bodyHeight: (_, { seq }) => (seq === 12 ? 700 : 42), fast: true } },
        )
        env.ctx.storage.set('readMark.sw1', 1)
        const orig = HTMLElement.prototype.scrollIntoView
        let delayed = false
        HTMLElement.prototype.scrollIntoView = function scrollIntoView() {
          const f = this.closest?.('[data-board-feed]')
          if (!f) return
          const r = this.getBoundingClientRect()
          const before = f.scrollTop
          f.scrollTop = before + r.top - f.getBoundingClientRect().top + (r.height - f.clientHeight) / 2
          delayed ||= before !== f.scrollTop
        }
        onTeardown(() => { HTMLElement.prototype.scrollIntoView = orig })

        const target = await pickOrigin(pane)
        target.focus()
        await click(target)
        if (delayed) await scrollFeed(pane, req(pane, '[data-board-feed]').scrollTop)
        await env.advance(2 * READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 1, `${label}: mark stays 1 after deferred fold scroll`)
        assert.equal(onlyGet(env), true, `${label}: only GET requests`)
      } finally {
        await teardown()
      }
    })
  }
})

test('R2: one-step reader scroll to bottom after arrival releases hold, hides Latest, and follows the next arrival', async () => {
  const { env, pane } = await openShortStalled()
  await click(req(pane, '[data-stall-pill]'))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 1, 'mark stays 1 after jump')

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()
  await readerScrollFeed(pane, maxTop(pane))
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 13, 'one-step reader scroll advances mark to 13')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Latest pill hides once reader scrolled to bottom')

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 14' })
  await env.tick()
  const feed = req(pane, '[data-board-feed]')
  assert.equal(feed.scrollTop, maxTop(pane), 'next arrival #14 is followed at bottom')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'Latest stays hidden while following')
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 14, 'followed arrival #14 advances mark after dwell')
})

test('control (no input): clamp scroll at bottom after arrival keeps mark 1', async () => {
  const { env, pane } = await openShortStalled()
  await click(req(pane, '[data-stall-pill]'))
  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()

  await scrollFeed(pane, maxTop(pane))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 1, 'clamp scroll without reader input leaves mark at 1')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'floating Latest hides at bottom while held')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume stays visible at bottom while held')
})

test('control (input kinds): wheel, touchmove, and pointerdown release hold; End key keeps hold until Latest', async () => {
  for (const kind of ['wheel', 'touchmove', 'pointerdown']) {
    const { env, pane } = await openShortStalled()
    await click(req(pane, '[data-stall-pill]'))
    env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
    await env.tick()
    await readerScrollFeed(pane, maxTop(pane), kind)
    await env.advance(READ_MARK_DELAY_MS)
    assert.equal(markOf(env), 13, `${kind}: releases hold and advances mark`)
    assert.equal(absent(pane, '[data-jump-latest]'), true, `${kind}: hides Latest`)
    await teardown()
  }

  // Option 2 keyboard case: End keydown + at-bottom scroll does not release hold; Latest releases it.
  const { env, pane } = await openShortStalled()
  await click(req(pane, '[data-stall-pill]'))
  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()
  const feed = req(pane, '[data-board-feed]')
  await act(async () => { feed.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
  await scrollFeed(pane, maxTop(pane))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 1, 'End key alone leaves mark at 1')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'floating Latest hides at bottom for keyboard reader')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume stays visible at bottom for keyboard reader')

  await click(req(pane, '[data-board-resume]'))
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 13, 'Latest advances mark to 13 after dwell')
  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 14' })
  await env.tick()
  assert.equal(feed.scrollTop, maxTop(pane), 'next arrival #14 is followed after Latest')
})

test('a new jump after reader input starts a fresh hold so a bottom clamp leaves mark 1', async () => {
  const { env, pane } = await openShortStalled((s) =>
    s === 2 ? { author: 'impl-1', text: 'see #12' } : s === 12 ? { author: 'coordinator', text: 'see #2' } : null,
  )
  await click(req(pane, '[data-tab="board"]'))
  await click(req(pane, '[data-seq="12"] [data-seq-ref="2"]'))
  await readerInput(pane, 'wheel')
  await scrollFeed(pane, 100)

  await click(req(pane, '[data-seq="2"] [data-seq-ref="12"]'))
  await scrollFeed(pane, maxTop(pane))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 1, 'second jump cleared prior reader input ref; bottom clamp keeps mark 1')
  assert.equal(absent(pane, '[data-jump-latest]'), true, 'floating Latest hides at bottom under fresh hold')
  assert.equal(absent(pane, '[data-board-resume]'), false, 'docked Resume stays visible at bottom under fresh hold')
})

// Fix round 2 (I3) and its review (M1): only the host's close (`onClose`) ends a jump, so a new visit reads
// normally ("New visit -> off"). A move unmounts and remounts the pane without `onClose` and keeps the jump.
const JUMP_LAYOUT = { clientHeight: 300, postHeight: 100, fast: true }
const JUMP_POSTS = makePosts(230, (s) => (s === 230 ? { author: 'coordinator', text: 'see #3' } : null))
const down = () => httpErr(503, 'db_unavailable', 'down')

/** Board at the bottom with mark 1; #230 cites #3, whose one page is held until the case settles it. */
async function citeWithHeldPage(pane, env) {
  env.ctx.storage.set('readMark.sw1', 1)
  const ctrl = holdMessages(env)
  await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
  ctrl.hold = false
  return ctrl
}

/** Bring the Board feed on screen: pick Ship when the pane shows the list, then the Board tab, and run the
 *  scheduled detail fetch until the feed renders. */
async function showBoard(env, pane) {
  for (let step = 0; step < 6 && absent(pane, '[data-board-feed]'); step++) {
    if (absent(pane, '[data-tab="board"]')) {
      if (hasButton(pane, /Ship/)) await click(button(pane, /Ship/))
    } else if (pane.querySelector('[data-tab="board"]').getAttribute('aria-selected') !== 'true') {
      await click(req(pane, '[data-tab="board"]'))
    }
    await env.tick()
  }
  req(pane, '[data-board-feed]')
  return pane
}

/** Reopen through the status chip: it opens the active Swarm without resetting the selection, so a jump the
 *  close left behind would still show (the palette row's `select(null)` would hide it). */
async function reopenFromChip(env) {
  const chip = await mount(env.contribution('statusBar.right').render())
  await click(req(chip, 'button'))
  await env.tick()
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  return showBoard(env, pane)
}

test('closing the pane through onClose ends a pending, failed or landed jump: reopened at bottom, the mark advances and no notice shows', async (t) => {
  const cases = [
    { label: 'pending, page delivered while closed', closed: (ctrl) => ctrl.releaseAll() },
    { label: 'pending, page refused while closed', closed: (ctrl) => ctrl.rejectAll(down()) },
    { label: 'failed before close', before: (ctrl) => ctrl.rejectAll(down()), notice: 'Could not load post #3.' },
    { label: 'landed before close', before: (ctrl) => ctrl.releaseAll() },
  ]
  for (const { label, before, closed, notice = '' } of cases) {
    await t.test(label, async () => {
      try {
        const { env, pane } = await openBoard({ posts: JUMP_POSTS }, { layout: JUMP_LAYOUT })
        const ctrl = await citeWithHeldPage(pane, env)
        if (before) await before(ctrl)
        assert.equal(jumpNotice(pane).text, notice, `${label}: notice before close`)
        await act(async () => { env.fake.lastWorkspace().options.onClose() })
        await unmount(pane)
        if (closed) await closed(ctrl)
        await env.tick()

        const reopened = await reopenFromChip(env)
        await scrollFeed(reopened, maxTop(reopened))
        await env.advance(3 * READ_MARK_DELAY_MS)
        assert.deepEqual(
          { mark: markOf(env), notice: jumpNotice(reopened).text },
          { mark: 230, notice: '' },
          `${label}: reopened Board at bottom advances the mark and shows no jump notice`,
        )
      } finally {
        await teardown()
      }
    })
  }
})

/** The host's tab drag to another zone: the same render under a new key, unmounted and remounted in one commit. */
async function hostInZones(env, pane) {
  const render = env.fake.lastWorkspace().options.render
  let relocate = null
  function Zones() {
    const [zone, setZone] = React.useState(0)
    relocate = () => setZone((z) => z + 1)
    return React.createElement(React.Fragment, { key: zone }, render())
  }
  const zones = await mount(React.createElement(Zones))
  await unmount(pane) // the Zones copy stays mounted, so this unmount is not the last
  await showBoard(env, zones)
  return {
    pane: zones,
    async move() {
      const before = zones.querySelector('[data-board-feed]')
      await act(async () => { relocate() })
      assert.equal(before.isConnected, false, 'the move remounted the Board')
      return showBoard(env, zones)
    },
  }
}

/** A move with a gap: the host unmounts the pane, its clock runs, then it mounts the same render again. */
async function moveWithGap(env, pane) {
  const render = env.fake.lastWorkspace().options.render
  await unmount(pane)
  await env.tick()
  await env.advance(3 * READ_MARK_DELAY_MS)
  return showBoard(env, await mount(render()))
}

test('moving the pane without onClose keeps the jump: a failed jump keeps its notice and a working Retry, a landed one keeps the focus', async (t) => {
  const moves = [
    {
      kind: 'in one commit',
      async open() {
        const opened = await openBoard({ posts: JUMP_POSTS }, { layout: JUMP_LAYOUT })
        const zones = await hostInZones(opened.env, opened.pane)
        return { env: opened.env, pane: zones.pane, move: () => zones.move() }
      },
    },
    {
      kind: 'with a gap',
      async open() {
        const { env, pane } = await openBoard({ posts: JUMP_POSTS }, { layout: JUMP_LAYOUT })
        return { env, pane, move: () => moveWithGap(env, pane) }
      },
    },
  ]
  for (const { kind, open } of moves) {
    await t.test(`failed, moved ${kind}`, async () => {
      try {
        const { env, pane, move } = await open()
        const ctrl = await citeWithHeldPage(pane, env)
        await ctrl.rejectAll(down())
        assertNotice(pane, 'Could not load post #3.', 'Retry', `failed before the move ${kind}`)
        const moved = await move()
        assertNotice(moved, 'Could not load post #3.', 'Retry', `failed after the move ${kind}`)
        await click(req(moved, '[data-board-jump-notice] [data-board-jump-action]'))
        assertLanded(moved, 3, `Retry after the move ${kind}`)
      } finally {
        await teardown()
      }
    })
    await t.test(`landed, moved ${kind}`, async () => {
      try {
        const { env, pane, move } = await open()
        const ctrl = await citeWithHeldPage(pane, env)
        await ctrl.releaseAll()
        assertLanded(pane, 3, `landed before the move ${kind}`)
        const moved = await move()
        assertLanded(moved, 3, `landed after the move ${kind}`)
      } finally {
        await teardown()
      }
    })
  }
})
