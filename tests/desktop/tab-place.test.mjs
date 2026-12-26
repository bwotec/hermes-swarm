// Keep each tab's place when moving around (Board scroll/filter, failed-read Board, Overview state).
// Never pass a DOM node, document, or window as an operand to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { setScopeFrom } from './board-scope.mjs'
import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  fakeGateway,
  member,
  memberRow,
  openPane,
  run,
  scrollFeed,
  setup,
  textOf,
  type,
  readMarkKey,
} from './harness.mjs'

const { READ_MARK_DELAY_MS, translate } = await import(pathToFileURL(PLUGIN_PATH).href)

const liveEnvs = []
const extraCleanups = []

async function teardown() {
  for (const fn of extraCleanups.splice(0).reverse()) await fn()
  await cleanup()
  for (const env of liveEnvs.splice(0).reverse()) env.unload()
}

afterEach(teardown)

function req(root, selector, label = selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${label}`)
  return el
}

const shownSeqs = (pane) =>
  [...pane.querySelectorAll('[data-board-feed] article[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
const firstNew = (pane) =>
  pane.querySelector('[data-unread-divider]')?.previousElementSibling?.getAttribute('data-seq') ?? null
const markOf = (env, id = 'sw1') => env.ctx.storage.get(readMarkKey(id), null)
const maxTop = () => 0

const err503 = () =>
  Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
const errNet = () => Object.assign(new Error('Network request failed'), { name: 'BrowserNetworkError' })
const err401 = () => Object.assign(new Error('401'), { status: 401 })
const err403 = () => Object.assign(new Error('403'), { status: 403 })
const err404 = () =>
  Object.assign(new Error('404'), { status: 404, body: { detail: { code: 'not_found' } } })

const makePosts = (count, special = null) =>
  Array.from({ length: count }, (_, i) => {
    const seq = i + 1
    return special?.(seq) ?? { author: seq % 2 === 0 ? 'impl-1' : 'coordinator', text: `post ${seq}` }
  })

/** Fail only the Swarm detail read while the /swarms list route still answers. */
function failSwarmRead(env, swarmId, failure) {
  const orig = env.backend.handle
  const prefix = `/swarms/${swarmId}`
  env.backend.handle = (requestPath, opts) => {
    if (requestPath === prefix || requestPath.startsWith(`${prefix}?`)) throw failure
    return orig(requestPath, opts)
  }
  const restore = () => {
    env.backend.handle = orig
  }
  extraCleanups.push(restore)
  return restore
}

async function openSwarms(swarms, { initialId = swarms[0].id, layout = null, ...options } = {}) {
  if (layout) fakeFeedLayout(layout)
  const env = await setup({ ...options, swarms })
  liveEnvs.push(env)
  const pane = await openPane(env)
  if (initialId !== null) {
    await click(req(pane, `[data-swarm-row="${initialId}"]`))
    await env.tick()
  }
  return { env, pane }
}

async function openBoard(spec, opts = {}) {
  const { language = 'en', ...rest } = opts
  const res = await openSwarms([{ id: 'sw1', title: 'Release checklist', ...spec }], { language, ...rest })
  await click(button(res.pane, translate(language, 'tab.board')))
  return res
}

/** Toggle an Overview thread card only when its current aria-expanded differs from `wantOpen` (safe for default-open cards). */
async function setThreadOpen(pane, threadId, wantOpen) {
  const selector = `[data-thread-card="${threadId}"] button[aria-expanded]`
  const want = wantOpen ? 'true' : 'false'
  const toggle = req(pane, selector)
  if (toggle.getAttribute('aria-expanded') !== want) await click(toggle)
  assert.equal(req(pane, selector).getAttribute('aria-expanded'), want, `${threadId}: aria-expanded=${want}`)
}

const threadExpanded = (pane, threadId) =>
  req(pane, `[data-thread-card="${threadId}"] button[aria-expanded]`).getAttribute('aria-expanded')
const progressExpanded = (pane) =>
  req(pane, '[data-overview-section="progress"] button[aria-expanded]').getAttribute('aria-expanded')
const retiredToggle = (pane) => req(pane, '[data-member-group="retired"] button[aria-expanded]')
const transcriptRequests = (env) => env.fake.requests.filter((r) => r.method === 'session.transcript')

/** Active Swarm fixture with real worker activity (positive last_post_seq on non-Lead rows pointing to existing posts). */
function fullSwarm(id = 'sw1', title = 'Release checklist') {
  return {
    id,
    title,
    goal: 'Ship checkout release',
    plan: {
      goal: 'Ship checkout release',
      threads: [
        {
          title: 'Alert triage',
          goal: 'Resolve blocking alerts',
          tasks: [
            { title: 'Resolve blocker', owner: 'verifier' },
            { title: 'Audit alert', owner: 'impl-1' },
          ],
        },
        {
          title: 'Core build',
          goal: 'Finish framing parser',
          tasks: [{ title: 'Build parser', owner: 'impl-1' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
      member('impl-1', {
        role: 'worker',
        status: 'working',
        run_state: 'running',
        last_post_seq: 2,
        last_post_preview: 'Parser pass ready',
      }),
      member('verifier', {
        role: 'verifier',
        status: 'needs_attention',
        run_state: 'stopped',
        last_post_seq: 1,
        last_post_preview: 'Waiting on check',
      }),
      member('fossil', {
        role: 'worker',
        run_state: 'killed',
        killed_at: 1_800_000_090,
        status: 'working',
        rule: 'killed_member',
        last_post_seq: 1,
        last_post_preview: 'Retired cleanup',
      }),
    ],
    posts: [
      { author: 'verifier', text: 'Waiting on check post 1' },
      { author: 'impl-1', text: 'Parser pass ready post 2' },
      { author: 'coordinator', text: 'Release checklist post 3' },
    ],
  }
}

/** Populate non-default state across Overview, Members, and Board for scope-drop / refusal tests. */
async function dirtyAllThreeTabs(pane) {
  // Overview: fold default-open thread-0, open default-folded thread-1, open Progress, select impl-1.
  await setThreadOpen(pane, 'thread-0', false)
  await setThreadOpen(pane, 'thread-1', true)
  if (progressExpanded(pane) !== 'true') {
    await click(req(pane, '[data-overview-section="progress"] button[aria-expanded]'))
  }
  assert.equal(progressExpanded(pane), 'true')
  await click(req(pane, '[data-team-tile="impl-1"]'))
  assert.equal(req(pane, '[data-team-tile="impl-1"]').getAttribute('aria-pressed'), 'true')

  // Members: open Retired by hand and set search value.
  await click(button(pane, 'Members'))
  if (retiredToggle(pane).getAttribute('aria-expanded') !== 'true') await click(retiredToggle(pane))
  assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'true')
  await type(req(pane, '[data-members-search] input'), 'impl')
  assert.equal(req(pane, '[data-members-search] input').value, 'impl')

  // Board: open filter panel, set Member scope, set search value.
  await click(button(pane, 'Board'))
  await click(req(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  await type(req(pane, '[data-board-search]'), 'post')
  assert.equal(req(pane, '[data-board-search]').value, 'post')
  assert.equal(absent(pane, '[data-board-scope-bar]'), false)
}

/** Verify Board, Overview, and Members all open in their fresh default states. */
async function assertAllThreeTabsFresh(pane, label) {
  await click(button(pane, 'Board'))
  assert.deepEqual(
    {
      search: req(pane, '[data-board-search]').value,
      scopeBarAbsent: absent(pane, '[data-board-scope-bar]'),
      filtersExpanded: req(pane, '[data-board-filter-toggle]').getAttribute('aria-expanded'),
    },
    { search: '', scopeBarAbsent: true, filtersExpanded: 'false' },
    `${label}: Board opens fresh`,
  )

  await click(button(pane, 'Overview'))
  assert.deepEqual(
    {
      allPressed: req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'),
      workerPressed: req(pane, '[data-team-tile="impl-1"]').getAttribute('aria-pressed'),
      thread0: threadExpanded(pane, 'thread-0'),
      thread1: threadExpanded(pane, 'thread-1'),
      progress: progressExpanded(pane),
    },
    { allPressed: 'true', workerPressed: 'false', thread0: 'true', thread1: 'false', progress: 'false' },
    `${label}: Overview opens fresh`,
  )

  await click(button(pane, 'Members'))
  assert.deepEqual(
    {
      search: req(pane, '[data-members-search] input').value,
      retiredExpanded: retiredToggle(pane).getAttribute('aria-expanded'),
    },
    { search: '', retiredExpanded: 'false' },
    `${label}: Members opens fresh`,
  )
}

// == 1. Board return opens at the reading position ===============================================

test('1. A scrolled unfiltered Board returns at the reading position with unread divider before #11 and leaves the mark at 10', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { last_post_seq: 10 }),
    member('verifier', { role: 'verifier' }),
  ]
  const { env, pane } = await openBoard(
    { members, posts: makePosts(10) },
    { layout: { clientHeight: 300, postHeight: 100 } },
  )

  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 10, 'initial dwell advances mark to 10')

  await scrollFeed(pane, 200)
  assert.equal(req(pane, '[data-board-feed]').scrollTop, 200, 'scrolled before leaving')

  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 11' })
  await env.tick()

  await click(button(pane, 'Overview'))
  env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival 12' })
  await env.tick()

  await click(button(pane, 'Board'))
  assert.deepEqual(
    {
      scrollTop: req(pane, '[data-board-feed]').scrollTop,
      latestAbsent: absent(pane, '[data-jump-latest]'),
      resumeBarAbsent: absent(pane, '[data-board-resume-bar]'),
      resumeAbsent: absent(pane, '[data-board-resume]'),
      firstNew: firstNew(pane),
    },
    {
      scrollTop: 500, // two arrivals and the divider went in above
      latestAbsent: false,
      resumeBarAbsent: true,
      resumeAbsent: true,
      firstNew: '11',
    },
    'returning to Board opens where the reader left it, with Latest and unread divider before #11',
  )

  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.deepEqual(
    {
      scrollTop: req(pane, '[data-board-feed]').scrollTop,
      latestAbsent: absent(pane, '[data-jump-latest]'),
      resumeBarAbsent: absent(pane, '[data-board-resume-bar]'),
      resumeAbsent: absent(pane, '[data-board-resume]'),
      firstNew: firstNew(pane),
      mark: markOf(env),
    },
    {
      scrollTop: 500, // two arrivals and the divider went in above
      latestAbsent: false,
      resumeBarAbsent: true,
      resumeAbsent: true,
      firstNew: '11',
      mark: 10,
    },
    'after dwell, nothing moved: the reading position, the divider and the visit mark',
  )
})

// == 2. Board round trip: query, Member scope, filter panel, folds + window slide =================

const FOLD_LAYOUT = {
  clientHeight: 300,
  lineHeight: 20,
  bodyHeight: (_el, { seq }) => (seq === 12 ? 500 : 40),
  fast: true,
}

for (const language of ['en', 'pt-BR']) {
  test(`2a. Board round trip (${language}): keeps search query, Member scope, filter panel open, and expanded fold`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator' }),
      member('impl-1', { last_post_seq: 12 }),
      member('verifier', { role: 'verifier', last_post_seq: 11 }),
    ]
    const posts = makePosts(12, (seq) => {
      if (seq === 11) return { author: 'verifier', text: 'needle-long from verifier' }
      if (seq === 12) {
        return {
          author: 'impl-1',
          text: `needle-long\n${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')}`,
        }
      }
      return null
    })
    const { pane } = await openBoard({ members, posts }, { language, layout: FOLD_LAYOUT })

    await click(req(pane, '[data-board-filter-toggle]'))
    await setScopeFrom(pane, 'impl-1')
    await type(req(pane, '[data-board-search]'), 'needle-long')
    assert.deepEqual(shownSeqs(pane), [12])

    await click(req(pane, '[data-seq="12"] [data-post-fold="more"]'))
    assert.equal(req(pane, '[data-seq="12"] [data-post-fold]').getAttribute('data-post-fold'), 'less')

    await click(button(pane, translate(language, 'tab.members')))
    await click(button(pane, translate(language, 'tab.board')))

    assert.deepEqual(
      {
        search: req(pane, '[data-board-search]').value,
        scopeLabel: absent(pane, '[data-board-scope-label]') ? null : textOf(req(pane, '[data-board-scope-label]')),
        filterExpanded: req(pane, '[data-board-filter-toggle]').getAttribute('aria-expanded'),
        chipPressed: pane.querySelector('[data-member-chip="impl-1"]')?.getAttribute('aria-pressed') ?? null,
        foldState: req(pane, '[data-seq="12"] [data-post-fold]').getAttribute('data-post-fold'),
        foldText: textOf(req(pane, '[data-seq="12"] [data-post-fold]')),
        bodyFolded: req(pane, '[data-seq="12"] [data-post-body]').getAttribute('data-folded'),
        seqs: shownSeqs(pane),
      },
      {
        search: 'needle-long',
        scopeLabel: translate(language, 'board.scope.from', { name: 'impl-1' }),
        filterExpanded: 'true',
        chipPressed: 'true',
        foldState: 'less',
        foldText: translate(language, 'board.showLess'),
        bodyFolded: null,
        seqs: [12],
      },
      `${language}: query, Member scope, open filter panel, and expanded fold survive Members round trip`,
    )
  })
}

