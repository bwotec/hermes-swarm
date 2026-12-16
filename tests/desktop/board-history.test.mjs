// Full-history loader, Board search, filter panel history loading, and scope isolation.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeBackend,
  hasButton,
  member,
  openPane,
  settle,
  setup,
  textOf,
  type,
} from './harness.mjs'
import { assertNoScopeBar, setScopeFrom, setScopeTo } from './board-scope.mjs'

afterEach(cleanup)

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const members = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))

function requireEl(pane, selector) {
  const el = pane.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

/** 500 posts: coordinator 250, impl-1 248, verifier 2 (#12 ancient, #450 recent). */
function fiveHundredPosts() {
  return Array.from({ length: 500 }, (_, i) => {
    const seq = i + 1
    if (seq === 12) return { author: 'verifier', text: 'needle-twelve ancient finding' }
    if (seq === 450) return { author: 'verifier', text: 'recent check' }
    if (seq === 499) return { author: 'coordinator', text: '@verifier final review' }
    if (seq % 2 === 1) return { author: 'coordinator', text: `note ${seq}` }
    return { author: 'impl-1', text: `step ${seq}` }
  })
}

function twoFiftyPosts(prefix, seqTenText) {
  return Array.from({ length: 250 }, (_, i) => {
    const seq = i + 1
    if (seq === 10) return { author: 'impl-1', text: seqTenText }
    return { author: seq % 2 === 1 ? 'coordinator' : 'impl-1', text: `${prefix} post ${seq}` }
  })
}

async function openBoard(swarms, title = /Ship/) {
  const env = await setup({ swarms })
  const pane = await openPane(env)
  await click(button(pane, title))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

/** Intercept `/messages` requests on `env.backend`, holding their answers until `releaseAll()`. */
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

// -- pure helpers -----------------------------------------------------------------------------

test('mergeBoardMessages sorts ascending by seq, deduplicates with incoming winning, and handles empty or null', () => {
  const { mergeBoardMessages } = plugin
  assert.equal(typeof mergeBoardMessages, 'function')
  assert.deepEqual(mergeBoardMessages(null, null), [])
  assert.deepEqual(mergeBoardMessages([], undefined), [])
  assert.deepEqual(mergeBoardMessages(undefined, [{ seq: 2, text: 'two' }]), [{ seq: 2, text: 'two' }])
  assert.deepEqual(
    mergeBoardMessages(
      [
        { seq: 3, text: 'three' },
        { seq: 1, text: 'one' },
        { seq: 2, text: 'old-two' },
      ],
      [
        { seq: 4, text: 'four' },
        { seq: 2, text: 'new-two' },
      ],
    ),
    [
      { seq: 1, text: 'one' },
      { seq: 2, text: 'new-two' },
      { seq: 3, text: 'three' },
      { seq: 4, text: 'four' },
    ],
  )
})

test('boardMessages merges history with detail only when their Swarm ids match', () => {
  const { boardMessages } = plugin
  assert.equal(typeof boardMessages, 'function')
  const detail = {
    id: 'sw1',
    messages: [
      { seq: 2, text: 'fresh-two' },
      { seq: 3, text: 'three' },
    ],
  }
  assert.deepEqual(boardMessages(null, { id: 'sw1', messages: [{ seq: 1, text: 'one' }] }), [])
  assert.deepEqual(boardMessages(detail, null), detail.messages)
  assert.deepEqual(boardMessages(detail, { id: 'sw2', messages: [{ seq: 1, text: 'other' }] }), detail.messages)
  assert.deepEqual(
    boardMessages(detail, {
      id: 'sw1',
      messages: [
        { seq: 1, text: 'one' },
        { seq: 2, text: 'stale-two' },
      ],
    }),
    [
      { seq: 1, text: 'one' },
      { seq: 2, text: 'fresh-two' },
      { seq: 3, text: 'three' },
    ],
  )
})

test('historyComplete is true when no older posts exist or matching history is complete', () => {
  const { historyComplete } = plugin
  assert.equal(typeof historyComplete, 'function')
  assert.equal(historyComplete(null, null), true)
  assert.equal(historyComplete({ id: 'sw1', olderAvailable: false }, null), true)
  assert.equal(historyComplete({ id: 'sw1', olderAvailable: true }, null), false)
  assert.equal(historyComplete({ id: 'sw1', olderAvailable: true }, { id: 'sw1', complete: false }), false)
  assert.equal(historyComplete({ id: 'sw1', olderAvailable: true }, { id: 'sw2', complete: true }), false)
  assert.equal(historyComplete({ id: 'sw1', olderAvailable: true }, { id: 'sw1', complete: true }), true)
})

// -- search & full-history loader on a 500-post Board -----------------------------------------

test('searching a 500-post Board finds post #12 in at most 3 /messages requests and later polls add 0', async () => {
  const { env, pane } = await openBoard([{ id: 'sw1', title: 'Ship', members, posts: fiveHundredPosts() }])
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 301)
  assert.equal(shownSeqs(pane).at(-1), 500)

  env.clearCalls()
  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'needle-twelve')
  assert.deepEqual(shownSeqs(pane), [12])
  const extra = messagesCalls(env).length
  assert.ok(extra >= 1 && extra <= 3, `expected 1..3 /messages requests, got ${extra}: ${env.paths().join(', ')}`)

  env.clearCalls()
  await env.tick()
  await env.tick()
  assert.equal(messagesCalls(env).length, 0, 'later polls add no /messages requests')

  await type(search, '')
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 301)
  assert.equal(shownSeqs(pane).at(-1), 500)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '300 earlier posts not shown')
})

