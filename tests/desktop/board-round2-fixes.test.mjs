// Board display regressions: real-height folding, fainter unread tint, and history isolation guards.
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
  settle,
  setup,
  textOf,
  type,
  readMarkKey,
} from './harness.mjs'

afterEach(cleanup)

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const UNREAD_SURFACE = 'var(--portal-nav-collapse-tint, var(--ui-sash-hover-background))'
const FOCUSED_SURFACE = 'var(--portal-surface-brand-card, var(--theme-accent-soft))'

const members = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
const controllerOf = (env) => env.contribution('statusBar.right').render().props.value

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

function makePosts(count, overrides = {}) {
  return Array.from({ length: count }, (_, i) => {
    const seq = i + 1
    if (overrides[seq]) return overrides[seq]
    return seq % 2 === 1 ? { author: 'coordinator', text: `note ${seq}` } : { author: 'impl-1', text: `step ${seq}` }
  })
}

async function openBoard(posts, { beforeBoard } = {}) {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  beforeBoard?.(env)
  await click(button(pane, 'Board'))
  return { env, pane }
}

function holdMessages(env, filter = () => true) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.includes('/messages') && filter(requestPath)) {
      const answer = orig(requestPath, opts)
      return new Promise((resolve) => held.push(() => resolve(answer)))
    }
    return orig(requestPath, opts)
  }
  return {
    count: () => held.length,
    restore() {
      env.backend.handle = orig
    },
    async releaseAll() {
      for (const go of held.splice(0)) go()
      await settle()
    },
  }
}

function installFakeResizeObserver() {
  const orig = globalThis.ResizeObserver
  const observers = []
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = []
      this.disconnected = false
      observers.push(this)
    }
    observe(target) {
      this.targets.push(target.hasAttribute?.('data-board-feed') ? 'feed' : String(target.tagName ?? 'unknown'))
    }
    unobserve() {}
    disconnect() {
      this.disconnected = true
    }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  return {
    observers,
    restore() {
      if (orig === undefined) delete globalThis.ResizeObserver
      else globalThis.ResizeObserver = orig
    },
  }
}

// -- Item 1: Fold by real rendered element height (scrollHeight vs 5 * lineHeight) ------------

test('character estimate isLongPost is deleted from plugin exports', () => {
  assert.equal(plugin.isLongPost, undefined)
})

test('folding follows rendered scrollHeight vs 5 * lineHeight regardless of character count', async () => {
  fakeFeedLayout({
    clientHeight: 300,
    clientWidth: 360,
    lineHeight: 20,
    bodyHeight: { 1: 180, 2: 180, 3: 40, 4: 40, 5: 100 },
  })
  {
    const { pane } = await openBoard([
      { author: 'impl-1', text: 'W'.repeat(180) },
      { author: 'impl-1', text: 'tiny' },
      { author: 'impl-1', text: 'ill '.repeat(48) },
      { author: 'impl-1', text: Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join('\n') },
      { author: 'impl-1', text: 'word '.repeat(60) },
    ])

    for (const seq of [1, 2]) {
      const post = requireEl(pane, `[data-seq="${seq}"]`)
      assert.equal(requireEl(post, '[data-post-body]').getAttribute('data-folded'), 'true')
      assert.equal(absent(post, '[data-post-fold="more"]'), false)
      const more = requireEl(post, '[data-post-fold="more"]')
      assert.equal(textOf(more), 'Show more')
      assert.equal(more.getAttribute('aria-expanded'), 'false')
    }

    for (const seq of [3, 4, 5]) {
      const post = requireEl(pane, `[data-seq="${seq}"]`)
      assert.equal(requireEl(post, '[data-post-body]').getAttribute('data-folded'), null)
      assert.equal(absent(post, '[data-post-fold]'), true)
    }
  }

  await cleanup()

  fakeFeedLayout({
    clientHeight: 300,
    clientWidth: 360,
    lineHeight: 19.5,
    bodyHeight: { 1: 98, 2: 117 },
  })
  {
    const { pane } = await openBoard([
      { author: 'impl-1', text: 'word '.repeat(60) },
      { author: 'impl-1', text: 'six lines' },
    ])

    const fiveLines = requireEl(pane, '[data-seq="1"]')
    assert.equal(requireEl(fiveLines, '[data-post-body]').getAttribute('data-folded'), null)
    assert.equal(absent(fiveLines, '[data-post-fold]'), true)

    const sixLines = requireEl(pane, '[data-seq="2"]')
    assert.equal(requireEl(sixLines, '[data-post-body]').getAttribute('data-folded'), 'true')
    assert.equal(absent(sixLines, '[data-post-fold="more"]'), false)
    const more = requireEl(sixLines, '[data-post-fold="more"]')
    assert.equal(textOf(more), 'Show more')
    assert.equal(more.getAttribute('aria-expanded'), 'false')
  }
})