test('2b. Board expanded fold survives window sliding away and back within one visit', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { last_post_seq: 350 }),
    member('verifier', { role: 'verifier' }),
  ]
  const posts = makePosts(350, (seq) =>
    seq === 340
      ? { author: 'impl-1', text: Array.from({ length: 30 }, (_, i) => `long #340 line ${i + 1}`).join('\n') }
      : null,
  )
  const { pane } = await openBoard(
    { members, posts },
    {
      layout: {
        clientHeight: 300,
        lineHeight: 20,
        bodyHeight: (_el, { seq }) => (seq === 340 ? 500 : 40),
        fast: true,
      },
    },
  )

  assert.equal(absent(pane, '[data-seq="340"]'), false, '#340 starts in the initial 200-post tail window')
  await click(req(pane, '[data-seq="340"] [data-post-fold="more"]'))
  assert.equal(req(pane, '[data-seq="340"] [data-post-fold]').getAttribute('data-post-fold'), 'less')

  await click(button(pane, 'Load earlier'))
  assert.equal(absent(pane, '[data-seq="340"]'), true, '#340 unmounts when the window slides earlier')

  await click(req(pane, '[data-jump-latest]'))
  assert.equal(absent(pane, '[data-seq="340"]'), false, '#340 remounts when the window slides back to latest')
  assert.equal(
    req(pane, '[data-seq="340"] [data-post-fold]').getAttribute('data-post-fold'),
    'less',
    'expanded fold survives sliding out of and back into the mounted window',
  )

  // Collapsing back removes the seq from the kept folds set.
  await click(req(pane, '[data-seq="340"] [data-post-fold="less"]'))
  assert.equal(req(pane, '[data-seq="340"] [data-post-fold]').getAttribute('data-post-fold'), 'more')
  await click(button(pane, 'Load earlier'))
  assert.equal(absent(pane, '[data-seq="340"]'), true)
  await click(req(pane, '[data-jump-latest]'))
  assert.equal(req(pane, '[data-seq="340"] [data-post-fold]').getAttribute('data-post-fold'), 'more')
})

