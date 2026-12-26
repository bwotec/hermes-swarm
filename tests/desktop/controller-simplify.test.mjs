// Controller single-flight history pagination,
// stale-scope isolation across Swarm and profile switches, unchanged-poll history stability,
// and held-visit reset across all detail.error paths.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'

import { absent, act, button, click, fakeBackend, member, readMarkKey, settle, textOf, type } from './harness.mjs'
import {
  READ_MARK_DELAY_MS,
  assertLanded,
  beforeSeqs,
  holdMessages,
  httpErr,
  jumpNotice,
  makePosts,
  messagesCalls,
  onTeardown,
  openBoard,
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

const controllerOf = (env) => env.contribution('statusBar.right').render().props.value
const markOf = (env, id = 'sw1') => env.ctx.storage.get(readMarkKey(id), null)
const maxTop = (pane) => {
  const feed = req(pane, '[data-board-feed]')
  return Math.max(0, feed.scrollHeight - feed.clientHeight)
}

function taggedPosts(count, tag, special = null) {
  return makePosts(count, (seq) => {
    const custom = special?.(seq)
    if (custom) return custom
    return { author: seq % 2 === 1 ? 'coordinator' : 'impl-1', text: `${tag} post ${seq}` }
  })
}

async function switchToSwarmBoard(env, pane, swarmId) {
  await click(button(pane, 'Swarms'))
  await click(req(pane, `[data-swarm-row="${swarmId}"]`))
  await env.tick()
  await click(req(pane, '[data-tab="board"]'))
}

async function openHeldBoard() {
  const { env, pane } = await openBoard({ members: ROSTER, posts: SHORT_POSTS }, { layout: LAYOUT })
  env.ctx.storage.set(readMarkKey(), 1)
  await click(req(pane, '[data-seq="12"] [data-seq-ref="2"]'))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.deepEqual(
    { mark: markOf(env), latestAbsent: absent(pane, '[data-jump-latest]') },
    { mark: 1, latestAbsent: false },
    'precondition: jump to #2 activates held visit and keeps read mark at 1',
  )
  return { env, pane }
}

async function assertRecoveredWithoutGhostHold(env, pane, label) {
  await env.tick()
  assert.deepEqual(
    {
      alertAbsent: absent(pane, '[role="alert"]'),
      feedPresent: !absent(pane, '[data-board-feed]'),
    },
    { alertAbsent: true, feedPresent: true },
    `${label}: next poll recovers and remounts BoardTab`,
  )

  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === 0,
      latestAbsent: absent(pane, '[data-jump-latest]'),
      noticePresent: jumpNotice(pane).present,
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, noticePresent: false, mark: 12 },
    `${label}: recovered Board opens at the newest edge with no ghost hold and advances mark to 12`,
  )

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 13' })
  await env.tick()
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === 0,
      latestAbsent: absent(pane, '[data-jump-latest]'),
      mark: markOf(env),
    },
    { atBottom: true, latestAbsent: true, mark: 13 },
    `${label}: arrival #13 advances read mark cleanly after recovery`,
  )
}

// -- 1. Stale page responses after Swarm and profile switches ---------------------------------