test('width change re-measures body height via the single feed ResizeObserver with zero fold timers', async () => {
  fakeFeedLayout({ clientHeight: 300, clientWidth: 590, postHeight: 100, lineHeight: 20, bodyHeight: 40 })
  const baseline = await openBoard([{ author: 'impl-1', text: 'short' }])
  const baselineTimers = baseline.env.timersCreated()
  await cleanup()

  const ro = installFakeResizeObserver()
  const liveObservers = () => ro.observers.filter((o) => !o.disconnected)
  try {
    const layout = fakeFeedLayout({
      clientHeight: 300,
      clientWidth: 590,
      postHeight: 100,
      lineHeight: 20,
      bodyHeight: (_el, { width }) => (width <= 400 ? 140 : 80),
    })
    const { env, pane } = await openBoard([{ author: 'impl-1', text: 'short text' }])

    assert.equal(liveObservers().length, 1)
    assert.deepEqual(liveObservers()[0].targets, ['feed'])
    assert.equal(env.timersCreated(), baselineTimers)

    const before = requireEl(pane, '[data-seq="1"]')
    assert.equal(requireEl(before, '[data-post-body]').getAttribute('data-folded'), null)
    assert.equal(absent(before, '[data-post-fold]'), true)

    layout.setWidth(360)
    await act(async () => {
      liveObservers()[0].cb([{ target: requireEl(pane, '[data-board-feed]'), contentRect: { width: 360 } }])
    })

    const after = requireEl(pane, '[data-seq="1"]')
    assert.equal(requireEl(after, '[data-post-body]').getAttribute('data-folded'), 'true')
    assert.equal(absent(after, '[data-post-fold="more"]'), false)
    const more = requireEl(after, '[data-post-fold="more"]')
    assert.equal(textOf(more), 'Show more')
    assert.equal(more.getAttribute('aria-expanded'), 'false')
    assert.equal(liveObservers().length, 1)
    assert.deepEqual(liveObservers()[0].targets, ['feed'])
    assert.equal(env.timersCreated(), baselineTimers)
  } finally {
    ro.restore()
  }
})

test('an expanded post stays open across a poll and a width re-measure', async () => {
  const ro = installFakeResizeObserver()
  try {
    const layout = fakeFeedLayout({
      clientHeight: 300,
      clientWidth: 360,
      postHeight: 100,
      lineHeight: 20,
      bodyHeight: (_el, { seq, width }) => (seq === 1 ? (width <= 400 ? 180 : 140) : 40),
    })
    const { env, pane } = await openBoard([{ author: 'impl-1', text: 'short body' }])

    const initial = requireEl(pane, '[data-seq="1"]')
    assert.equal(requireEl(initial, '[data-post-body]').getAttribute('data-folded'), 'true')
    await click(requireEl(initial, '[data-post-fold="more"]'))

    const opened = requireEl(pane, '[data-seq="1"]')
    assert.equal(requireEl(opened, '[data-post-body]').getAttribute('data-folded'), null)
    assert.equal(absent(opened, '[data-post-fold="less"]'), false)
    assert.equal(requireEl(opened, '[data-post-fold="less"]').getAttribute('aria-expanded'), 'true')

    env.backend.addPost('sw1', { author: 'verifier', text: 'poll arrival' })
    await env.tick()

    const afterPoll = requireEl(pane, '[data-seq="1"]')
    assert.equal(requireEl(afterPoll, '[data-post-body]').getAttribute('data-folded'), null)
    assert.equal(absent(afterPoll, '[data-post-fold="less"]'), false)
    assert.equal(requireEl(afterPoll, '[data-post-fold="less"]').getAttribute('aria-expanded'), 'true')

    layout.setWidth(440)
    await act(async () => {
      ro.observers[0].cb([{ target: requireEl(pane, '[data-board-feed]'), contentRect: { width: 440 } }])
    })

    const afterResize = requireEl(pane, '[data-seq="1"]')
    assert.equal(requireEl(afterResize, '[data-post-body]').getAttribute('data-folded'), null)
    assert.equal(absent(afterResize, '[data-post-fold="less"]'), false)
    assert.equal(requireEl(afterResize, '[data-post-fold="less"]').getAttribute('aria-expanded'), 'true')
  } finally {
    ro.restore()
  }
})

// -- Item 2: Fainter tint on unread rows vs focused row ---------------------------------------