// == 3. Visit mark unchanged by returning (+ live control) ========================================

test('3a. Visit mark stays unchanged across return and dwell while a scope is active', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { last_post_seq: 3 }),
    member('verifier', { role: 'verifier' }),
  ]
  const posts = [
    { author: 'impl-1', text: 'first' },
    { author: 'coordinator', text: 'second' },
    { author: 'impl-1', text: 'third' },
    { author: 'coordinator', text: 'fourth' },
  ]
  const { env, pane } = await openBoard({ members, posts })

  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 4)

  await click(req(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  env.backend.addPost('sw1', { author: 'coordinator', text: 'fifth' })
  env.backend.addPost('sw1', { author: 'coordinator', text: 'sixth' })
  await env.tick()
  assert.equal(markOf(env), 4)

  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  await env.advance(2 * READ_MARK_DELAY_MS)

  assert.deepEqual(
    { mark: markOf(env), seqs: shownSeqs(pane), scopeBarAbsent: absent(pane, '[data-board-scope-bar]') },
    { mark: 4, seqs: [3, 1], scopeBarAbsent: false },
    'scoped return + dwell leaves read mark at 4',
  )
})

test('3c. Control: a live unfiltered reader returns at the bottom and advances the mark after dwell', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { last_post_seq: 10 }),
    member('verifier', { role: 'verifier' }),
  ]
  const { env, pane } = await openBoard(
    { members, posts: makePosts(10) },
    { layout: { clientHeight: 300, postHeight: 100 } },
  )

  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 10)

  await click(button(pane, 'Overview'))
  env.backend.addPost('sw1', { author: 'impl-1', text: 'post 11' })
  env.backend.addPost('sw1', { author: 'impl-1', text: 'post 12' })
  await env.tick()

  await click(button(pane, 'Board'))
  assert.equal(req(pane, '[data-board-feed]').scrollTop, maxTop(pane), 'live reader returns at bottom')
  assert.equal(absent(pane, '[data-jump-latest]'), true)

  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 12, 'live unfiltered return advances mark to 12 after dwell')
})

// == 4. A held jump ends on leaving, its place and its hold stay =================================

test('4. A held jump ends on leaving Board and returns at its target with Resume and the mark held', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { last_post_seq: 12 }),
    member('verifier', { role: 'verifier' }),
  ]
  const posts = makePosts(12, (seq) => (seq === 12 ? { author: 'impl-1', text: 'check #2' } : null))
  const { env, pane } = await openSwarms(
    [{ id: 'sw1', title: 'Release checklist', members, posts }],
    { layout: { clientHeight: 300, postHeight: 100 } },
  )
  env.ctx.storage.set(readMarkKey(), 1)

  await click(req(pane, '[data-tab="board"]'))
  await click(req(pane, '[data-seq="12"] [data-seq-ref="2"]'))
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 1, 'hold keeps mark at 1 before leaving')

  await click(req(pane, '[data-tab="overview"]'))
  await click(req(pane, '[data-tab="board"]'))
  await env.advance(READ_MARK_DELAY_MS)

  assert.deepEqual(
    {
      atBottom: req(pane, '[data-board-feed]').scrollTop === maxTop(pane),
      latestAbsent: absent(pane, '[data-jump-latest]'),
      resumeAbsent: absent(pane, '[data-board-resume-bar]'),
      noticeAbsent: absent(pane, '[data-board-jump-notice]'),
      mark: markOf(env),
    },
    { atBottom: false, latestAbsent: false, resumeAbsent: false, noticeAbsent: true, mark: 1 },
    'leaving Board ends the jump, and return opens at the target with Resume, no notice and mark 1',
  )
})

// == 5. Handed scope and jumps win ================================================================