test('loaded history survives both a delta answer and a full answer with 0 extra /messages requests', async () => {
  const { env, pane } = await openBoard([{ id: 'sw1', title: 'Ship', members, posts: fiveHundredPosts() }])
  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'needle-twelve')
  assert.deepEqual(shownSeqs(pane), [12])
  await type(search, '')
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane).at(-1), 500)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '300 earlier posts not shown')

  env.clearCalls()
  env.backend.addPost('sw1', { author: 'impl-1', text: 'post 501 via delta' })
  await env.tick()
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 302)
  assert.equal(shownSeqs(pane).at(-1), 501)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '301 earlier posts not shown')
  await type(search, 'needle-twelve')
  assert.deepEqual(shownSeqs(pane), [12])
  assert.equal(messagesCalls(env).length, 0)
  await type(search, '')

  // Backend now returns mode: 'full' with only the newest 200 posts [302..501] and has_more: true.
  const orig = env.backend.handle
  let fullServed = false
  env.backend.handle = (requestPath, opts) => {
    if (!fullServed && requestPath.startsWith('/swarms/sw1?')) {
      fullServed = true
      return env.backend.detail(env.backend.swarm('sw1'), new URLSearchParams({ tail: '200' }))
    }
    return orig(requestPath, opts)
  }
  await env.tick()
  assert.equal(fullServed, true)
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 302)
  assert.equal(shownSeqs(pane).at(-1), 501)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '301 earlier posts not shown')
  await type(search, 'needle-twelve')
  assert.deepEqual(shownSeqs(pane), [12])
  assert.equal(messagesCalls(env).length, 0)
})

test('opening the filter panel sends 0 requests with partial chips; a pressed chip loads full history once; reopening adds 0', async () => {
  const { env, pane } = await openBoard([{ id: 'sw1', title: 'Ship', members, posts: fiveHundredPosts() }])
  assert.equal(absent(pane, '[data-board-filter-panel]'), true)

  env.clearCalls()
  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.equal(absent(pane, '[data-board-filter-panel]'), false)
  assert.equal(messagesCalls(env).length, 0)
  assert.equal(absent(pane, '[data-member-chip="coordinator"] [data-partial="true"]'), false)
  assert.equal(absent(pane, '[data-member-chip="impl-1"] [data-partial="true"]'), false)
  assert.equal(absent(pane, '[data-member-chip="verifier"] [data-partial="true"]'), false)
  assert.match(textOf(requireEl(pane, '[data-member-chip="coordinator"]')), /coordinator\s+100\+/)
  assert.match(textOf(requireEl(pane, '[data-member-chip="impl-1"]')), /impl-1\s+99\+/)
  assert.match(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /verifier\s+2\+/)

  await click(requireEl(pane, '[data-member-chip="verifier"]'))
  const extra = messagesCalls(env).length
  assert.ok(extra >= 1 && extra <= 3, `expected 1..3 /messages requests, got ${extra}`)
  assert.equal(absent(pane, '[data-member-chip] [data-partial="true"]'), true)
  assert.match(textOf(requireEl(pane, '[data-member-chip="coordinator"]')), /coordinator.*250/)
  assert.match(textOf(requireEl(pane, '[data-member-chip="impl-1"]')), /impl-1.*248/)
  assert.match(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /verifier.*3/)

  env.clearCalls()
  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.equal(absent(pane, '[data-board-filter-panel]'), true)
  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.equal(absent(pane, '[data-board-filter-panel]'), false)
  assert.equal(messagesCalls(env).length, 0)
})

