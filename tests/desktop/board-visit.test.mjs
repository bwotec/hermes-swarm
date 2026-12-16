// Board visit lifecycle across close, zone move, minimize/restore,
// tab switch, Swarm switch, Latest/wheel release remounts, and transient detail error recovery.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { React, absent, act, button, click, hasButton, member, mount, textOf, unmount } from './harness.mjs'
import {
  READ_MARK_DELAY_MS,
  assertLanded,
  httpErr,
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
const ROSTER = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1', { last_post_seq: 12 }),
  member('verifier', { role: 'verifier' }),
]
const SHORT_POSTS = makePosts(12, (s) => (s === 12 ? { author: 'coordinator', text: 'see #2' } : null))
const LONG_POSTS = makePosts(230, (s) => (s === 230 ? { author: 'coordinator', text: 'see #3' } : null))

const maxTop = (pane) => {
  const feed = req(pane, '[data-board-feed]')
  return Math.max(0, feed.scrollHeight - feed.clientHeight)
}
const markOf = (env, id = 'sw1') => env.ctx.storage.get(`readMark.${id}`, null)

/** Bring the Board feed on screen: pick the Swarm row if needed, then the Board tab, ticking until mounted. */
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

/** Reopen through the status bar chip without resetting the active Swarm selection. */
async function reopenFromChip(env, title = /Ship/) {
  const chip = await mount(env.contribution('statusBar.right').render())
  await click(req(chip, 'button'))
  await env.tick()
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  return showBoard(env, pane, title)
}

/** Host tab drag to another zone: unmount and remount the same render under a new React key in one commit. */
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

/** Host minimize/restore or move with a gap: unmount without onClose, run clock and dwell, then remount. */
async function moveWithGap(env, pane) {
  const render = env.fake.lastWorkspace().options.render
  await unmount(pane)
  await env.tick()
  await env.advance(3 * READ_MARK_DELAY_MS)
  return showBoard(env, await mount(render()))
}

/** Open a 12-post Board (`#12` cites `#2`), seed `readMark.sw1 = 1`, jump to `#2`, and verify hold is active. */
async function openHeldShort({ zoned = false } = {}) {
  const opened = await openBoard({ members: ROSTER, posts: SHORT_POSTS }, { layout: LAYOUT })
  const env = opened.env
  const zones = zoned ? await hostInZones(env, opened.pane) : null
  const pane = zones ? zones.pane : opened.pane
  env.ctx.storage.set('readMark.sw1', 1)
  await click(req(pane, '[data-seq="12"] [data-seq-ref="2"]'))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.deepEqual(
    { mark: markOf(env), latestAbsent: absent(pane, '[data-jump-latest]') },
    { mark: 1, latestAbsent: false },
    'precondition: jump to #2 activates hold and keeps read mark at 1',
  )
  return {
    env,
    pane,
    remount: () => (zones ? zones.move() : moveWithGap(env, pane)),
  }
}

test('close via onClose and reopen from status chip clears hold, hides notice, and advances read mark', async () => {
  const { env, pane } = await openHeldShort()

  await act(async () => { env.fake.lastWorkspace().options.onClose() })
  await unmount(pane)
  await env.tick()

  const reopened = await reopenFromChip(env)
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(reopened, '[data-board-feed]').scrollTop === maxTop(reopened),
      latestAbsent: absent(reopened, '[data-jump-latest]'),
      noticePresent: jumpNotice(reopened).present,
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, noticePresent: false, mark: 12 },
    'reopened Board starts at bottom with no hold or notice and advances read mark to head',
  )

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(reopened, '[data-board-feed]').scrollTop === maxTop(reopened),
      latestAbsent: absent(reopened, '[data-jump-latest]'),
      noticePresent: jumpNotice(reopened).present,
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, noticePresent: false, mark: 13 },
    'new arrival after reopen stays at bottom and advances read mark to 13',
  )
})

test('move tab to another zone without onClose keeps an unreleased jump and preserves a released hold', async (t) => {
  await t.test('unreleased jump to #3 on a 230-post Board stays mounted, focused, active, and held', async () => {
    try {
      const opened = await openBoard({ members: ROSTER, posts: LONG_POSTS }, { layout: LAYOUT })
      const env = opened.env
      const zones = await hostInZones(env, opened.pane)
      env.ctx.storage.set('readMark.sw1', 1)

      await click(req(zones.pane, '[data-seq="230"] [data-seq-ref="3"]'))
      assertLanded(zones.pane, 3, 'before zone move')
      await env.advance(2 * READ_MARK_DELAY_MS)
      assert.equal(markOf(env), 1, 'mark stays 1 before zone move')

      const moved = await zones.move()
      assertLanded(moved, 3, 'after zone move')
      await env.advance(2 * READ_MARK_DELAY_MS)
      assert.deepEqual(
        { mark: markOf(env), latestAbsent: absent(moved, '[data-jump-latest]') },
        { mark: 1, latestAbsent: false },
        'read mark remains held after one-commit zone move',
      )
    } finally {
      await teardown()
    }
  })

  await t.test('released jump via Latest stays at bottom after zone move and advances read mark on arrival #13', async () => {
    try {
      const { env, pane, remount } = await openHeldShort({ zoned: true })
      await click(req(pane, '[data-jump-latest]'))
      await env.advance(READ_MARK_DELAY_MS)
      assert.deepEqual(
        { mark: markOf(env), latestAbsent: absent(pane, '[data-jump-latest]') },
        { mark: 12, latestAbsent: true },
        'Latest releases hold and advances mark to 12 before zone move',
      )

      const moved = await remount()
      env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
      await env.tick()
      await env.advance(READ_MARK_DELAY_MS)
      assert.deepEqual(
        {
          atBottom: req(moved, '[data-board-feed]').scrollTop === maxTop(moved),
          latestAbsent: absent(moved, '[data-jump-latest]'),
          mark: markOf(env),
        },
        { atBottom: true, latestAbsent: true, mark: 13 },
        'zone move after Latest release keeps Board at bottom with hold off and advances mark to 13',
      )
    } finally {
      await teardown()
    }
  })
})