for (const language of ['en', 'pt-BR']) {
  test(`5a. Control / guard (${language}): handed scope from Members Posts wins over kept query and scope`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator' }),
      member('impl-1', { last_post_seq: 3 }),
      member('verifier', { role: 'verifier', last_post_seq: 4 }),
    ]
    const posts = [
      { author: 'impl-1', text: 'alpha start' },
      { author: 'verifier', text: 'beta review' },
      { author: 'impl-1', text: 'alpha finish' },
      { author: 'verifier', text: 'gamma verified' },
    ]
    const { pane } = await openBoard({ members, posts }, { language })

    await click(req(pane, '[data-board-filter-toggle]'))
    await setScopeFrom(pane, 'impl-1')
    await type(req(pane, '[data-board-search]'), 'alpha')
    assert.deepEqual(shownSeqs(pane), [3, 1])

    await click(button(pane, translate(language, 'tab.members')))
    await click(button(memberRow(pane, 'verifier'), translate(language, 'members.posts')))

    assert.deepEqual(
      {
        boardSelected: req(pane, '[data-tab="board"]').getAttribute('aria-selected'),
        search: req(pane, '[data-board-search]').value,
        scopeLabel: textOf(req(pane, '[data-board-scope-label]')),
        seqs: shownSeqs(pane),
      },
      {
        boardSelected: 'true',
        search: '',
        scopeLabel: translate(language, 'board.scope.from', { name: 'verifier' }),
        seqs: [4, 2],
      },
      `${language}: Members Posts hands scope for verifier and clears kept query`,
    )
  })
}

test('5b. Replaced handed scope becomes the kept scope on a subsequent tab round trip', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { last_post_seq: 3 }),
    member('verifier', { role: 'verifier', last_post_seq: 4 }),
  ]
  const posts = [
    { author: 'impl-1', text: 'alpha start' },
    { author: 'verifier', text: 'beta review' },
    { author: 'impl-1', text: 'alpha finish' },
    { author: 'verifier', text: 'gamma verified' },
  ]
  const { pane } = await openBoard({ members, posts })

  await click(req(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  await type(req(pane, '[data-board-search]'), 'alpha')

  await click(button(pane, 'Members'))
  await click(button(memberRow(pane, 'verifier'), 'Posts'))
  assert.deepEqual(shownSeqs(pane), [4, 2])

  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))

  assert.deepEqual(
    {
      search: req(pane, '[data-board-search]').value,
      scopeLabel: absent(pane, '[data-board-scope-label]') ? null : textOf(req(pane, '[data-board-scope-label]')),
      seqs: shownSeqs(pane),
    },
    { search: '', scopeLabel: 'From @verifier', seqs: [4, 2] },
    'handed scope replaces kept place and persists across the next return',
  )
})

test('5c. Control / guard: #seq jump from Overview wins over a kept away Board position', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'post 2' }),
    member('verifier', { role: 'verifier' }),
  ]
  const plan = {
    goal: 'Ship parser',
    threads: [{ title: 'Core', tasks: [{ title: 'Fix framing', owner: 'impl-1' }] }],
  }
  const { env, pane } = await openBoard(
    { members, plan, posts: makePosts(12) },
    { layout: { clientHeight: 300, postHeight: 100 } },
  )

  await env.advance(READ_MARK_DELAY_MS)
  await scrollFeed(pane, 500)
  assert.equal(req(pane, '[data-board-feed]').scrollTop, 500)

  await click(button(pane, 'Overview'))
  await click(req(pane, '[data-preview-seq="2"]'))

  const target = pane.querySelector('[data-board-feed] article[data-seq="2"]')
  assert.deepEqual(
    {
      boardSelected: req(pane, '[data-tab="board"]').getAttribute('aria-selected'),
      mounted: target !== null,
      focused: target?.getAttribute('data-focused') ?? null,
      activeTag: document.activeElement?.tagName ?? null,
      activeSeq: document.activeElement?.getAttribute?.('data-seq') ?? null,
      scrollTop: req(pane, '[data-board-feed]').scrollTop,
    },
    { boardSelected: 'true', mounted: true, focused: 'true', activeTag: 'ARTICLE', activeSeq: '2', scrollTop: 900 },
    '#seq jump from Overview lands on #2 near the older edge instead of restoring away scrollTop 500',
  )
})

// == 6. Failed read, Board ========================================================================

for (const [label, makeFailure] of [
  ['503', err503],
  ['network error', errNet],
]) {
  for (const language of ['en', 'pt-BR']) {
    test(`6a. Failed Swarm read (${label}, ${language}) with scope active keeps scope label, mounted posts, and mark`, async () => {
      const members = [
        member('coordinator', { role: 'coordinator' }),
        member('impl-1', { last_post_seq: 3 }),
        member('verifier', { role: 'verifier' }),
      ]
      const posts = [
        { author: 'impl-1', text: 'first impl post' },
        { author: 'coordinator', text: 'second lead post' },
        { author: 'impl-1', text: 'third impl post' },
        { author: 'coordinator', text: 'fourth lead post' },
      ]
      const { env, pane } = await openBoard({ members, posts }, { language })

      await env.advance(READ_MARK_DELAY_MS)
      assert.equal(markOf(env), 4)

      await click(req(pane, '[data-board-filter-toggle]'))
      await setScopeFrom(pane, 'impl-1')
      env.backend.addPost('sw1', { author: 'coordinator', text: 'fifth unread' })
      env.backend.addPost('sw1', { author: 'coordinator', text: 'sixth unread' })
      await env.tick()
      assert.deepEqual(shownSeqs(pane), [3, 1])
      assert.equal(markOf(env), 4)

      const restore = failSwarmRead(env, 'sw1', makeFailure())
      await env.tick()
      assert.equal(absent(pane, '[data-stale-notice]'), false, `${label}: stale notice shown while list answers`)
      assert.equal(absent(pane, '[data-board-feed]'), false, `${label}: Board stays under the notice`)

      restore()
      await env.tick()
      await env.advance(2 * READ_MARK_DELAY_MS)

      assert.deepEqual(
        {
          noticeAbsent: absent(pane, '[data-stale-notice]'),
          scopeLabel: absent(pane, '[data-board-scope-label]') ? null : textOf(req(pane, '[data-board-scope-label]')),
          seqs: shownSeqs(pane),
          mark: markOf(env),
        },
        {
          noticeAbsent: true,
          scopeLabel: translate(language, 'board.scope.from', { name: 'impl-1' }),
          seqs: [3, 1],
          mark: 4,
        },
        `${label} (${language}): recovery preserves scope label, mounted posts, and mark`,
      )
    })
  }
}

// == 7. Refusal and 404 drop ======================================================================