test('unread rows use a fainter tint than focused rows and focused overrides unread', async () => {
  const { pane } = await openBoard(
    [
      { author: 'coordinator', text: 'one' },
      { author: 'impl-1', text: 'two' },
      { author: 'impl-1', text: 'three' },
      { author: 'verifier', text: 'see #3' },
    ],
    { beforeBoard: (env) => env.ctx.storage.set(readMarkKey(), 2) },
  )

  for (const seq of [1, 2]) {
    const row = requireEl(pane, `[data-seq="${seq}"]`)
    assert.equal(row.getAttribute('data-unread'), null)
    assert.equal(row.getAttribute('data-focused'), null)
    assert.equal(row.style.background, 'transparent')
  }

  for (const seq of [3, 4]) {
    const row = requireEl(pane, `[data-seq="${seq}"]`)
    assert.equal(row.getAttribute('data-unread'), 'true')
    assert.equal(row.getAttribute('data-focused'), null)
    assert.equal(row.style.background, UNREAD_SURFACE)
  }

  await click(button(requireEl(pane, '[data-seq="4"]'), '#3'))

  const post3 = requireEl(pane, '[data-seq="3"]')
  const post4 = requireEl(pane, '[data-seq="4"]')
  assert.equal(post3.getAttribute('data-unread'), 'true')
  assert.equal(post3.getAttribute('data-focused'), 'true')
  assert.equal(post3.style.background, FOCUSED_SURFACE)
  assert.equal(post4.getAttribute('data-unread'), 'true')
  assert.equal(post4.getAttribute('data-focused'), null)
  assert.equal(post4.style.background, UNREAD_SURFACE)
  assert.notEqual(post3.style.background, post4.style.background)
})

// -- Item 3: High-risk scope & selection-epoch guards -----------------------------------------

test('resetScope clears history to null on profile and connection switches before any new selection', async () => {
  async function openWithLoadedHistory() {
    const posts = makePosts(250, { 10: { author: 'impl-1', text: 'ancient-needle-10' } })
    const env = await setup({ swarms: [{ id: 'sw-a', title: 'Alpha', members, posts }] })
    const pane = await openPane(env)
    await click(button(pane, /Alpha/))
    await env.tick()
    await click(button(pane, 'Board'))
    await type(requireEl(pane, '[data-board-search]'), 'ancient-needle-10')
    const app = controllerOf(env)
    const hist = app.store.get().history
    assert.equal(hist !== null, true)
    assert.equal(hist.messages.length, 250)
    return { env, app }
  }

  {
    const { env, app } = await openWithLoadedHistory()
    await act(async () => env.fake.profile.set('work'))
    const after = app.store.get().history
    assert.equal(
      after === null,
      true,
      `expected history === null after profile switch, got id=${after?.id} (${after?.messages?.length ?? 0} messages)`,
    )
  }

  await cleanup()

  {
    const { env, app } = await openWithLoadedHistory()
    await act(async () => env.fake.connectionId.set('remote-1'))
    const after = app.store.get().history
    assert.equal(
      after === null,
      true,
      `expected history === null after connection switch, got id=${after?.id} (${after?.messages?.length ?? 0} messages)`,
    )
  }
})

test('loadEarlierPage selection-epoch guard rejects stale A page after A -> B -> A', async () => {
  const env = await setup({
    swarms: [
      { id: 'sw-a', title: 'Alpha', members, posts: makePosts(250) },
      { id: 'sw-b', title: 'Beta', members, posts: makePosts(10) },
    ],
  })
  const pane = await openPane(env)
  const app = controllerOf(env)

  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Board'))

  const initial = shownSeqs(pane)
  assert.equal(initial.length, 200)
  assert.equal(initial[0], 250)
  assert.equal(initial.at(-1), 51)
  assert.deepEqual(app.store.get().history?.ranges, [[51, 250]])

  const held = holdMessages(env, (p) => p.startsWith('/swarms/sw-a/messages'))
  await click(button(pane, 'Load earlier'))
  assert.equal(held.count(), 1)

  await click(button(pane, 'Swarms'))
  await click(button(pane, /Beta/))
  await env.tick()
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Board'))

  const returned = shownSeqs(pane)
  assert.equal(returned.length, 200)
  assert.equal(returned[0], 250)
  assert.equal(returned.at(-1), 51)
  assert.deepEqual(app.store.get().history?.ranges, [[51, 250]])
  assert.equal(hasButton(pane, 'Load earlier'), true)

  held.restore()
  await held.releaseAll()

  const afterRelease = shownSeqs(pane)
  assert.equal(afterRelease.length, 200)
  assert.equal(afterRelease[0], 250)
  assert.equal(afterRelease.at(-1), 51)
  assert.deepEqual(app.store.get().history?.ranges, [[51, 250]])
  assert.equal(hasButton(pane, 'Load earlier'), true)
})