test('search matches both post text and author name case-insensitively', async () => {
  const posts = [
    { author: 'coordinator', text: 'Deploy Parser v2' },
    { author: 'impl-1', text: 'fixing edge case' },
    { author: 'verifier', text: 'all green' },
  ]
  const { pane } = await openBoard([{ id: 'sw1', title: 'Ship', members, posts }])
  const search = requireEl(pane, '[data-board-search]')

  await type(search, 'PARSER')
  assert.deepEqual(shownSeqs(pane), [1])
  await type(search, 'VERIFIER')
  assert.deepEqual(shownSeqs(pane), [3])
  await type(search, 'IMPL-1')
  assert.deepEqual(shownSeqs(pane), [2])
})

test('no-match search shows the no-match state and Clear filters clears search and all panel filters', async () => {
  const posts = [
    { author: 'coordinator', text: '@impl-1 start' },
    { author: 'impl-1', text: 'draft ready' },
    { author: 'verifier', text: 'looks good' },
    { author: 'coordinator', text: '@all wrap up' },
  ]
  const { pane } = await openBoard([{ id: 'sw1', title: 'Ship', members, posts }])
  await click(requireEl(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  await setScopeTo(pane, 'verifier')
  await click(requireEl(pane, '[data-member-chip="impl-1"]'))
  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'nothing-matches-this')

  assert.deepEqual(shownSeqs(pane), [])
  assert.equal(absent(pane, '[data-board-no-match]'), false)
  assert.equal(hasButton(pane, 'Clear filters'), true)

  await click(button(pane, 'Clear filters'))
  assert.equal(search.value, '')
  assert.equal(absent(pane, '[data-board-no-match]'), true)
  assert.deepEqual(shownSeqs(pane), [1, 2, 3, 4])
  assertNoScopeBar(pane)
  assert.equal(requireEl(pane, '[data-member-chip="impl-1"]').getAttribute('aria-pressed'), 'false')
})

// -- scope and Swarm switches -----------------------------------------------------------------

test('profile switch drops loaded history and ignores late /messages answers from the old profile', async () => {
  const { env, pane } = await openBoard(
    [{ id: 'sw1', title: 'Default Swarm', members, posts: twoFiftyPosts('default', 'DEFAULT-ARCHIVE-SECRET') }],
    /Default Swarm/,
  )
  await type(requireEl(pane, '[data-board-search]'), 'DEFAULT-ARCHIVE-SECRET')
  assert.deepEqual(shownSeqs(pane), [10])

  // Switch to work profile with the same Swarm id: loaded history from default must be dropped.
  const workBackend = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Work Swarm', members, posts: twoFiftyPosts('work', 'WORK-LATE-SECRET') }],
  })
  env.backend.handle = workBackend.handle
  await act(async () => env.fake.profile.set('work'))
  await env.tick()
  await click(button(pane, /Work Swarm/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200, 'default history was dropped on profile switch')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /DEFAULT-ARCHIVE-SECRET/)

  // Hold work's in-flight /messages answer, switch to personal, then release work's answer late.
  const held = holdMessages(env)
  await type(requireEl(pane, '[data-board-search]'), 'WORK-LATE-SECRET')
  assert.equal(held.count(), 1)

  const personalBackend = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Personal Swarm', members, posts: twoFiftyPosts('personal', 'PERSONAL-ARCHIVE') }],
  })
  env.backend.handle = personalBackend.handle
  await act(async () => env.fake.profile.set('personal'))
  await env.tick()
  await click(button(pane, /Personal Swarm/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  await held.releaseAll()
  assert.equal(shownSeqs(pane).length, 200, 'late /messages answer from work was not merged')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /WORK-LATE-SECRET/)
})