for (const [label, makeFailure] of [
  ['401', err401],
  ['403', err403],
  ['404', err404],
]) {
  test(`7. Control / guard (${label}): refusal or 404 drops kept place on Board, Overview, and Members after recovery`, async () => {
    const { env, pane } = await openSwarms([fullSwarm('sw1', 'Release checklist')])
    await dirtyAllThreeTabs(pane)

    const restore = failSwarmRead(env, 'sw1', makeFailure())
    await env.tick()
    assert.equal(absent(pane, '[role="alert"]'), false, `${label}: refusal/404 alert shown`)
    assert.equal(absent(pane, '[data-board-feed]'), true, `${label}: Board unmounted`)

    restore()
    await env.tick()
    assert.equal(absent(pane, '[role="alert"]'), true, `${label}: recovered`)

    await assertAllThreeTabsFresh(pane, `after ${label}`)
  })
}

// == 8. Overview round trip (default-open attention thread + retired worker) ======================

test('8a. Overview round trip keeps Team worker selection, Plan thread folds, and Progress open', async () => {
  const { pane } = await openSwarms([fullSwarm('sw1', 'Release checklist')])

  // Confirm initial defaults (needs_attention thread-0 opens by default).
  assert.deepEqual(
    {
      allPressed: req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'),
      thread0: threadExpanded(pane, 'thread-0'),
      thread1: threadExpanded(pane, 'thread-1'),
      progress: progressExpanded(pane),
    },
    { allPressed: 'true', thread0: 'true', thread1: 'false', progress: 'false' },
  )

  await setThreadOpen(pane, 'thread-0', false)
  await setThreadOpen(pane, 'thread-1', true)
  await click(req(pane, '[data-overview-section="progress"] button[aria-expanded]'))
  assert.equal(progressExpanded(pane), 'true')
  await click(req(pane, '[data-team-tile="impl-1"]'))
  assert.equal(req(pane, '[data-team-tile="impl-1"]').getAttribute('aria-pressed'), 'true')

  await click(button(pane, 'Board'))
  await click(button(pane, 'Overview'))

  assert.deepEqual(
    {
      workerPressed: req(pane, '[data-team-tile="impl-1"]').getAttribute('aria-pressed'),
      allPressed: req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'),
      thread0: threadExpanded(pane, 'thread-0'),
      thread1: threadExpanded(pane, 'thread-1'),
      progress: progressExpanded(pane),
    },
    { workerPressed: 'true', allPressed: 'false', thread0: 'false', thread1: 'true', progress: 'true' },
    'Team worker filter, thread folds, and Progress open survive Board round trip',
  )

  // Returning to All proves thread-0 stayed folded even with its needs_attention default.
  await click(req(pane, '[data-team-tile="all"]'))
  assert.deepEqual(
    { thread0: threadExpanded(pane, 'thread-0'), thread1: threadExpanded(pane, 'thread-1') },
    { thread0: 'false', thread1: 'true' },
    'non-default fold choice on needs_attention thread-0 survived the round trip',
  )
})

test('8b. Overview round trip resets Team filter to All when selected worker retired while away', async () => {
  const swarm = fullSwarm('sw1', 'Release checklist')
  const { env, pane } = await openSwarms([swarm])

  await click(req(pane, '[data-overview-section="progress"] button[aria-expanded]'))
  assert.equal(progressExpanded(pane), 'true')
  await click(req(pane, '[data-team-tile="impl-1"]'))
  assert.equal(req(pane, '[data-team-tile="impl-1"]').getAttribute('aria-pressed'), 'true')

  await click(button(pane, 'Board'))
  env.backend.setMembers(
    'sw1',
    swarm.members.map((m) =>
      m.name === 'impl-1'
        ? member('impl-1', {
            role: 'worker',
            run_state: 'killed',
            killed_at: 1_800_000_200,
            status: 'working',
            rule: 'killed_member',
            last_post_seq: 2,
          })
        : m,
    ),
  )
  await env.tick()

  await click(button(pane, 'Overview'))
  assert.deepEqual(
    {
      allPressed: req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'),
      retiredTileAbsent: absent(pane, '[data-team-tile="impl-1"]'),
      progress: progressExpanded(pane),
    },
    { allPressed: 'true', retiredTileAbsent: true, progress: 'true' },
    'retiring selected worker while away resets Team to All while keeping Progress open',
  )
})

// == 9. Members round trip ========================================================================

test('9a. Members round trip keeps Retired opened by hand', async () => {
  const { pane } = await openSwarms([fullSwarm('sw1', 'Release checklist')])
  await click(button(pane, 'Members'))

  assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'false')
  await click(retiredToggle(pane))
  assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'true')
  assert.equal(absent(pane, '[data-member-row="fossil"]'), false)

  await click(button(pane, 'Overview'))
  await click(button(pane, 'Members'))

  assert.deepEqual(
    {
      retiredExpanded: retiredToggle(pane).getAttribute('aria-expanded'),
      retiredRowAbsent: absent(pane, '[data-member-row="fossil"]'),
    },
    { retiredExpanded: 'true', retiredRowAbsent: false },
    'Retired opened by hand survives Overview round trip',
  )
})

for (const language of ['en', 'pt-BR']) {
  test(`9b. Members round trip (${language}) keeps search value and Retired state, and does not keep searchFocused`, async () => {
    const { pane } = await openSwarms([fullSwarm('sw1', 'Release checklist')], { language })
    await click(button(pane, translate(language, 'tab.members')))

    await click(retiredToggle(pane))
    assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'true')

    const input = req(pane, '[data-members-search] input')
    await act(async () => {
      input.focus()
    })
    assert.equal(
      req(pane, '[data-members-search]').style.outlineOffset,
      '-2px',
      'search wrap shows focus ring before leaving',
    )
    await type(input, 'impl')

    await click(button(pane, translate(language, 'tab.overview')))
    await click(button(pane, translate(language, 'tab.members')))

    assert.deepEqual(
      {
        search: req(pane, '[data-members-search] input').value,
        implRowAbsent: absent(pane, '[data-member-row="impl-1"]'),
        focusRingOffset: req(pane, '[data-members-search]').style.outlineOffset,
      },
      { search: 'impl', implRowAbsent: false, focusRingOffset: '' },
      `${language}: search value kept across return while searchFocused is not kept`,
    )

    // Clearing the restored search shows Retired still open as opened by hand.
    await type(req(pane, '[data-members-search] input'), '')
    assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'true')
    assert.equal(absent(pane, '[data-member-row="fossil"]'), false)
  })
}

// == 10. Retired toggle during a search ===========================================================