describe('1. stale page responses after Swarm or profile switches land nowhere and do not block new loads', () => {
  test('Swarm switch: in-flight Load earlier from Alpha does not block Beta Load earlier and lands nowhere when released late', async () => {
    try {
      const swarms = [
        {
          id: 'sw-a',
          title: 'Alpha',
          members: ROSTER,
          posts: taggedPosts(250, 'alpha', (s) => (s === 10 ? { author: 'impl-1', text: 'ALPHA-OLD-SECRET' } : null)),
        },
        {
          id: 'sw-b',
          title: 'Beta',
          members: ROSTER,
          posts: taggedPosts(250, 'beta', (s) => (s === 10 ? { author: 'impl-1', text: 'BETA-OLD-UNIQUE' } : null)),
        },
      ]
      const { env, pane } = await openBoard({}, { swarms, title: /Alpha/ })
      const app = controllerOf(env)

      const holdA = holdMessages(env, (p) => p.includes('/swarms/sw-a/messages'))
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.equal(holdA.count(), 1, 'Alpha Load earlier request is held in flight')

      await switchToSwarmBoard(env, pane, 'sw-b')
      assert.deepEqual(
        {
          id: app.store.get().history?.id ?? null,
          count: app.store.get().history?.messages?.length ?? 0,
          ranges: app.store.get().history?.ranges ?? null,
        },
        { id: 'sw-b', count: 200, ranges: [[51, 250]] },
        'Beta starts with its own 200-post tail history',
      )

      env.clearCalls()
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      const betaHistory = app.store.get().history
      assert.deepEqual(
        {
          betaBeforeSeqs: beforeSeqs(env),
          earlierState: pane.querySelector('[data-board-earlier]')?.getAttribute('data-state') ?? 'gone',
          id: betaHistory?.id ?? null,
          count: betaHistory?.messages?.length ?? 0,
          ranges: betaHistory?.ranges ?? null,
          seq10: betaHistory?.messages?.find((m) => m.seq === 10)?.text ?? null,
        },
        {
          betaBeforeSeqs: [51],
          earlierState: 'gone',
          id: 'sw-b',
          count: 250,
          ranges: [[0, 250]],
          seq10: 'BETA-OLD-UNIQUE',
        },
        'Beta Load earlier succeeds immediately while Alpha request is still in flight',
      )

      await holdA.releaseAll()
      const afterRelease = app.store.get().history
      assert.deepEqual(
        {
          id: afterRelease?.id ?? null,
          count: afterRelease?.messages?.length ?? 0,
          ranges: afterRelease?.ranges ?? null,
          seq10: afterRelease?.messages?.find((m) => m.seq === 10)?.text ?? null,
          hasAlphaSecret: (afterRelease?.messages ?? []).some((m) => m.text.includes('ALPHA-OLD-SECRET')),
        },
        {
          id: 'sw-b',
          count: 250,
          ranges: [[0, 250]],
          seq10: 'BETA-OLD-UNIQUE',
          hasAlphaSecret: false,
        },
        'late Alpha response leaves Beta history.messages and history.ranges untouched',
      )
    } finally {
      await teardown()
    }
  })

  test('Swarm switch: in-flight Load earlier from Alpha does not stall Beta #seq jump and lands nowhere when released late', async () => {
    try {
      const swarms = [
        {
          id: 'sw-a',
          title: 'Alpha',
          members: ROSTER,
          posts: taggedPosts(250, 'alpha', (s) => (s === 10 ? { author: 'impl-1', text: 'ALPHA-OLD-SECRET' } : null)),
        },
        {
          id: 'sw-b',
          title: 'Beta',
          members: ROSTER,
          posts: taggedPosts(250, 'beta', (s) =>
            s === 250
              ? { author: 'coordinator', text: 'see #10' }
              : s === 10
                ? { author: 'impl-1', text: 'BETA-JUMP-TARGET' }
                : null,
          ),
        },
      ]
      const { env, pane } = await openBoard({}, { swarms, title: /Alpha/ })
      const app = controllerOf(env)

      const holdA = holdMessages(env, (p) => p.includes('/swarms/sw-a/messages'))
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.equal(holdA.count(), 1, 'Alpha Load earlier request is held in flight')

      await switchToSwarmBoard(env, pane, 'sw-b')
      env.clearCalls()
      await click(req(pane, '[data-seq="250"] [data-seq-ref="10"]'))
      assert.deepEqual(beforeSeqs(env), [51], 'Beta #seq jump fetches before_seq=51 immediately without waiting on Alpha')
      assertLanded(pane, 10, 'Beta #seq jump lands on #10 while Alpha request is still in flight')

      await holdA.releaseAll()
      const afterRelease = app.store.get().history
      assert.deepEqual(
        {
          id: afterRelease?.id ?? null,
          count: afterRelease?.messages?.length ?? 0,
          ranges: afterRelease?.ranges ?? null,
          seq10: afterRelease?.messages?.find((m) => m.seq === 10)?.text ?? null,
          hasAlphaSecret: (afterRelease?.messages ?? []).some((m) => m.text.includes('ALPHA-OLD-SECRET')),
        },
        {
          id: 'sw-b',
          count: 250,
          ranges: [[0, 250]],
          seq10: 'BETA-JUMP-TARGET',
          hasAlphaSecret: false,
        },
        'late Alpha response leaves Beta jump and history intact',
      )
    } finally {
      await teardown()
    }
  })

  test('Swarm switch: stale #seq jump page and stale same-Swarm re-entry page land nowhere and allow subsequent loads', async () => {
    try {
      const swarms = [
        {
          id: 'sw-a',
          title: 'Alpha',
          members: ROSTER,
          posts: taggedPosts(250, 'alpha', (s) =>
            s === 250
              ? { author: 'coordinator', text: 'see #10' }
              : s === 10
                ? { author: 'impl-1', text: 'ALPHA-JUMP-SECRET' }
                : null,
          ),
        },
        {
          id: 'sw-b',
          title: 'Beta',
          members: ROSTER,
          posts: taggedPosts(250, 'beta', (s) => (s === 10 ? { author: 'impl-1', text: 'BETA-FRESH-POST' } : null)),
        },
      ]
      const { env, pane } = await openBoard({}, { swarms, title: /Alpha/ })
      const app = controllerOf(env)

      const holdA = holdMessages(env, (p) => p.includes('/swarms/sw-a/messages'))
      await click(req(pane, '[data-seq="250"] [data-seq-ref="10"]'))
      assert.equal(holdA.count(), 1, 'Alpha jump page is held in flight')

      await switchToSwarmBoard(env, pane, 'sw-b')
      await holdA.releaseAll()
      holdA.restore()

      assert.deepEqual(
        {
          id: app.store.get().history?.id ?? null,
          count: app.store.get().history?.messages?.length ?? 0,
          ranges: app.store.get().history?.ranges ?? null,
          hasAlphaSecret: (app.store.get().history?.messages ?? []).some((m) => m.text.includes('ALPHA-JUMP-SECRET')),
          noticePresent: jumpNotice(pane).present,
        },
        { id: 'sw-b', count: 200, ranges: [[51, 250]], hasAlphaSecret: false, noticePresent: false },
        'late Alpha jump page lands nowhere on Beta',
      )

      // Same-Swarm re-entry (Beta -> Alpha -> Beta): stale Beta page from earlier selection epoch lands nowhere.
      const holdB = holdMessages(env, (p) => p.includes('/swarms/sw-b/messages'))
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.equal(holdB.count(), 1, 'Beta Load earlier page is held in flight')

      await switchToSwarmBoard(env, pane, 'sw-a')
      await switchToSwarmBoard(env, pane, 'sw-b')
      await holdB.releaseAll()
      holdB.restore()

      assert.deepEqual(
        {
          id: app.store.get().history?.id ?? null,
          count: app.store.get().history?.messages?.length ?? 0,
          ranges: app.store.get().history?.ranges ?? null,
        },
        { id: 'sw-b', count: 200, ranges: [[51, 250]] },
        'stale same-Swarm Beta page from previous selection epoch lands nowhere',
      )

      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.deepEqual(
        {
          count: app.store.get().history?.messages?.length ?? 0,
          ranges: app.store.get().history?.ranges ?? null,
          seq10: app.store.get().history?.messages?.find((m) => m.seq === 10)?.text ?? null,
        },
        { count: 250, ranges: [[0, 250]], seq10: 'BETA-FRESH-POST' },
        'subsequent Load earlier on Beta succeeds cleanly',
      )
    } finally {
      await teardown()
    }
  })

  test('profile switch: in-flight Load earlier from default does not block work Load earlier and lands nowhere when released late', async () => {
    try {
      const defaultPosts = taggedPosts(250, 'default', (s) =>
        s === 10 ? { author: 'impl-1', text: 'DEFAULT-PROFILE-SECRET' } : null,
      )
      const { env, pane } = await openBoard(
        { members: ROSTER, posts: defaultPosts },
        { swarms: [{ id: 'sw1', title: 'Default Swarm', members: ROSTER, posts: defaultPosts }], title: /Default Swarm/ },
      )
      const app = controllerOf(env)

      const holdDefault = holdMessages(env)
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.equal(holdDefault.count(), 1, 'default profile Load earlier is held in flight')

      const workPosts = taggedPosts(250, 'work', (s) =>
        s === 10 ? { author: 'impl-1', text: 'WORK-PROFILE-DATA' } : null,
      )
      const workBackend = fakeBackend({
        swarms: [{ id: 'sw1', title: 'Work Swarm', members: ROSTER, posts: workPosts }],
      })
      env.backend.handle = workBackend.handle
      await act(async () => env.fake.profile.set('work'))
      await env.tick()
      await click(button(pane, /Work Swarm/))
      await env.tick()
      await click(req(pane, '[data-tab="board"]'))

      assert.deepEqual(
        {
          id: app.store.get().history?.id ?? null,
          count: app.store.get().history?.messages?.length ?? 0,
          ranges: app.store.get().history?.ranges ?? null,
        },
        { id: 'sw1', count: 200, ranges: [[51, 250]] },
        'work profile starts with fresh 200-post tail history for same Swarm id',
      )

      env.clearCalls()
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      const workHistory = app.store.get().history
      assert.deepEqual(
        {
          workBeforeSeqs: beforeSeqs(env),
          earlierState: pane.querySelector('[data-board-earlier]')?.getAttribute('data-state') ?? 'gone',
          count: workHistory?.messages?.length ?? 0,
          ranges: workHistory?.ranges ?? null,
          seq10: workHistory?.messages?.find((m) => m.seq === 10)?.text ?? null,
        },
        {
          workBeforeSeqs: [51],
          earlierState: 'gone',
          count: 250,
          ranges: [[0, 250]],
          seq10: 'WORK-PROFILE-DATA',
        },
        'work profile Load earlier succeeds immediately while default profile request is still in flight',
      )

      await holdDefault.releaseAll()
      const afterRelease = app.store.get().history
      assert.deepEqual(
        {
          count: afterRelease?.messages?.length ?? 0,
          ranges: afterRelease?.ranges ?? null,
          seq10: afterRelease?.messages?.find((m) => m.seq === 10)?.text ?? null,
          hasDefaultSecret: (afterRelease?.messages ?? []).some((m) => m.text.includes('DEFAULT-PROFILE-SECRET')),
        },
        {
          count: 250,
          ranges: [[0, 250]],
          seq10: 'WORK-PROFILE-DATA',
          hasDefaultSecret: false,
        },
        'late default profile response lands nowhere after work profile switch',
      )
    } finally {
      await teardown()
    }
  })

  test('profile switch: stale #seq jump page from default lands nowhere on work (same Swarm id) and allows subsequent loads', async () => {
    try {
      const defaultPosts = taggedPosts(250, 'default', (s) =>
        s === 250
          ? { author: 'coordinator', text: 'see #10' }
          : s === 10
            ? { author: 'impl-1', text: 'DEFAULT-JUMP-SECRET' }
            : null,
      )
      const { env, pane } = await openBoard(
        {},
        { swarms: [{ id: 'sw1', title: 'Default Swarm', members: ROSTER, posts: defaultPosts }], title: /Default Swarm/ },
      )
      const app = controllerOf(env)

      const holdDefault = holdMessages(env)
      await click(req(pane, '[data-seq="250"] [data-seq-ref="10"]'))
      assert.equal(holdDefault.count(), 1, 'default profile jump page is held in flight')

      const workPosts = taggedPosts(250, 'work', (s) =>
        s === 10 ? { author: 'impl-1', text: 'WORK-AFTER-STALE' } : null,
      )
      const workBackend = fakeBackend({
        swarms: [{ id: 'sw1', title: 'Work Swarm', members: ROSTER, posts: workPosts }],
      })
      env.backend.handle = workBackend.handle
      await act(async () => env.fake.profile.set('work'))
      await env.tick()
      await click(button(pane, /Work Swarm/))
      await env.tick()
      await click(req(pane, '[data-tab="board"]'))

      await holdDefault.releaseAll()
      assert.deepEqual(
        {
          id: app.store.get().history?.id ?? null,
          count: app.store.get().history?.messages?.length ?? 0,
          ranges: app.store.get().history?.ranges ?? null,
          hasDefaultSecret: (app.store.get().history?.messages ?? []).some((m) => m.text.includes('DEFAULT-JUMP-SECRET')),
          noticePresent: jumpNotice(pane).present,
        },
        { id: 'sw1', count: 200, ranges: [[51, 250]], hasDefaultSecret: false, noticePresent: false },
        'late default jump page lands nowhere on work profile',
      )

      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.deepEqual(
        {
          count: app.store.get().history?.messages?.length ?? 0,
          ranges: app.store.get().history?.ranges ?? null,
          seq10: app.store.get().history?.messages?.find((m) => m.seq === 10)?.text ?? null,
        },
        { count: 250, ranges: [[0, 250]], seq10: 'WORK-AFTER-STALE' },
        'subsequent Load earlier on work profile succeeds cleanly',
      )
    } finally {
      await teardown()
    }
  })
})

