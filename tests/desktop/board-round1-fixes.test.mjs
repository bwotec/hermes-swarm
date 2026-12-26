// Board history regressions: contiguous full-history coverage and honest partial/loading states.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  button,
  cleanup,
  click,
  hasButton,
  member,
  openPane,
  settle,
  setup,
  textOf,
  type,
} from './harness.mjs'

afterEach(cleanup)

const members = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

function dbUnavailable() {
  return Object.assign(new Error('503 db_unavailable: database unavailable'), {
    status: 503,
    body: { detail: { code: 'db_unavailable', message: 'database unavailable' } },
  })
}

/** A refusal clears the Swarm, so the read after it is a full one: that is what leaves a gap in the Board. */
const refused = () => Object.assign(new Error('403 Forbidden'), { status: 403 })

function makePosts(count, overrides = {}) {
  return Array.from({ length: count }, (_, i) => {
    const seq = i + 1
    if (overrides[seq]) return overrides[seq]
    return seq % 2 === 1 ? { author: 'coordinator', text: `note ${seq}` } : { author: 'impl-1', text: `step ${seq}` }
  })
}

async function openBoard(posts, { language = 'en' } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

/** Controlled backend interceptor for holding `/messages` pages and failing detail or page fetches. */
function interceptBackend(env) {
  const orig = env.backend.handle
  const held = []
  const ctrl = {
    holdMessages: false,
    failDetail: false,
    failMessagesMatch: null,
    heldCount: () => held.length,
    async releaseAll() {
      for (const go of held.splice(0)) go()
      await settle()
    },
    restore() {
      ctrl.holdMessages = false
      ctrl.failDetail = false
      ctrl.failMessagesMatch = null
      env.backend.handle = orig
    },
  }
  env.backend.handle = (requestPath, opts) => {
    const isMessages = requestPath.includes('/messages')
    if (ctrl.failDetail && requestPath.startsWith('/swarms/sw1') && !isMessages) {
      throw ctrl.failDetail === 'refused' ? refused() : dbUnavailable()
    }
    if (isMessages && ctrl.failMessagesMatch && requestPath.includes(ctrl.failMessagesMatch)) {
      throw dbUnavailable()
    }
    if (isMessages && ctrl.holdMessages) {
      const answer = orig(requestPath, opts)
      return new Promise((resolve) => held.push(() => resolve(answer)))
    }
    return orig(requestPath, opts)
  }
  return ctrl
}

/** Reach a recovered unjoined gap: [1..500] loaded, disconnect, #501..#710 added, full recovery [511..710]. */
async function recoverWithUnjoinedGap() {
  const posts = makePosts(500, { 12: { author: 'impl-1', text: 'initial-needle-12' } })
  const { env, pane } = await openBoard(posts)
  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'initial-needle-12')
  assert.deepEqual(shownSeqs(pane), [12])
  await type(search, '')
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 500)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '200 stay older')

  const ctrl = interceptBackend(env)
  ctrl.failDetail = 'refused'
  await env.tick()
  assert.equal(absent(pane, '[role="alert"]'), false)

  for (let seq = 501; seq <= 710; seq += 1) {
    if (seq === 505) env.backend.addPost('sw1', { author: 'verifier', text: 'gap-post-505-needle' })
    else env.backend.addPost('sw1', { author: 'impl-1', text: `offline post ${seq}` })
  }

  ctrl.failDetail = false
  await env.tick()
  assert.equal(absent(pane, '[role="alert"]'), true)
  return { env, pane, ctrl }
}

// -- Fix 1: Loaded history survives delta polls + full recovery without gaps ------------------

test('delta posts delivered after full-history load survive detail failure and full recovery', async (t) => {
  const posts = makePosts(500, { 12: { author: 'impl-1', text: 'initial-needle-12' } })
  const { env, pane } = await openBoard(posts)
  assert.equal(shownSeqs(pane)[0], 500)
  assert.equal(shownSeqs(pane).at(-1), 301)

  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'initial-needle-12')
  assert.deepEqual(shownSeqs(pane), [12])
  await type(search, '')
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 500)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '200 stay older')

  env.backend.addPost('sw1', { author: 'impl-1', text: 'delta-post-501-needle' })
  env.backend.addPosts('sw1', 200, 'impl-1')
  await env.tick()
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 701)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '401 stay older')

  const ctrl = interceptBackend(env)
  ctrl.failDetail = 'refused'
  await env.tick()
  assert.equal(absent(pane, '[role="alert"]'), false)

  ctrl.restore()
  env.clearCalls()
  await env.tick()
  assert.equal(absent(pane, '[role="alert"]'), true)

  const recoveredSearch = requireEl(pane, '[data-board-search]')
  await type(recoveredSearch, 'delta-post-501-needle')
  const recoveryAndSearchPaths = env.paths()
  t.diagnostic(`recovery+search requests: ${recoveryAndSearchPaths.join(', ')}`)

  assert.deepEqual(shownSeqs(pane), [501])
  assert.equal(absent(pane, '[data-board-no-match]'), true)
  assert.equal(hasButton(pane, 'Load earlier'), false)
  assert.equal(messagesCalls(env).length, 0)

  await type(recoveredSearch, '')
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 701)
  assert.equal(shownSeqs(pane).at(-1), 502)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '401 stay older')
})