for (const language of ['en', 'pt-BR']) {
  test(`10. Retired toggle during search (${language}): disabled with aria-expanded="true", ignores clicks, restores pre-search state`, async () => {
    const { pane } = await openSwarms([fullSwarm('sw1', 'Release checklist')], { language })
    await click(button(pane, translate(language, 'tab.members')))

    const query = translate(language, 'members.retired')
    const input = req(pane, '[data-members-search] input')

    // Pre-search CLOSED: searching forces Retired open with disabled toggle; clicks do nothing; clearing restores closed.
    assert.deepEqual(
      {
        expanded: retiredToggle(pane).getAttribute('aria-expanded'),
        disabled: retiredToggle(pane).disabled,
        fossilAbsent: absent(pane, '[data-member-row="fossil"]'),
      },
      { expanded: 'false', disabled: false, fossilAbsent: true },
    )

    await type(input, query)
    assert.deepEqual(
      {
        expanded: retiredToggle(pane).getAttribute('aria-expanded'),
        disabled: retiredToggle(pane).disabled,
        hasDisabledAttr: retiredToggle(pane).hasAttribute('disabled'),
        fossilAbsent: absent(pane, '[data-member-row="fossil"]'),
      },
      { expanded: 'true', disabled: true, hasDisabledAttr: true, fossilAbsent: false },
      `${language}: Retired toggle is disabled and aria-expanded="true" during search`,
    )

    await click(retiredToggle(pane))
    assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'true')
    assert.equal(absent(pane, '[data-member-row="fossil"]'), false)

    await type(input, '')
    assert.deepEqual(
      {
        expanded: retiredToggle(pane).getAttribute('aria-expanded'),
        disabled: retiredToggle(pane).disabled,
        fossilAbsent: absent(pane, '[data-member-row="fossil"]'),
      },
      { expanded: 'false', disabled: false, fossilAbsent: true },
      `${language}: clearing search restores pre-search closed Retired state`,
    )

    // Pre-search OPEN: searching disables toggle; clicks do nothing; clearing restores open.
    await click(retiredToggle(pane))
    assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'true')

    await type(input, query)
    assert.deepEqual(
      {
        expanded: retiredToggle(pane).getAttribute('aria-expanded'),
        disabled: retiredToggle(pane).disabled,
        fossilAbsent: absent(pane, '[data-member-row="fossil"]'),
      },
      { expanded: 'true', disabled: true, fossilAbsent: false },
    )

    await click(retiredToggle(pane))
    assert.equal(retiredToggle(pane).getAttribute('aria-expanded'), 'true')

    await type(input, '')
    assert.deepEqual(
      {
        expanded: retiredToggle(pane).getAttribute('aria-expanded'),
        disabled: retiredToggle(pane).disabled,
        fossilAbsent: absent(pane, '[data-member-row="fossil"]'),
      },
      { expanded: 'true', disabled: false, fossilAbsent: false },
      `${language}: clearing search restores pre-search open Retired state`,
    )
  })
}

// == 11. Transcript is not restarted ==============================================================

test('11. Control: transcript is not restarted when returning to Members from Overview', async () => {
  const gateway = fakeGateway().child('sa-1', {
    rows: [{ role: 'user', text: 'Run checks', timestamp: 1_800_000_010, row_kind: 'message' }],
    running: true,
  })
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', {
      option_hint: 'code',
      subagent_id: 'sa-1',
      child_session_id: 'child-1',
      last_post_seq: 1,
    }),
    member('verifier', { role: 'verifier' }),
  ]
  const { env, pane } = await openSwarms(
    [
      {
        id: 'sw1',
        title: 'Release checklist',
        members,
        runs: [run('impl-1', { subagent_id: 'sa-1' })],
        posts: [{ author: 'impl-1', text: 'Working on checks' }],
      },
    ],
    { gateway },
  )

  await click(button(pane, 'Members'))
  await click(button(memberRow(pane, 'impl-1'), 'Transcript'))
  assert.equal(absent(pane, '[data-transcript]'), false, 'transcript panel opened')
  assert.ok(transcriptRequests(env).length >= 1, 'initial session.transcript request made')

  await click(button(pane, 'Overview'))
  const callsAfterLeave = transcriptRequests(env).length
  await click(button(pane, 'Members'))
  await env.tick()

  assert.deepEqual(
    {
      transcriptAbsent: absent(pane, '[data-transcript]'),
      rosterVisible: absent(pane, '[data-member-row="impl-1"]') === false,
      newTranscriptCalls: transcriptRequests(env).length - callsAfterLeave,
    },
    { transcriptAbsent: true, rosterVisible: true, newTranscriptCalls: 0 },
    'returning to Members shows roster with no transcript panel and no new session.transcript call',
  )
})

// == 12. List focus ===============================================================================

for (const language of ['en', 'pt-BR']) {
  test(`12a. List focus (${language}): clicking Swarms crumb focuses the row of the Swarm that was open`, async () => {
    const swarms = [fullSwarm('sw1', 'Release checklist'), fullSwarm('sw2', 'Billing retries')]
    const { pane } = await openSwarms(swarms, { initialId: 'sw2', language })

    const crumb = button(pane, translate(language, 'list.title'))
    await act(async () => {
      crumb.focus()
    })
    await click(crumb)

    assert.deepEqual(
      {
        focusedRow: document.activeElement?.getAttribute?.('data-swarm-row') ?? null,
        insidePane: pane.contains(document.activeElement),
      },
      { focusedRow: 'sw2', insidePane: true },
      `${language}: Swarms crumb moves focus onto [data-swarm-row="sw2"]`,
    )
  })
}

test('12b. List focus: when the Swarm is gone from the list, focus lands on [data-list-heading] with tabIndex -1', async () => {
  // Case 1: another Swarm remains in the list.
  {
    const swarms = [fullSwarm('sw1', 'Release checklist'), fullSwarm('sw2', 'Billing retries')]
    const { env, pane } = await openSwarms(swarms, { initialId: 'sw2' })
    env.backend.removeSwarm('sw2')
    await env.tick()

    const crumb = button(pane, 'Swarms')
    await act(async () => {
      crumb.focus()
    })
    await click(crumb)

    const heading = pane.querySelector('[data-list-heading]')
    assert.deepEqual(
      {
        headingPresent: heading !== null,
        tabIndex: heading?.tabIndex ?? null,
        headingFocused: Boolean(document.activeElement?.hasAttribute?.('data-list-heading')),
        insidePane: pane.contains(document.activeElement),
      },
      { headingPresent: true, tabIndex: -1, headingFocused: true, insidePane: true },
      'gone Swarm with another row remaining focuses [data-list-heading] (tabIndex -1)',
    )
  }

  await teardown()

  // Case 2: the removed Swarm was the only Swarm (empty list state).
  {
    const { env, pane } = await openSwarms([fullSwarm('sw1', 'Release checklist')], { initialId: 'sw1' })
    env.backend.removeSwarm('sw1')
    await env.tick()

    const crumb = button(pane, 'Swarms')
    await act(async () => {
      crumb.focus()
    })
    await click(crumb)

    const heading = pane.querySelector('[data-list-heading]')
    assert.deepEqual(
      {
        headingPresent: heading !== null,
        tabIndex: heading?.tabIndex ?? null,
        headingFocused: Boolean(document.activeElement?.hasAttribute?.('data-list-heading')),
        insidePane: pane.contains(document.activeElement),
      },
      { headingPresent: true, tabIndex: -1, headingFocused: true, insidePane: true },
      'gone sole Swarm (empty list) focuses [data-list-heading] (tabIndex -1)',
    )
  }
})