// -- 2. Single-flight coalescing across #seq jump, Load earlier, and loadFullHistory ----------

describe('2. concurrent #seq jump, Load earlier, and full-history requests coalesce into one single-flight page fetch', () => {
  test('#seq jump during in-flight Load earlier (target in first page #150) sends one before_seq=201 fetch and lands', async () => {
    try {
      const posts = makePosts(400, (s) => (s === 400 ? { author: 'coordinator', text: 'see #150' } : null))
      const { env, pane } = await openBoard({ members: ROSTER, posts })
      const app = controllerOf(env)
      const ctrl = holdMessages(env)

      env.clearCalls()
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.deepEqual({ seqs: beforeSeqs(env), held: ctrl.count() }, { seqs: [201], held: 1 })

      await click(req(pane, '[data-seq="400"] [data-seq-ref="150"]'))
      assert.deepEqual(
        { seqs: beforeSeqs(env), held: ctrl.count() },
        { seqs: [201], held: 1 },
        'jump during in-flight Load earlier issues no duplicate before_seq=201 request',
      )

      await ctrl.releaseAll()
      assert.deepEqual(beforeSeqs(env), [201], 'total /messages calls stayed at one before_seq=201 fetch')
      assertLanded(pane, 150, '#150 landed from the coalesced Load earlier page')
      assert.deepEqual(app.store.get().history?.ranges ?? null, [[101, 400]])
    } finally {
      await teardown()
    }
  })

  test('#seq jump during in-flight Load earlier (target on second page #50) coalesces before_seq=201 then fetches before_seq=101 once', async () => {
    try {
      const posts = makePosts(400, (s) => (s === 400 ? { author: 'coordinator', text: 'see #50' } : null))
      const { env, pane } = await openBoard({ members: ROSTER, posts })
      const app = controllerOf(env)
      const ctrl = holdMessages(env)

      env.clearCalls()
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      await click(req(pane, '[data-seq="400"] [data-seq-ref="50"]'))
      assert.deepEqual(
        { seqs: beforeSeqs(env), held: ctrl.count() },
        { seqs: [201], held: 1 },
        'only one before_seq=201 fetch is in flight',
      )

      await ctrl.releaseNext()
      assert.deepEqual(
        { seqs: beforeSeqs(env), held: ctrl.count() },
        { seqs: [201, 101], held: 1 },
        'after coalesced before_seq=201 resolves, jump advances directly to before_seq=101',
      )

      await ctrl.releaseAll()
      assert.deepEqual(beforeSeqs(env), [201, 101], 'no duplicate before_seq across both pages')
      assertLanded(pane, 50, '#50 landed after continuing past the coalesced first page')
      assert.deepEqual(app.store.get().history?.ranges ?? null, [[0, 400]])
    } finally {
      await teardown()
    }
  })

  test('Load earlier during in-flight #seq jump coalesces onto the single in-flight before_seq=201 fetch', async () => {
    try {
      const posts = makePosts(400, (s) => (s === 400 ? { author: 'coordinator', text: 'see #150' } : null))
      const { env, pane } = await openBoard({ members: ROSTER, posts })
      const app = controllerOf(env)
      const ctrl = holdMessages(env)

      env.clearCalls()
      await click(req(pane, '[data-seq="400"] [data-seq-ref="150"]'))
      assert.deepEqual({ seqs: beforeSeqs(env), held: ctrl.count() }, { seqs: [201], held: 1 })

      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.deepEqual(
        { seqs: beforeSeqs(env), held: ctrl.count() },
        { seqs: [201], held: 1 },
        'Load earlier coalesces onto the in-flight jump page rather than issuing a duplicate before_seq=201',
      )

      await ctrl.releaseAll()
      assert.deepEqual(
        {
          seqs: beforeSeqs(env),
          ranges: app.store.get().history?.ranges ?? null,
          earlierState: req(pane, '[data-board-earlier]').getAttribute('data-state'),
          firstShown: shownSeqs(pane)[0] ?? null,
          targetFocused: pane.querySelector('[data-seq="150"]')?.getAttribute('data-focused') ?? null,
        },
        {
          seqs: [201],
          ranges: [[101, 400]],
          earlierState: 'idle',
          firstShown: 300,
          targetFocused: null,
        },
        'single coalesced page populates Load earlier without focusing the cancelled jump target',
      )
    } finally {
      await teardown()
    }
  })

  test('Board search (loadFullHistory) during in-flight Load earlier coalesces onto the single in-flight before_seq=151 fetch', async () => {
    try {
      const posts = makePosts(350, (s) => (s === 12 ? { author: 'verifier', text: 'ancient-needle' } : null))
      const { env, pane } = await openBoard({ members: ROSTER, posts })
      const app = controllerOf(env)
      const ctrl = holdMessages(env)

      env.clearCalls()
      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      assert.deepEqual({ seqs: beforeSeqs(env), held: ctrl.count() }, { seqs: [151], held: 1 })

      await type(req(pane, '[data-board-search]'), 'ancient-needle')
      assert.deepEqual(
        { seqs: beforeSeqs(env), held: ctrl.count() },
        { seqs: [151], held: 1 },
        'loadFullHistory coalesces onto the in-flight Load earlier before_seq=151 fetch',
      )

      await ctrl.releaseNext()
      assert.deepEqual(
        { seqs: beforeSeqs(env), held: ctrl.count() },
        { seqs: [151, 51], held: 1 },
        'after coalesced 151 resolves, loadFullHistory requests before_seq=51 once',
      )

      await ctrl.releaseAll()
      assert.deepEqual(
        {
          seqs: beforeSeqs(env),
          shown: shownSeqs(pane),
          ranges: app.store.get().history?.ranges ?? null,
          complete: Boolean(app.store.get().history?.complete),
        },
        {
          seqs: [151, 51],
          shown: [12],
          ranges: [[0, 350]],
          complete: true,
        },
        'coalesced search finishes full history with zero duplicate page fetches',
      )
    } finally {
      await teardown()
    }
  })
})