test('unjoined gap after disconnect keeps Load earlier, marks chips partial while held, and closes in 1 request', async () => {
  const { env, pane, ctrl } = await recoverWithUnjoinedGap()
  assert.equal(hasButton(pane, 'Load earlier'), true)

  ctrl.holdMessages = true
  env.clearCalls()
  await click(requireEl(pane, '[data-board-filter-toggle]'))
  await click(requireEl(pane, '[data-board-resume-history]'))
  assert.equal(ctrl.heldCount(), 1)
  assert.equal(absent(pane, '[data-member-chip="verifier"] [data-partial="true"]'), false)
  assert.doesNotMatch(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /^verifier\s+0$/)
  assert.equal(hasButton(pane, 'Load earlier'), true)

  await type(requireEl(pane, '[data-board-search]'), 'gap-post-505-needle')
  ctrl.restore()
  await ctrl.releaseAll()

  assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=511&limit=100'])
  assert.deepEqual(shownSeqs(pane), [505])
  assert.equal(hasButton(pane, 'Load earlier'), false)
  assert.equal(absent(pane, '[data-member-chip] [data-partial="true"]'), true)
  assert.match(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /verifier\s+1$/)
})

test('clicking Load earlier directly on an unjoined gap closes the gap with before_seq=511', async () => {
  const { env, pane, ctrl } = await recoverWithUnjoinedGap()
  ctrl.restore()
  assert.equal(hasButton(pane, 'Load earlier'), true)

  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=511&limit=100'])
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane)[0], 610)
  assert.equal(shownSeqs(pane).at(-1), 411)
  assert.equal(textOf(requireEl(pane, '[data-board-earlier-count]')), '310 stay older')

  env.clearCalls()
  await type(requireEl(pane, '[data-board-search]'), 'gap-post-505-needle')
  assert.deepEqual(shownSeqs(pane), [505])
  assert.equal(messagesCalls(env).length, 0)
})

// -- Fix 2: Honest searching/incomplete states, cap resume, stuck-loading fix, pt-BR ----------

test('search shows searching state while loading, partial-history resume on page 2 failure, and completes on resume', async () => {
  const posts = makePosts(500, { 12: { author: 'verifier', text: 'ancient-needle-12' } })
  const { env, pane } = await openBoard(posts)
  const ctrl = interceptBackend(env)
  ctrl.holdMessages = true

  await type(requireEl(pane, '[data-board-search]'), 'ancient-needle-12')
  assert.equal(ctrl.heldCount(), 1)
  assert.equal(absent(pane, '[data-board-searching]'), false)
  assert.match(textOf(requireEl(pane, '[data-board-searching]')), /Searching older posts…/)
  assert.equal(absent(pane, '[data-board-no-match]'), true)

  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.equal(absent(pane, '[data-member-chip="verifier"] [data-partial="true"]'), false)
  assert.doesNotMatch(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /^verifier\s+0$/)

  ctrl.holdMessages = false
  ctrl.failMessagesMatch = 'before_seq=201'
  await ctrl.releaseAll()

  assert.equal(absent(pane, '[data-board-searching]'), true)
  assert.equal(absent(pane, '[data-board-no-match]'), true)
  assert.equal(absent(pane, '[data-board-history-incomplete]'), false)
  assert.match(textOf(requireEl(pane, '[data-board-history-incomplete]')), /Older posts were not searched\./)
  assert.equal(absent(pane, '[data-board-resume-history]'), false)
  assert.equal(textOf(requireEl(pane, '[data-board-resume-history]')), 'Keep loading')
  assert.equal(absent(pane, '[data-member-chip="verifier"] [data-partial="true"]'), false)

  ctrl.restore()
  await click(requireEl(pane, '[data-board-resume-history]'))

  assert.deepEqual(shownSeqs(pane), [12])
  assert.equal(absent(pane, '[data-board-history-incomplete]'), true)
  assert.equal(absent(pane, '[data-board-searching]'), true)
  assert.equal(absent(pane, '[data-member-chip] [data-partial="true"]'), true)
  assert.match(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /verifier\s+1$/)
})