test('12c. Control / guard: if focus sits on a connected element elsewhere (palette path), focus stays there', async () => {
  const { env, pane } = await openSwarms([fullSwarm('sw1', 'Release checklist')], { initialId: 'sw1' })

  const external = document.createElement('button')
  external.setAttribute('id', 'host-external-focus')
  external.textContent = 'Host input'
  document.body.append(external)
  extraCleanups.push(() => external.remove())

  await act(async () => {
    external.focus()
  })
  assert.equal(document.activeElement?.getAttribute?.('id'), 'host-external-focus')

  // With no session in focus the palette path goes back to the list, while host focus stays on a connected element outside the pane.
  await act(async () => {
    env.contribution('palette').data.run()
  })
  await env.tick()

  assert.deepEqual(
    {
      listShown: absent(pane, '[data-swarm-row="sw1"]') === false,
      tabsGone: absent(pane, '[data-tab="overview"]'),
      activeId: document.activeElement?.getAttribute?.('id') ?? null,
    },
    { listShown: true, tabsGone: true, activeId: 'host-external-focus' },
    'connected focus outside the pane is not stolen when returning to list via palette',
  )
})

// == 13. Scope change drops everything ============================================================

test('13a. Control / guard: Swarm A -> B -> A through the list drops kept place on Board, Overview, and Members', async () => {
  const swarms = [fullSwarm('sw-a', 'Release checklist'), fullSwarm('sw-b', 'Billing retries')]
  const { env, pane } = await openSwarms(swarms, { initialId: 'sw-a' })

  await dirtyAllThreeTabs(pane)

  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw-b"]'))
  await env.tick()
  await assertAllThreeTabsFresh(pane, 'Swarm B')

  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw-a"]'))
  await env.tick()
  await assertAllThreeTabsFresh(pane, 'Swarm A after B')
})

test('13b. Control / guard: profile switch and connection switch drop kept place on Board, Overview, and Members', async () => {
  // Profile switch (even when the next profile has a Swarm with the same id).
  {
    const { env, pane } = await openSwarms([fullSwarm('sw-a', 'Release checklist')], { initialId: 'sw-a' })
    await dirtyAllThreeTabs(pane)

    await act(async () => {
      env.fake.profile.set('work')
    })
    await env.tick()
    await click(req(pane, '[data-swarm-row="sw-a"]'))
    await env.tick()
    await assertAllThreeTabsFresh(pane, 'after profile switch')
  }

  await teardown()

  // Connection switch.
  {
    const { env, pane } = await openSwarms([fullSwarm('sw-a', 'Release checklist')], { initialId: 'sw-a' })
    await dirtyAllThreeTabs(pane)

    await act(async () => {
      env.fake.connectionId.set('remote-1')
    })
    await env.tick()
    await click(req(pane, '[data-swarm-row="sw-a"]'))
    await env.tick()
    await assertAllThreeTabsFresh(pane, 'after connection switch')
  }
})

// == 16. Pending jump cancellation with kept search / scope+query =================================

async function settleLocal() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setImmediate(resolve))
    })
  }
}

function holdMessages(env, predicate = () => true) {
  const orig = env.backend.handle.bind(env.backend)
  const held = []
  let active = true
  const ctrl = {
    get hold() {
      return active
    },
    set hold(value) {
      active = Boolean(value)
    },
    count: () => held.length,
    seqs: () => held.map((item) => item.beforeSeq),
    async releaseAll() {
      for (const item of held.splice(0)) item.resolve()
      await settleLocal()
    },
    async rejectAll(err) {
      for (const item of held.splice(0)) item.reject(err)
      await settleLocal()
    },
    restore() {
      active = false
      env.backend.handle = orig
    },
  }
  env.backend.handle = (requestPath, opts) => {
    if (active && requestPath.includes('/messages') && predicate(requestPath, opts)) {
      const beforeSeq = Number(new URL(requestPath, 'http://plugin.invalid').searchParams.get('before_seq'))
      return new Promise((resolve, reject) => {
        held.push({
          beforeSeq,
          resolve: () => Promise.resolve().then(() => orig(requestPath, opts)).then(resolve, reject),
          reject,
        })
      })
    }
    return orig(requestPath, opts)
  }
  extraCleanups.push(async () => {
    ctrl.restore()
    await ctrl.releaseAll()
  })
  return ctrl
}

function wayBackControl(pane) {
  if (!absent(pane, '[data-board-resume]')) {
    return { selector: '[data-board-resume]', text: textOf(req(pane, '[data-board-resume]')) }
  }
  if (!absent(pane, '[data-jump-latest]')) {
    return { selector: '[data-jump-latest]', text: textOf(req(pane, '[data-jump-latest]')) }
  }
  return { selector: null, text: null }
}

async function openPendingJumpSwarm() {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'post 2' }),
    member('verifier', { role: 'verifier', last_post_seq: 230 }),
  ]
  const plan = {
    goal: 'Ship parser',
    threads: [{ title: 'Core', tasks: [{ title: 'Fix framing', owner: 'impl-1' }] }],
  }
  return openBoard(
    { members, plan, posts: makePosts(230) },
    { layout: { clientHeight: 300, postHeight: 100, fast: true } },
  )
}