test('minimize and restore without onClose keeps a released hold off and advances read mark to 13', async (t) => {
  const releases = [
    ['released via Latest', (pane) => click(req(pane, '[data-jump-latest]'))],
    ['released via wheel at bottom', (pane) => readerScrollFeed(pane, maxTop(pane), 'wheel')],
  ]
  for (const [label, release] of releases) {
    await t.test(label, async () => {
      try {
        const { env, pane, remount } = await openHeldShort()
        await release(pane)
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          { mark: markOf(env), latestAbsent: absent(pane, '[data-jump-latest]') },
          { mark: 12, latestAbsent: true },
          `${label}: hold released and mark advanced to 12 before minimize`,
        )

        const restored = await remount()
        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        assert.deepEqual(
          {
            atBottom: req(restored, '[data-board-feed]').scrollTop === maxTop(restored),
            latestAbsent: absent(restored, '[data-jump-latest]'),
            mark: markOf(env),
          },
          { atBottom: true, latestAbsent: true, mark: 13 },
          `${label}: restored pane stays at bottom with hold off and advances mark from 12 to 13`,
        )
      } finally {
        await teardown()
      }
    })
  }
})

test('switching to Overview and back to Board clears an active hold and advances read mark', async () => {
  const { env, pane } = await openHeldShort()

  await click(req(pane, '[data-tab="overview"]'))
  await click(req(pane, '[data-tab="board"]'))
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
      latestAbsent: absent(pane, '[data-jump-latest]'),
      noticePresent: jumpNotice(pane).present,
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, noticePresent: false, mark: 12 },
    'returning from Overview opens Board at bottom with hold cleared and advances mark to 12',
  )

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
      latestAbsent: absent(pane, '[data-jump-latest]'),
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, mark: 13 },
    'subsequent arrival #13 advances read mark cleanly after tab switch',
  )
})

test('switching Swarms clears the hold on the new Swarm and clears the old hold on return', async () => {
  const swarms = [
    { id: 'sw1', title: 'Ship', members: ROSTER, posts: SHORT_POSTS },
    { id: 'sw2', title: 'Verify', members: ROSTER, posts: makePosts(12) },
  ]
  const { env, pane } = await openBoard({}, { layout: LAYOUT, swarms, title: /Ship/ })
  env.ctx.storage.set('readMark.sw1', 1)
  env.ctx.storage.set('readMark.sw2', 1)

  await click(req(pane, '[data-seq="12"] [data-seq-ref="2"]'))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env, 'sw1'), 1, 'sw1 hold is active before Swarm switch')

  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw2"]'))
  await env.tick()
  await click(req(pane, '[data-tab="board"]'))
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
      latestAbsent: absent(pane, '[data-jump-latest]'),
      noticePresent: jumpNotice(pane).present,
      sw2Mark: markOf(env, 'sw2'),
      sw1Mark: markOf(env, 'sw1'),
    },
    { atBottom: true, latestAbsent: true, noticePresent: false, sw2Mark: 12, sw1Mark: 1 },
    'sw2 Board opens at bottom with no hold and advances sw2 read mark while leaving sw1 at 1',
  )

  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="board"]'))
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
      latestAbsent: absent(pane, '[data-jump-latest]'),
      noticePresent: jumpNotice(pane).present,
      sw1Mark: markOf(env, 'sw1'),
    },
    { atBottom: true, latestAbsent: true, noticePresent: false, sw1Mark: 12 },
    'returning to sw1 Board clears old hold and advances sw1 read mark to 12',
  )

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env, 'sw1'), 13, 'sw1 follows and marks post #13 after Swarm switch return')
})