test('5,201-post Board stops at MAX_EARLIER_PAGES cap with partial-history UI and resumes to post #1', async () => {
  const posts = makePosts(5201, { 1: { author: 'verifier', text: 'cap-needle-1' } })
  const { env, pane } = await openBoard(posts)
  const ctrl = interceptBackend(env)
  ctrl.holdMessages = true

  env.clearCalls()
  await type(requireEl(pane, '[data-board-search]'), 'cap-needle-1')
  assert.equal(ctrl.heldCount(), 1)
  await click(requireEl(pane, '[data-board-filter-toggle]'))

  ctrl.restore()
  await ctrl.releaseAll()

  assert.equal(messagesCalls(env).length, 50)
  assert.equal(absent(pane, '[data-board-no-match]'), true)
  assert.equal(absent(pane, '[data-board-history-incomplete]'), false)
  assert.equal(absent(pane, '[data-board-resume-history]'), false)
  assert.equal(hasButton(pane, 'Load earlier'), true)
  assert.equal(absent(pane, '[data-member-chip="verifier"] [data-partial="true"]'), false)

  env.clearCalls()
  await click(requireEl(pane, '[data-board-resume-history]'))

  assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=2&limit=100'])
  assert.deepEqual(shownSeqs(pane), [1])
  assert.equal(absent(pane, '[data-board-history-incomplete]'), true)
  assert.equal(hasButton(pane, 'Load earlier'), false)
  assert.equal(absent(pane, '[data-member-chip] [data-partial="true"]'), true)
  assert.match(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /verifier\s+1$/)
})

test('detail poll error during an in-flight load never stops it or leaves loading stuck after recovery', async () => {
  // Sub-check 1: held page 1 resolves while detail is in error, then detail recovers.
  {
    const posts = makePosts(500, { 12: { author: 'verifier', text: 'recover-needle-12' } })
    const { env, pane } = await openBoard(posts)
    const ctrl = interceptBackend(env)
    ctrl.holdMessages = true

    await type(requireEl(pane, '[data-board-search]'), 'recover-needle-12')
    assert.equal(ctrl.heldCount(), 1)

    ctrl.failDetail = true
    await env.tick()
    assert.equal(absent(pane, '[data-stale-notice]'), false)

    ctrl.holdMessages = false
    await ctrl.releaseAll()

    ctrl.restore()
    await env.tick()
    assert.equal(absent(pane, '[data-stale-notice]'), true)

    assert.equal(
      requireEl(pane, '[data-board-search]').value,
      'recover-needle-12',
      'expected search query to come back after recovery',
    )
    assert.equal(new Set(messagesCalls(env)).size, messagesCalls(env).length, 'the load went on: no page was asked twice')
    assert.deepEqual(shownSeqs(pane), [12])

    await click(requireEl(pane, '[data-board-filter-toggle]'))
    assert.equal(absent(pane, '[data-member-chip] [data-partial="true"]'), true)
    assert.match(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /verifier\s+1$/)
  }

  await cleanup()

  // Sub-check 2: detail recovers BEFORE held page 1 is released.
  {
    const posts = makePosts(500, { 12: { author: 'verifier', text: 'recover-needle-12' } })
    const { env, pane } = await openBoard(posts)
    const ctrl = interceptBackend(env)
    ctrl.holdMessages = true

    await type(requireEl(pane, '[data-board-search]'), 'recover-needle-12')
    assert.equal(ctrl.heldCount(), 1)

    ctrl.failDetail = true
    await env.tick()
    assert.equal(absent(pane, '[data-stale-notice]'), false)

    ctrl.failDetail = false
    ctrl.holdMessages = false
    await env.tick()
    assert.equal(absent(pane, '[data-stale-notice]'), true)
    assert.equal(ctrl.heldCount(), 1)

    assert.equal(
      requireEl(pane, '[data-board-search]').value,
      'recover-needle-12',
      'expected search query to come back after recovery while old request is in flight',
    )
    assert.equal(messagesCalls(env).length, 1, 'the load that is still in flight is not asked again')

    await ctrl.releaseAll()
    ctrl.restore()
    assert.deepEqual(shownSeqs(pane), [12])

    await click(requireEl(pane, '[data-board-filter-toggle]'))
    assert.equal(absent(pane, '[data-member-chip] [data-partial="true"]'), true)
    assert.match(textOf(requireEl(pane, '[data-member-chip="verifier"]')), /verifier\s+1$/)
  }
})

test('pt-BR shows localized searching, partial-history, and Keep loading strings', async () => {
  const posts = makePosts(500, { 12: { author: 'verifier', text: 'ancient-needle-12' } })
  const { env, pane } = await openBoard(posts, { language: 'pt-BR' })
  const ctrl = interceptBackend(env)
  ctrl.holdMessages = true

  await type(requireEl(pane, '[data-board-search]'), 'ancient-needle-12')
  assert.match(textOf(requireEl(pane, '[data-board-searching]')), /Buscando em posts antigos…/)
  assert.equal(absent(pane, '[data-board-no-match]'), true)

  ctrl.holdMessages = false
  ctrl.failMessagesMatch = 'before_seq=201'
  await ctrl.releaseAll()

  assert.match(textOf(requireEl(pane, '[data-board-history-incomplete]')), /Posts antigos não foram buscados\./)
  assert.equal(textOf(requireEl(pane, '[data-board-resume-history]')), 'Continuar carregando')
  assert.equal(absent(pane, '[data-board-no-match]'), true)

  ctrl.restore()
  await click(requireEl(pane, '[data-board-resume-history]'))
  assert.deepEqual(shownSeqs(pane), [12])
  assert.equal(absent(pane, '[data-board-history-incomplete]'), true)
})