// -- 3. Unchanged polls do not rebuild store.get().history ------------------------------------

describe('3. unchanged polls (unchanged: true) do not rebuild store.get().history, while newer posts still update it', () => {
  test('unchanged polls keep history, history.messages, and history.ranges identity intact, even when stall updates', async () => {
    try {
      const { env, pane } = await openBoard({ members: ROSTER, posts: makePosts(250) })
      const app = controllerOf(env)

      await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
      const h0 = app.store.get().history
      const m0 = h0?.messages
      const r0 = h0?.ranges
      assert.deepEqual(
        { hasHistory: Boolean(h0), count: m0?.length ?? 0, ranges: r0 ?? null },
        { hasHistory: true, count: 250, ranges: [[0, 250]] },
        'precondition: full 250-post history is loaded',
      )

      env.clearCalls()
      await env.tick()
      await env.tick()
      const detailPolls = env.paths().filter((p) => p.startsWith('/swarms/sw1?'))
      const hAfterUnchanged = app.store.get().history
      assert.deepEqual(
        {
          polledDetail: detailPolls.length >= 2,
          messagesCalls: messagesCalls(env).length,
          historySame: hAfterUnchanged === h0,
          messagesSame: hAfterUnchanged?.messages === m0,
          rangesSame: hAfterUnchanged?.ranges === r0,
        },
        {
          polledDetail: true,
          messagesCalls: 0,
          historySame: true,
          messagesSame: true,
          rangesSame: true,
        },
        'unchanged: true polls must not rebuild store.get().history or its messages/ranges arrays',
      )

      // Backend returns unchanged: true with updated derived stall (as real Hermes does as idle_seconds ticks).
      env.backend.setStall('sw1', { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600 })
      await env.tick()
      const hAfterStall = app.store.get().history
      assert.deepEqual(
        {
          stalled: Boolean(app.store.get().detail?.stall?.stalled),
          idleSeconds: app.store.get().detail?.stall?.idle_seconds ?? null,
          historySame: hAfterStall === h0,
          messagesSame: hAfterStall?.messages === m0,
          rangesSame: hAfterStall?.ranges === r0,
        },
        {
          stalled: true,
          idleSeconds: 900,
          historySame: true,
          messagesSame: true,
          rangesSame: true,
        },
        'derived stall updates on unchanged: true poll without rebuilding store.get().history',
      )
    } finally {
      await teardown()
    }
  })

  test('a newer post on a changed poll updates history normally, and the next unchanged poll stops churning again', async () => {
    try {
      const { env, pane } = await openBoard({ members: ROSTER, posts: makePosts(250) })
      const app = controllerOf(env)

      const h0 = app.store.get().history
      const m0 = h0?.messages
      assert.deepEqual(
        { hasHistory: Boolean(h0), count: m0?.length ?? 0, ranges: h0?.ranges ?? null },
        { hasHistory: true, count: 200, ranges: [[51, 250]] },
      )

      await env.tick()
      assert.deepEqual(
        {
          historySame: app.store.get().history === h0,
          messagesSame: app.store.get().history?.messages === m0,
        },
        { historySame: true, messagesSame: true },
        'unchanged poll on initial tail keeps history and messages array identity',
      )

      env.backend.addPost('sw1', { author: 'impl-1', text: 'fresh post 251' })
      await env.tick()
      const h1 = app.store.get().history
      const m1 = h1?.messages
      assert.deepEqual(
        {
          historyChanged: h1 !== h0,
          messagesChanged: m1 !== m0,
          count: m1?.length ?? 0,
          lastSeq: m1?.at(-1)?.seq ?? null,
          lastText: m1?.at(-1)?.text ?? null,
          ranges: h1?.ranges ?? null,
          domNewestSeq: shownSeqs(pane)[0] ?? null,
        },
        {
          historyChanged: true,
          messagesChanged: true,
          count: 201,
          lastSeq: 251,
          lastText: 'fresh post 251',
          ranges: [[51, 251]],
          domNewestSeq: 251,
        },
        'delta poll with a newer message updates history and the Board DOM normally',
      )

      await env.tick()
      assert.deepEqual(
        {
          historySame: app.store.get().history === h1,
          messagesSame: app.store.get().history?.messages === m1,
        },
        { historySame: true, messagesSame: true },
        'subsequent unchanged poll after the new message keeps the new history identity',
      )
    } finally {
      await teardown()
    }
  })
})