test('Latest release on a 230-post Board survives remount without re-centering to #3', async (t) => {
  for (const [kind, zoned] of [['in one commit', true], ['with a gap', false]]) {
    await t.test(kind, async () => {
      try {
        const opened = await openBoard({ members: ROSTER, posts: LONG_POSTS }, { layout: LAYOUT })
        const env = opened.env
        const zones = zoned ? await hostInZones(env, opened.pane) : null
        const pane = zones ? zones.pane : opened.pane
        env.ctx.storage.set('readMark.sw1', 1)

        await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
        assertLanded(pane, 3, `${kind}: landed on #3`)
        await env.advance(2 * READ_MARK_DELAY_MS)
        assert.equal(markOf(env), 1, `${kind}: mark stays 1 while held on #3`)

        await click(req(pane, '[data-jump-latest]'))
        await env.advance(READ_MARK_DELAY_MS)
        const beforeSeqs = shownSeqs(pane)
        assert.deepEqual(
          {
            has230: beforeSeqs.includes(230),
            has3: beforeSeqs.includes(3),
            atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
            latestAbsent: absent(pane, '[data-jump-latest]'),
            mark: markOf(env),
          },
          { has230: true, has3: false, atBottom: true, latestAbsent: true, mark: 230 },
          `${kind}: Latest returns to #230 tail window and advances mark to 230`,
        )

        const remounted = await (zones ? zones.move() : moveWithGap(env, pane))
        env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 231' })
        await env.tick()
        await env.advance(READ_MARK_DELAY_MS)
        const afterSeqs = shownSeqs(remounted)
        assert.deepEqual(
          {
            has231: afterSeqs.includes(231),
            has3: afterSeqs.includes(3),
            atBottom: req(remounted, '[data-board-feed]').scrollTop === maxTop(remounted),
            latestAbsent: absent(remounted, '[data-jump-latest]'),
            mark: markOf(env),
          },
          { has231: true, has3: false, atBottom: true, latestAbsent: true, mark: 231 },
          `${kind}: remount keeps #231 tail window, hides Latest, and advances mark to 231`,
        )
      } finally {
        await teardown()
      }
    })
  }
})

test('reader input release at bottom (wheel, touchmove, pointerdown) survives remount without onClose', async (t) => {
  for (const inputKind of ['wheel', 'touchmove', 'pointerdown']) {
    for (const [remountKind, zoned] of [['in one commit', true], ['with a gap', false]]) {
      await t.test(`${inputKind}, remount ${remountKind}`, async () => {
        try {
          const { env, pane, remount } = await openHeldShort({ zoned })
          await readerScrollFeed(pane, maxTop(pane), inputKind)
          await env.advance(READ_MARK_DELAY_MS)
          assert.deepEqual(
            { mark: markOf(env), latestAbsent: absent(pane, '[data-jump-latest]') },
            { mark: 12, latestAbsent: true },
            `${inputKind} (${remountKind}): at-bottom scroll releases hold and advances mark to 12`,
          )

          const remounted = await remount()
          env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
          await env.tick()
          await env.advance(READ_MARK_DELAY_MS)
          assert.deepEqual(
            {
              atBottom: req(remounted, '[data-board-feed]').scrollTop === maxTop(remounted),
              latestAbsent: absent(remounted, '[data-jump-latest]'),
              mark: markOf(env),
            },
            { atBottom: true, latestAbsent: true, mark: 13 },
            `${inputKind} (${remountKind}): hold does not return on remount and mark advances to 13`,
          )
        } finally {
          await teardown()
        }
      })
    }
  }
})

test('transient 503 detail error unmounts BoardTab to retry alert and recovery leaves no ghost hold', async () => {
  const { env, pane } = await openHeldShort()

  const origHandle = env.backend.handle.bind(env.backend)
  let failDetailOnce = true
  env.backend.handle = (p, opts) => {
    if (failDetailOnce && /^\/swarms\/sw1(?:\?|$)/.test(p)) {
      failDetailOnce = false
      throw httpErr(503, 'db_unavailable', 'down')
    }
    return origHandle(p, opts)
  }
  onTeardown(() => { env.backend.handle = origHandle })

  await env.tick()
  assert.deepEqual(
    {
      feedAbsent: absent(pane, '[data-board-feed]'),
      alertPresent: !absent(pane, '[role="alert"]'),
      retryingText: /Retrying\./.test(textOf(pane.querySelector('[role="alert"]'))),
      mark: markOf(env),
    },
    { feedAbsent: true, alertPresent: true, retryingText: true, mark: 1 },
    'transient 503 detail error unmounts BoardTab to retry alert',
  )

  await env.tick()
  assert.deepEqual(
    {
      alertAbsent: absent(pane, '[role="alert"]'),
      feedPresent: !absent(pane, '[data-board-feed]'),
    },
    { alertAbsent: true, feedPresent: true },
    'next poll recovers and remounts BoardTab',
  )

  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
      latestAbsent: absent(pane, '[data-jump-latest]'),
      noticePresent: jumpNotice(pane).present,
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, noticePresent: false, mark: 12 },
    'recovered BoardTab starts at bottom with no ghost hold and advances read mark to 12',
  )

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
      latestAbsent: absent(pane, '[data-jump-latest]'),
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, mark: 13 },
    'post-recovery arrival #13 advances read mark cleanly at bottom',
  )
})