test('16a. Finding C1 (kept search, held page from search): Overview jump to #2 drops kept search, offers Resume/Latest while pending, and cancels late landing', async () => {
  const { env, pane } = await openPendingJumpSwarm()

  const ctrl = holdMessages(env)
  await type(req(pane, '[data-board-search]'), 'nothing-matches')
  assert.deepEqual(
    { shown: shownSeqs(pane).length, heldCount: ctrl.count(), heldSeqs: ctrl.seqs() },
    { shown: 0, heldCount: 1, heldSeqs: [31] },
    'precondition: empty search matches 0 loaded rows with older page held',
  )

  await click(button(pane, 'Overview'))
  await click(req(pane, '[data-preview-seq="2"]'))

  const control = wayBackControl(pane)
  assert.deepEqual(
    {
      boardSelected: req(pane, '[data-tab="board"]').getAttribute('aria-selected'),
      heldCount: ctrl.count(),
      search: req(pane, '[data-board-search]').value,
      hasWayBack: control.selector !== null,
    },
    { boardSelected: 'true', heldCount: 1, search: '', hasWayBack: true },
    'while #2 page is pending, kept search is dropped and Resume or Latest is offered',
  )

  await click(req(pane, control.selector))
  await ctrl.releaseAll()
  await env.tick()

  assert.deepEqual(
    {
      focusedAbsent: absent(pane, '[data-focused="true"]'),
      target2Absent: absent(pane, '[data-seq="2"]'),
      hasHead230: shownSeqs(pane).includes(230),
    },
    { focusedAbsent: true, target2Absent: true, hasHead230: true },
    'clicking Resume/Latest cancels pending #2 jump cleanly and keeps #230 shown',
  )
})

test('16b. Finding C1 (kept search after failed history fetch): Overview jump to #2 with held /messages drops kept search, offers Resume/Latest, and cancels late landing', async () => {
  const { env, pane } = await openPendingJumpSwarm()

  const preCtrl = holdMessages(env)
  await type(req(pane, '[data-board-search]'), 'nothing-matches')
  await preCtrl.rejectAll(err503())
  preCtrl.restore()
  assert.deepEqual(
    { shown: shownSeqs(pane).length, search: req(pane, '[data-board-search]').value },
    { shown: 0, search: 'nothing-matches' },
    'precondition: kept search matches 0 loaded rows after earlier failed history fetch',
  )

  await click(button(pane, 'Overview'))
  const ctrl = holdMessages(env)
  await click(req(pane, '[data-preview-seq="2"]'))

  const control = wayBackControl(pane)
  assert.deepEqual(
    {
      boardSelected: req(pane, '[data-tab="board"]').getAttribute('aria-selected'),
      heldCount: ctrl.count(),
      heldSeqs: ctrl.seqs(),
      search: req(pane, '[data-board-search]').value,
      hasWayBack: control.selector !== null,
    },
    { boardSelected: 'true', heldCount: 1, heldSeqs: [31], search: '', hasWayBack: true },
    'while #2 page is pending after earlier history failure, kept search is dropped and Resume or Latest is offered',
  )

  await click(req(pane, control.selector))
  await ctrl.releaseAll()
  await env.tick()

  assert.deepEqual(
    {
      focusedAbsent: absent(pane, '[data-focused="true"]'),
      target2Absent: absent(pane, '[data-seq="2"]'),
      hasHead230: shownSeqs(pane).includes(230),
    },
    { focusedAbsent: true, target2Absent: true, hasHead230: true },
    'clicking Resume/Latest cancels pending #2 jump cleanly and keeps #230 shown',
  )
})

test('16c. Finding C2 (kept Member scope + search query): Overview jump to #2 drops kept scope and search, offers Resume/Latest while pending, and cancels late landing', async () => {
  const { env, pane } = await openPendingJumpSwarm()

  const preCtrl = holdMessages(env)
  await click(req(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  await type(req(pane, '[data-board-search]'), 'nothing-matches')
  await preCtrl.rejectAll(err503())
  preCtrl.restore()
  assert.deepEqual(
    {
      shown: shownSeqs(pane).length,
      scopeBarAbsent: absent(pane, '[data-board-scope-bar]'),
      search: req(pane, '[data-board-search]').value,
    },
    { shown: 0, scopeBarAbsent: false, search: 'nothing-matches' },
    'precondition: kept Member scope + search matches 0 loaded rows',
  )

  await click(button(pane, 'Overview'))
  const ctrl = holdMessages(env)
  await click(req(pane, '[data-preview-seq="2"]'))

  const control = wayBackControl(pane)
  assert.deepEqual(
    {
      boardSelected: req(pane, '[data-tab="board"]').getAttribute('aria-selected'),
      heldCount: ctrl.count(),
      heldSeqs: ctrl.seqs(),
      scopeBarAbsent: absent(pane, '[data-board-scope-bar]'),
      search: req(pane, '[data-board-search]').value,
      hasWayBack: control.selector !== null,
    },
    { boardSelected: 'true', heldCount: 1, heldSeqs: [31], scopeBarAbsent: true, search: '', hasWayBack: true },
    'while #2 page is pending, kept Member scope and search are both dropped and Resume or Latest is offered',
  )

  await click(req(pane, control.selector))
  await ctrl.releaseAll()
  await env.tick()

  assert.deepEqual(
    {
      focusedAbsent: absent(pane, '[data-focused="true"]'),
      target2Absent: absent(pane, '[data-seq="2"]'),
      hasHead230: shownSeqs(pane).includes(230),
    },
    { focusedAbsent: true, target2Absent: true, hasHead230: true },
    'clicking Resume/Latest cancels pending #2 jump cleanly with no late landing on #2',
  )
})

test('16d. Finding C control: Overview jump to #2 without a kept empty search offers Resume/Latest while pending and cancels late landing', async () => {
  const { env, pane } = await openPendingJumpSwarm()

  await click(button(pane, 'Overview'))
  const ctrl = holdMessages(env)
  await click(req(pane, '[data-preview-seq="2"]'))

  const control = wayBackControl(pane)
  assert.deepEqual(
    {
      boardSelected: req(pane, '[data-tab="board"]').getAttribute('aria-selected'),
      heldCount: ctrl.count(),
      heldSeqs: ctrl.seqs(),
      hasWayBack: control.selector !== null,
    },
    { boardSelected: 'true', heldCount: 1, heldSeqs: [31], hasWayBack: true },
    'control: without a kept empty search, pending Overview jump offers Resume or Latest',
  )

  await click(req(pane, control.selector))
  await ctrl.releaseAll()
  await env.tick()

  assert.deepEqual(
    {
      focusedAbsent: absent(pane, '[data-focused="true"]'),
      target2Absent: absent(pane, '[data-seq="2"]'),
      hasHead230: shownSeqs(pane).includes(230),
    },
    { focusedAbsent: true, target2Absent: true, hasHead230: true },
    'control: cancelling pending jump then releasing held page prevents late landing on #2',
  )
})