test('connection switch drops loaded history and ignores late /messages answers from the old connection', async () => {
  const { env, pane } = await openBoard(
    [{ id: 'sw1', title: 'Local Swarm', members, posts: twoFiftyPosts('local', 'LOCAL-ARCHIVE-SECRET') }],
    /Local Swarm/,
  )
  await type(requireEl(pane, '[data-board-search]'), 'LOCAL-ARCHIVE-SECRET')
  assert.deepEqual(shownSeqs(pane), [10])

  const remote1 = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Remote 1', members, posts: twoFiftyPosts('r1', 'REMOTE1-LATE-SECRET') }],
  })
  env.backend.handle = remote1.handle
  await act(async () => env.fake.connectionId.set('remote-1'))
  await env.tick()
  await click(button(pane, /Remote 1/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200, 'local history was dropped on connection switch')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  const held = holdMessages(env)
  await type(requireEl(pane, '[data-board-search]'), 'REMOTE1-LATE-SECRET')
  assert.equal(held.count(), 1)

  const remote2 = fakeBackend({
    swarms: [{ id: 'sw1', title: 'Remote 2', members, posts: twoFiftyPosts('r2', 'REMOTE2-ARCHIVE') }],
  })
  env.backend.handle = remote2.handle
  await act(async () => env.fake.connectionId.set('remote-2'))
  await env.tick()
  await click(button(pane, /Remote 2/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  await held.releaseAll()
  assert.equal(shownSeqs(pane).length, 200, 'late /messages answer from remote-1 was not merged')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /REMOTE1-LATE-SECRET/)
})

test('Swarm switch drops loaded history and ignores late /messages answers from the previous Swarm', async () => {
  const { env, pane } = await openBoard(
    [
      { id: 'sw-a', title: 'Alpha', members, posts: twoFiftyPosts('alpha', 'ALPHA-LATE-SECRET') },
      { id: 'sw-b', title: 'Beta', members, posts: twoFiftyPosts('beta', 'BETA-ARCHIVE') },
    ],
    /Alpha/,
  )
  await type(requireEl(pane, '[data-board-search]'), 'ALPHA-LATE-SECRET')
  assert.deepEqual(shownSeqs(pane), [10])

  // Breadcrumb back and re-selecting Alpha drops previously loaded history.
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200, 'loaded history dropped on Swarm switch')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  // Hold Alpha's in-flight /messages, switch to Beta, and release Alpha's answer late.
  const heldA = holdMessages(env, (p) => p.includes('/swarms/sw-a/messages'))
  await type(requireEl(pane, '[data-board-search]'), 'ALPHA-LATE-SECRET')
  assert.equal(heldA.count(), 1)

  await click(button(pane, 'Swarms'))
  await click(button(pane, /Beta/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)

  await heldA.releaseAll()
  assert.equal(shownSeqs(pane).length, 200, 'late Alpha /messages answer was not merged into Beta')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  assert.doesNotMatch(textOf(pane), /ALPHA-LATE-SECRET/)

  // Even returning to Alpha must not merge an in-flight answer started before leaving Alpha.
  heldA.restore()
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Board'))
  const heldAgain = holdMessages(env, (p) => p.includes('/swarms/sw-a/messages'))
  await type(requireEl(pane, '[data-board-search]'), 'ALPHA-LATE-SECRET')
  assert.equal(heldAgain.count(), 1)
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
  await heldAgain.releaseAll()
  assert.equal(shownSeqs(pane).length, 200, 'late answer with old token was not merged after re-selecting Alpha')
  assert.equal(absent(pane, '[data-board-earlier-count]'), true)
})