// -- 4. Held-visit reset on detail.error paths --------------------------------------------------

describe('4. detail.error paths (failPoll refusal, tick list refusal, loadRaw refusal) clear an active held visit before recovery, a transient failure keeps it', () => {
  test('failPoll transient (TimeoutError on detail poll) keeps the held visit through the failure and the recovery', async () => {
    try {
      const { env, pane } = await openHeldBoard()
      const origHandle = env.backend.handle.bind(env.backend)
      let isDown = true // for a whole poll: after a failed read the Swarm is asked for once more
      env.backend.handle = (p, opts) => {
        if (isDown && /^\/swarms\/sw1(?:\?|$)/.test(p)) {
          throw Object.assign(new Error('Timed out connecting to Hermes backend'), { name: 'TimeoutError' })
        }
        return origHandle(p, opts)
      }
      onTeardown(() => { env.backend.handle = origHandle })

      const held = () => ({
        feedAbsent: absent(pane, '[data-board-feed]'),
        alertPresent: !absent(pane, '[role="alert"]'),
        latestAbsent: absent(pane, '[data-jump-latest]'),
        mark: markOf(env),
      })
      const kept = { feedAbsent: false, alertPresent: false, latestAbsent: false, mark: 1 }

      await env.tick()
      assert.equal(absent(pane, '[data-stale-notice]'), false, 'failPoll transient marks the Swarm as stale')
      assert.deepEqual(held(), kept, 'failPoll transient keeps the Board where the jump left it')
      isDown = false

      await env.tick()
      await env.advance(2 * READ_MARK_DELAY_MS)
      assert.equal(absent(pane, '[data-stale-notice]'), true, 'the next good poll removes the notice')
      assert.deepEqual(held(), kept, 'recovery keeps the held visit and the read mark')

      await click(req(pane, '[data-jump-latest]'))
      await env.advance(READ_MARK_DELAY_MS)
      assert.equal(markOf(env), 12, 'the reader ends the visit, and only then the mark goes on')
    } finally {
      await teardown()
    }
  })

  test('failPoll non-transient (403 refusal on detail poll) clears held visit so recovery leaves no ghost hold', async () => {
    try {
      const { env, pane } = await openHeldBoard()
      const origHandle = env.backend.handle.bind(env.backend)
      let failOnce = true
      env.backend.handle = (p, opts) => {
        if (failOnce && /^\/swarms\/sw1(?:\?|$)/.test(p)) {
          failOnce = false
          throw httpErr(403, 'forbidden', 'denied')
        }
        return origHandle(p, opts)
      }
      onTeardown(() => { env.backend.handle = origHandle })

      await env.tick()
      assert.deepEqual(
        {
          feedAbsent: absent(pane, '[data-board-feed]'),
          alertPresent: !absent(pane, '[role="alert"]'),
          refused: /refused access/i.test(textOf(pane.querySelector('[role="alert"]'))),
          mark: markOf(env),
        },
        { feedAbsent: true, alertPresent: true, refused: true, mark: 1 },
        'failPoll 403 refusal unmounts BoardTab to refused alert',
      )

      await assertRecoveredWithoutGhostHold(env, pane, 'failPoll 403')
    } finally {
      await teardown()
    }
  })

  test('tick list failure (403 refusal on /swarms) clears held visit so recovery leaves no ghost hold', async () => {
    try {
      const { env, pane } = await openHeldBoard()
      const origHandle = env.backend.handle.bind(env.backend)
      let failOnce = true
      env.backend.handle = (p, opts) => {
        if (failOnce && /^\/swarms(?:\?|$)/.test(p)) {
          failOnce = false
          throw httpErr(403, 'forbidden', 'denied')
        }
        return origHandle(p, opts)
      }
      onTeardown(() => { env.backend.handle = origHandle })

      await env.tick()
      assert.deepEqual(
        {
          feedAbsent: absent(pane, '[data-board-feed]'),
          alertPresent: !absent(pane, '[role="alert"]'),
          refused: /refused access/i.test(textOf(pane.querySelector('[role="alert"]'))),
          mark: markOf(env),
        },
        { feedAbsent: true, alertPresent: true, refused: true, mark: 1 },
        'tick list 403 refusal unmounts BoardTab to refused alert',
      )

      await assertRecoveredWithoutGhostHold(env, pane, 'tick list 403')
    } finally {
      await teardown()
    }
  })

  test('loadRaw refusal (in-flight /raw 403) clears held visit so recovery leaves no ghost hold', async () => {
    try {
      const { env, pane } = await openBoard({ members: ROSTER, posts: SHORT_POSTS }, { layout: LAYOUT })
      const origHandle = env.backend.handle.bind(env.backend)
      let rejectRaw = null
      env.backend.handle = (p, opts) => {
        if (p === '/swarms/sw1/raw') {
          return new Promise((_resolve, reject) => {
            rejectRaw = reject
          })
        }
        return origHandle(p, opts)
      }
      onTeardown(() => { env.backend.handle = origHandle })

      // Start loadRaw from the Raw tab, then switch to Board and activate a held jump before /raw rejects.
      await click(req(pane, '[data-tab="history"]'))
      assert.equal(typeof rejectRaw, 'function', 'Raw tab triggered in-flight /swarms/sw1/raw request')

      await click(req(pane, '[data-tab="board"]'))
      env.ctx.storage.set(readMarkKey(), 1)
      await click(req(pane, '[data-seq="12"] [data-seq-ref="2"]'))
      await env.advance(2 * READ_MARK_DELAY_MS)
      assert.deepEqual(
        { mark: markOf(env), latestAbsent: absent(pane, '[data-jump-latest]') },
        { mark: 1, latestAbsent: false },
        'precondition: held jump on Board is active while /raw is still in flight',
      )

      env.backend.handle = origHandle
      await act(async () => {
        rejectRaw(httpErr(403, 'forbidden', 'denied'))
      })
      await settle()

      assert.deepEqual(
        {
          feedAbsent: absent(pane, '[data-board-feed]'),
          alertPresent: !absent(pane, '[role="alert"]'),
          refused: /refused access/i.test(textOf(pane.querySelector('[role="alert"]'))),
          mark: markOf(env),
        },
        { feedAbsent: true, alertPresent: true, refused: true, mark: 1 },
        'in-flight loadRaw 403 unmounts BoardTab to refused alert',
      )

      await assertRecoveredWithoutGhostHold(env, pane, 'loadRaw 403')
    } finally {
      await teardown()
    }
  })
})
