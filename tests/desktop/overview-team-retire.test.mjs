// Retiring the selected worker resets the Team filter to All, and the strip hides
// when only the Lead is left. Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  member,
  openPane,
  settle,
  setup,
  textOf,
} from './harness.mjs'

const { antHueIndex } = await import(pathToFileURL(PLUGIN_PATH).href)

const T = 1_800_000_000
const cleanups = []
const liveEnvs = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  await cleanup()
  for (const env of liveEnvs.splice(0)) env.unload()
})

function req(root, selector, label = selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${label}`)
  return el
}

const section = (pane, name) => pane.querySelector(`[data-overview-section="${name}"]`)

async function openOverview(swarm = {}, options = {}) {
  const title = swarm.title ?? 'Release checklist'
  const env = await setup({
    ...options,
    swarms: [{ id: 'sw1', title, ...swarm }],
  })
  liveEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, new RegExp(title)))
  await env.tick()
  return { env, pane }
}

async function focusEl(el) {
  await act(async () => {
    el.focus()
  })
}

/** Expand a disclosure section/card only if currently collapsed (safe for default-open cards). */
async function ensureExpanded(container) {
  const toggle = req(container, 'button[aria-expanded]')
  if (toggle.getAttribute('aria-expanded') === 'false') {
    await click(toggle)
  }
}

function ringCounts(pane) {
  const ring = req(pane, '[data-progress-ring]')
  return {
    done: Number(ring.getAttribute('data-ring-done')),
    review: Number(ring.getAttribute('data-ring-review')),
    working: Number(ring.getAttribute('data-ring-working')),
    total: Number(ring.getAttribute('data-ring-total')),
  }
}

/** Ordered task titles rendered inside the expanded Progress body. */
async function progressRowTitles(pane) {
  const progress = req(pane, '[data-overview-section="progress"]')
  await ensureExpanded(progress)
  const body = progress.children[1]
  if (!body) return []
  return [...body.children]
    .map((child) => child.querySelector('span[title]')?.getAttribute('title') ?? null)
    .filter((title) => title !== null)
}

/** Ordered task titles rendered inside an expanded Plan thread card. */
async function threadTaskTitles(pane, threadId) {
  const card = req(pane, `[data-thread-card="${threadId}"]`)
  await ensureExpanded(card)
  const taskList = card.lastElementChild
  if (!taskList) return []
  return [...taskList.children]
    .map((child) => child.querySelector('span[title]')?.getAttribute('title') ?? null)
    .filter((title) => title !== null)
}

function teamWorkerTileHandles(pane) {
  const row = pane.querySelector('[data-team-row]')
  if (!row) return []
  return [...row.querySelectorAll('[data-team-tile]')]
    .map((el) => el.getAttribute('data-team-tile'))
    .filter((name) => name !== 'all')
}

function allTrioHues(pane) {
  const allBtn = req(pane, '[data-team-tile="all"]')
  return [...allBtn.querySelectorAll('[data-ant]')].map((el) => el.getAttribute('data-ant'))
}

function focusSummary(pane) {
  const active = document.activeElement
  const team = section(pane, 'team')
  const heading = team ? team.firstElementChild : null
  const progress = section(pane, 'progress')
  return {
    tag: active?.tagName ?? null,
    id: active?.getAttribute?.('id') ?? null,
    tile: active?.getAttribute?.('data-team-tile') ?? null,
    more: active?.hasAttribute?.('data-team-more') ?? false,
    isTeamHeading: Boolean(active && heading && active === heading),
    tabIndex: active?.getAttribute?.('tabindex') ?? null,
    text: active && active !== document.body ? textOf(active) : '',
    inTeam: Boolean(active && team && team.contains(active)),
    inProgress: Boolean(active && progress && progress.contains(active)),
    connected: Boolean(active?.isConnected),
  }
}

function installTrackingResizeObserver() {
  const origGlobal = globalThis.ResizeObserver
  const origWin = window.ResizeObserver
  const instances = []
  class TrackingResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.targets = []
      instances.push(this)
    }
    observe(target) {
      this.targets.push(target)
    }
    unobserve(target) {
      this.targets = this.targets.filter((t) => t !== target)
    }
    disconnect() {
      this.disconnected = true
      this.targets = []
    }
  }
  globalThis.ResizeObserver = TrackingResizeObserver
  window.ResizeObserver = TrackingResizeObserver
  cleanups.push(() => {
    if (origGlobal === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origGlobal
    if (origWin === undefined) delete window.ResizeObserver
    else window.ResizeObserver = origWin
  })
  return {
    counts: () => ({
      created: instances.length,
      disconnected: instances.filter((o) => o.disconnected).length,
      live: instances.filter((o) => !o.disconnected).length,
    }),
    async fireWidth(width) {
      await act(async () => {
        for (const inst of instances.filter((o) => !o.disconnected)) {
          for (const target of inst.targets) {
            inst.cb([{ target, contentRect: { width } }], inst)
          }
        }
      })
      await settle()
    },
  }
}

/** Wrap `env.backend.detail` so a test can diverge roster vs overview fields cleanly. */
function overrideDetail(env, transform) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => transform(orig(swarm, query))
}

function twoThreadFixture() {
  const posts = [
    { author: 'coordinator', text: 'Coordinating release checklist' },
    { author: 'alpha', text: 'Working on alpha slice' },
    { author: 'beta', text: '[done] Completed beta slice' },
    { author: 'gamma', text: '[checkpoint] Ready for review' },
  ]
  const plan = {
    goal: 'Release checklist',
    threads: [
      {
        title: 'Thread One',
        tasks: [
          { title: 'Alpha primary task', owner: 'alpha' },
          { title: 'Beta completed task', owner: 'beta' },
        ],
      },
      {
        title: 'Thread Two',
        tasks: [
          { title: 'Gamma review task', owner: 'gamma' },
          { title: 'Unowned follow-up' },
        ],
      },
    ],
  }
  const initialMembers = [
    member('coordinator', {
      role: 'coordinator',
      status: 'working',
      run_state: 'running',
      rule: 'run_active',
      last_post_seq: 1,
      last_post_preview: 'Coordinating release checklist',
    }),
    member('alpha', {
      status: 'working',
      run_state: 'running',
      rule: 'run_active',
      last_post_seq: 2,
      last_post_preview: 'Working on alpha slice',
    }),
    member('beta', {
      status: 'done',
      run_state: 'stopped',
      rule: 'latest_post_done',
      last_post_seq: 3,
      last_post_preview: 'Completed beta slice',
    }),
    member('gamma', {
      status: 'review',
      run_state: 'stopped',
      rule: 'checkpoint_awaiting_review',
      last_post_seq: 4,
      last_post_preview: 'Ready for review',
    }),
  ]
  return { posts, plan, initialMembers }
}

async function selectAlphaAndVerifyFiltered(pane) {
  await click(req(pane, '[data-team-tile="alpha"]'))
  assert.equal(req(pane, '[data-team-tile="alpha"]').getAttribute('aria-pressed'), 'true')
  assert.equal(req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'), 'false')
  assert.deepEqual(ringCounts(pane), { done: 0, review: 0, working: 1, total: 1 })
  assert.equal(pane.querySelectorAll('[data-thread-card]').length, 1)
  assert.equal(absent(pane, '[data-thread-card="thread-1"]'), true)
}

async function assertResetToUnfilteredAfterAlphaRetired(pane) {
  assert.equal(req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'), 'true', 'All becomes pressed')
  assert.equal(absent(pane, '[data-team-tile="alpha"]'), true, 'retired alpha tile removed')
  assert.deepEqual(teamWorkerTileHandles(pane), ['gamma', 'beta'], 'only live worker tiles remain')
  assert.deepEqual(
    ringCounts(pane),
    { done: 2, review: 1, working: 0, total: 4 },
    'Progress totals match exact unfiltered values',
  )
  assert.match(textOf(req(pane, '[data-overview-section="progress"]')), /2 of 4 tasks done/)

  const runningRows = [...pane.querySelectorAll('[data-running-row]')]
  assert.equal(runningRows.length, 1, 'Running matches unfiltered active review row')
  assert.equal(textOf(runningRows[0]).includes('Gamma review task'), true)

  assert.deepEqual(
    await progressRowTitles(pane),
    ['Beta completed task', 'Alpha primary task', 'Unowned follow-up'],
    'Progress rows match exact unfiltered list including retired owner work, newest finished first',
  )

  const threadIds = [...pane.querySelectorAll('[data-thread-card]')].map((el) => el.getAttribute('data-thread-card'))
  assert.deepEqual(threadIds, ['thread-0', 'thread-1'], 'all threads return unfiltered')
  const card0 = req(pane, '[data-thread-card="thread-0"]')
  const card1 = req(pane, '[data-thread-card="thread-1"]')
  assert.equal(card0.querySelectorAll('[data-thread-bar] [data-bar-segment]').length, 2)
  assert.equal(textOf(card0).includes('2/2'), true)
  assert.deepEqual(await threadTaskTitles(pane, 'thread-0'), ['Alpha primary task', 'Beta completed task'])
  assert.equal(card1.querySelectorAll('[data-thread-bar] [data-bar-segment]').length, 2)
  assert.equal(textOf(card1).includes('0/2'), true)
  assert.deepEqual(await threadTaskTitles(pane, 'thread-1'), ['Gamma review task', 'Unowned follow-up'])
}

// -- 1. Selected worker becomes killed between polls (all 3 triggers separately) ------------------

test('1a. selected worker retired by row run_state="killed" only resets to All with unfiltered totals, Progress, and threads', async () => {
  const { posts, plan, initialMembers } = twoThreadFixture()
  const { env, pane } = await openOverview({ plan, posts, members: initialMembers })
  await selectAlphaAndVerifyFiltered(pane)

  // Roster keeps run_state="stopped" and killed_at=null; ONLY the overview row sets run_state="killed".
  let forceRosterAlive = false
  overrideDetail(env, (res) => {
    if (!forceRosterAlive || !res.members) return res
    return {
      ...res,
      members: res.members.map((m) => (m.name === 'alpha' ? { ...m, run_state: 'stopped', killed_at: null } : m)),
    }
  })

  forceRosterAlive = true
  env.backend.setMembers('sw1', [
    initialMembers[0],
    member('alpha', {
      status: 'done',
      run_state: 'killed',
      rule: 'latest_post_done',
      killed_at: null,
      last_post_seq: 2,
      last_post_preview: 'Working on alpha slice',
    }),
    initialMembers[2],
    initialMembers[3],
  ])
  await env.tick()

  await assertResetToUnfilteredAfterAlphaRetired(pane)
})

test('1b. selected worker retired by roster killed_at only resets to All with unfiltered totals, Progress, and threads', async () => {
  const { posts, plan, initialMembers } = twoThreadFixture()
  const { env, pane } = await openOverview({ plan, posts, members: initialMembers })
  await selectAlphaAndVerifyFiltered(pane)

  // fakeBackend omits killed_at from overview rows; ONLY roster carries killed_at (run_state="stopped", rule="latest_post_done").
  env.backend.setMembers('sw1', [
    initialMembers[0],
    member('alpha', {
      status: 'done',
      run_state: 'stopped',
      rule: 'latest_post_done',
      killed_at: T + 120,
      last_post_seq: 2,
      last_post_preview: 'Working on alpha slice',
    }),
    initialMembers[2],
    initialMembers[3],
  ])
  await env.tick()

  await assertResetToUnfilteredAfterAlphaRetired(pane)
})

test('1c. selected worker retired by row rule="member_killed" only resets to All with unfiltered totals, Progress, and threads', async () => {
  const { posts, plan, initialMembers } = twoThreadFixture()
  const { env, pane } = await openOverview({ plan, posts, members: initialMembers })
  await selectAlphaAndVerifyFiltered(pane)

  // Both roster and overview row keep run_state="stopped" and killed_at=null; ONLY row rule is "member_killed".
  env.backend.setMembers('sw1', [
    initialMembers[0],
    member('alpha', {
      status: 'done',
      run_state: 'stopped',
      rule: 'member_killed',
      killed_at: null,
      last_post_seq: 2,
      last_post_preview: 'Working on alpha slice',
    }),
    initialMembers[2],
    initialMembers[3],
  ])
  await env.tick()

  await assertResetToUnfilteredAfterAlphaRetired(pane)
})

// -- 2. Filter never returns ----------------------------------------------------------------------

test('2. selected worker disappearing on one poll and returning alive on the next keeps All pressed and Overview unfiltered', async () => {
  const { posts, plan, initialMembers } = twoThreadFixture()
  const { env, pane } = await openOverview({ plan, posts, members: initialMembers })
  await selectAlphaAndVerifyFiltered(pane)

  // Poll 1: alpha disappears from rows -> resets to All.
  env.backend.setMembers('sw1', [initialMembers[0], initialMembers[2], initialMembers[3]])
  await env.tick()

  assert.equal(req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'), 'true', 'All pressed after disappearance')
  assert.equal(absent(pane, '[data-team-tile="alpha"]'), true, 'alpha tile absent while missing')
  assert.equal(pane.querySelectorAll('[data-thread-card]').length, 2, 'all threads visible while alpha missing')

  // Poll 2: alpha returns alive -> selection was cleared, so All stays pressed and Overview stays unfiltered.
  env.backend.setMembers('sw1', initialMembers)
  await env.tick()

  assert.equal(req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'), 'true', 'All stays pressed after alpha returns')
  assert.equal(req(pane, '[data-team-tile="alpha"]').getAttribute('aria-pressed'), 'false', 'returning alpha tile is not re-selected')
  assert.deepEqual(
    ringCounts(pane),
    { done: 1, review: 1, working: 1, total: 4 },
    'totals remain unfiltered when alpha returns alive',
  )
  assert.equal(pane.querySelectorAll('[data-running-row]').length, 2, 'Running shows both alpha and gamma unfiltered')
  const threadIds = [...pane.querySelectorAll('[data-thread-card]')].map((el) => el.getAttribute('data-thread-card'))
  assert.deepEqual(threadIds, ['thread-0', 'thread-1'], 'both threads stay visible')
  assert.equal(req(pane, '[data-thread-card="thread-0"]').querySelectorAll('[data-thread-bar] [data-bar-segment]').length, 2)
  assert.equal(req(pane, '[data-thread-card="thread-1"]').querySelectorAll('[data-thread-bar] [data-bar-segment]').length, 2)
})

// -- 3. Retired workers excluded from tiles, +N, and All trio; completed work stays ---------------

for (const [language, copy] of [
  [
    'en',
    {
      progressSummary: /3 of 5 tasks done/,
      moreLabel: /\+2 more Members/,
      doneState: 'Done',
    },
  ],
  [
    'pt-BR',
    {
      progressSummary: /3 de 5 tarefas concluídas/,
      moreLabel: /\+2 mais Membros/,
      doneState: 'Concluída',
    },
  ],
]) {
  test(`3a. ${language}: retired workers get no tile, do not count in +N under narrow fireWidth, are excluded from All trio ants, and keep completed tasks in Progress and threads`, async () => {
    // Names chosen so all 5 hue indices are distinct (antHueIndex: live-1=9, live-2=0, live-3=11, ret-1=6, ret-2=7).
    const names = ['live-1', 'live-2', 'live-3', 'ret-1', 'ret-2']
    assert.equal(new Set(names.map(antHueIndex)).size, 5, 'test fixture worker hues are pairwise distinct')

    const ro = installTrackingResizeObserver()
    const posts = [
      { author: 'coordinator', text: 'Coordinating billing retries' },
      { author: 'live-1', text: 'Implementing backoff' },
      { author: 'live-2', text: 'Writing retry tests' },
      { author: 'ret-1', text: '[done] Audited retry logs' },
      { author: 'ret-2', text: '[done] Documented handoff' },
      { author: 'live-3', text: '[done] Verified timeout caps' },
    ]
    const plan = {
      goal: 'Billing retries',
      threads: [
        {
          title: 'Active wave',
          tasks: [
            { title: 'Implement backoff', owner: 'live-1' },
            { title: 'Write retry tests', owner: 'live-2' },
            { title: 'Verify timeout caps', owner: 'live-3' },
          ],
        },
        {
          title: 'Retired wave',
          tasks: [
            { title: 'Audit retry logs', owner: 'ret-1' },
            { title: 'Document handoff', owner: 'ret-2' },
          ],
        },
      ],
    }
    // Place retired workers before live-3 (same "done" urgency) so base includes ret-1 in workers.slice(0, 3).
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 }),
      member('live-1', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 2 }),
      member('live-2', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 3 }),
      member('ret-1', {
        status: 'done',
        run_state: 'killed',
        rule: 'member_killed',
        killed_at: T + 50,
        last_post_seq: 4,
        last_post_preview: 'Audited retry logs',
      }),
      member('ret-2', {
        status: 'done',
        run_state: 'killed',
        rule: 'member_killed',
        killed_at: T + 60,
        last_post_seq: 5,
        last_post_preview: 'Documented handoff',
      }),
      member('live-3', {
        status: 'done',
        run_state: 'stopped',
        rule: 'latest_post_done',
        last_post_seq: 6,
        last_post_preview: 'Verified timeout caps',
      }),
    ]

    const { env, pane } = await openOverview({ title: 'Billing retries', plan, posts, members }, { language })

    // No retired tiles, only live workers in Team row, and All trio excludes retired hues.
    assert.equal(absent(pane, '[data-team-tile="ret-1"]'), true, 'ret-1 has no Team tile')
    assert.equal(absent(pane, '[data-team-tile="ret-2"]'), true, 'ret-2 has no Team tile')
    assert.deepEqual(teamWorkerTileHandles(pane), ['live-1', 'live-2', 'live-3'])
    assert.equal(absent(pane, '[data-team-more]'), true, 'default width needs no +N with 3 live workers')
    assert.deepEqual(
      allTrioHues(pane),
      [`hue-${antHueIndex('live-1')}`, `hue-${antHueIndex('live-2')}`, `hue-${antHueIndex('live-3')}`],
      'All trio ants match live workers only and exclude retired hues',
    )

    // Width 250px -> slots=4 (All + 3 live tiles): retired workers must not force +N.
    await ro.fireWidth(250)
    assert.equal(absent(pane, '[data-team-more]'), true, '250px fits 3 live workers without +N')
    assert.deepEqual(teamWorkerTileHandles(pane), ['live-1', 'live-2', 'live-3'])

    // Width 120px -> 2 tiles in each of 2 rows (All + 3 live): retired workers still must not force +N.
    await ro.fireWidth(120)
    assert.equal(absent(pane, '[data-team-more]'), true, '120px fits 3 live workers in two rows')
    assert.deepEqual(teamWorkerTileHandles(pane), ['live-1', 'live-2', 'live-3'])

    // A fourth live worker (All + 2 visible live tiles + +N): +2 live hidden, never +4.
    env.backend.setMembers('sw1', [...members, member('live-4', { status: 'working', run_state: 'running', rule: 'run_active' })])
    await env.tick()
    const moreBtn = req(pane, '[data-team-more]')
    assert.match(textOf(moreBtn), /\+2\b/, '+N counts only hidden live workers (+2, not +4)')
    assert.match(moreBtn.getAttribute('aria-label') ?? '', copy.moreLabel)
    env.backend.setMembers('sw1', members)
    await env.tick()

    // Completed tasks of retired workers stay credited in Progress and Plan threads.
    assert.deepEqual(ringCounts(pane), { done: 3, review: 0, working: 2, total: 5 })
    assert.match(textOf(req(pane, '[data-overview-section="progress"]')), copy.progressSummary)
    assert.deepEqual(await progressRowTitles(pane), ['Verify timeout caps', 'Document handoff', 'Audit retry logs'])

    const retiredThread = req(pane, '[data-thread-card="thread-1"]')
    assert.equal(textOf(retiredThread).includes('2/2'), true)
    assert.equal(textOf(req(retiredThread, '[data-thread-state]')), copy.doneState)
    assert.deepEqual(await threadTaskTitles(pane, 'thread-1'), ['Audit retry logs', 'Document handoff'])
  })

  test(`3b. ${language}: All trio renders only live workers when fewer than 3 live workers remain alongside retired workers`, async () => {
    const posts = [
      { author: 'coordinator', text: 'Starting check' },
      { author: 'live-1', text: 'Active work' },
      { author: 'live-2', text: '[done] Done work' },
      { author: 'ret-1', text: '[done] Retired work' },
    ]
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 }),
      member('live-1', { status: 'working', run_state: 'running', last_post_seq: 2 }),
      member('live-2', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3 }),
      member('ret-1', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 50, last_post_seq: 4 }),
    ]
    const { pane } = await openOverview({ plan: { goal: 'Two live workers' }, posts, members }, { language })

    assert.equal(absent(pane, '[data-team-tile="ret-1"]'), true)
    assert.deepEqual(
      allTrioHues(pane),
      [`hue-${antHueIndex('live-1')}`, `hue-${antHueIndex('live-2')}`],
      'All trio renders 2 live ants and omits ret-1',
    )
  })
}

// -- 4. Lead-only and empty states ----------------------------------------------------------------

for (const [language, copy] of [
  ['en', { noMembers: 'No Members registered yet.' }],
  ['pt-BR', { noMembers: 'Nenhum Membro registrado ainda.' }],
]) {
  test(`4a. ${language}: when only Lead remains alive with retired workers, strip hides, Lead keeps preview, no empty line, and ResizeObserver disconnects`, async () => {
    const ro = installTrackingResizeObserver()
    const posts = [
      { author: 'coordinator', text: 'Lead ready for final check' },
      { author: 'live-1', text: '[done] Completed live slice' },
      { author: 'ret-1', text: '[done] Completed retired slice' },
    ]
    const plan = {
      goal: 'Release checklist',
      threads: [
        {
          title: 'Final thread',
          tasks: [
            { title: 'Final live task', owner: 'live-1' },
            { title: 'Earlier retired task', owner: 'ret-1' },
          ],
        },
      ],
    }
    const lead = member('coordinator', {
      role: 'coordinator',
      status: 'working',
      run_state: 'running',
      rule: 'run_active',
      last_post_seq: 1,
      last_post_preview: 'Lead ready for final check',
    })
    const liveWorker = member('live-1', {
      status: 'working',
      run_state: 'running',
      rule: 'run_active',
      last_post_seq: 2,
      last_post_preview: 'Completed live slice',
    })
    const retiredWorker = member('ret-1', {
      status: 'done',
      run_state: 'killed',
      rule: 'member_killed',
      killed_at: T + 50,
      last_post_seq: 3,
      last_post_preview: 'Completed retired slice',
    })

    const { env, pane } = await openOverview({ plan, posts, members: [lead, liveWorker, retiredWorker] }, { language })
    assert.equal(pane.querySelector('[data-team-row]') !== null, true, 'strip mounted while live-1 is alive')
    assert.equal(ro.counts().live, 1, 'one live ResizeObserver while strip is mounted')

    // Last live worker retires -> only Lead remains alive alongside retired workers.
    env.backend.setMembers('sw1', [
      lead,
      member('live-1', {
        status: 'done',
        run_state: 'killed',
        rule: 'member_killed',
        killed_at: T + 90,
        last_post_seq: 2,
        last_post_preview: 'Completed live slice',
      }),
      retiredWorker,
    ])
    await env.tick()

    const teamSec = req(pane, '[data-overview-section="team"]')
    assert.equal(absent(pane, '[data-team-row]'), true, 'Team strip hides when only Lead is alive')
    const leadCard = req(teamSec, '[data-team-lead]')
    assert.equal(textOf(leadCard).includes('Lead ready for final check'), true, 'Lead row keeps its preview')
    assert.equal(textOf(teamSec).includes(copy.noMembers), false, 'no "No Members" line when Lead and retired exist')
    const obs = ro.counts()
    assert.equal(obs.live, 0, 'ResizeObserver disconnects when strip unmounts')
    assert.equal(obs.disconnected, obs.created, 'every created ResizeObserver is disconnected')
    assert.equal(obs.created >= 1, true, 'at least one ResizeObserver had been created')

    // Completed work of retired workers stays visible in Progress and threads.
    assert.deepEqual(ringCounts(pane), { done: 2, review: 0, working: 0, total: 2 })
    assert.deepEqual(await threadTaskTitles(pane, 'thread-0'), ['Final live task', 'Earlier retired task'])
  })

  test(`4b. ${language}: with no Lead and only retired workers, Team renders no strip and no "No Members" line`, async () => {
    const ro = installTrackingResizeObserver()
    const posts = [{ author: 'ret-1', text: '[done] Completed before retirement' }]
    const plan = {
      goal: 'Retired only',
      threads: [{ title: 'Done work', tasks: [{ title: 'Retired deliverable', owner: 'ret-1' }] }],
    }
    const members = [
      member('ret-1', {
        status: 'done',
        run_state: 'killed',
        rule: 'member_killed',
        killed_at: T + 50,
        last_post_seq: 1,
        last_post_preview: 'Completed before retirement',
      }),
    ]

    const { pane } = await openOverview({ plan, posts, members }, { language })
    const teamSec = req(pane, '[data-overview-section="team"]')
    assert.equal(absent(pane, '[data-team-row]'), true, 'no Team strip with only retired workers')
    assert.equal(absent(pane, '[data-team-lead]'), true, 'no Lead row when Lead is absent')
    assert.equal(textOf(teamSec).includes(copy.noMembers), false, 'no "No Members" line when retired rows exist')
    assert.equal(ro.counts().live, 0, 'no live ResizeObserver when strip is absent')
  })

  test(`4c. ${language}: control with no rows at all keeps the "No Members" line rendered`, async () => {
    const { pane } = await openOverview({ plan: { goal: 'Fresh Swarm' }, posts: [], members: [] }, { language })
    const teamSec = req(pane, '[data-overview-section="team"]')
    assert.equal(absent(pane, '[data-team-row]'), true)
    assert.equal(absent(pane, '[data-team-lead]'), true)
    assert.equal(textOf(teamSec).includes(copy.noMembers), true, '"No Members" stays rendered when roster is empty')
  })
}

// -- 5. Focus management and no aria-live ---------------------------------------------------------

test('5a. focus on retiring worker tile moves to All when another live worker stays', async () => {
  const posts = [
    { author: 'coordinator', text: 'Coordinating wave' },
    { author: 'alpha', text: 'Alpha working' },
    { author: 'beta', text: 'Beta working' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const beta = member('beta', { status: 'working', run_state: 'running', last_post_seq: 3 })
  const { env, pane } = await openOverview({ plan: { goal: 'Focus move to All' }, posts, members: [lead, alpha, beta] })

  const alphaTile = req(pane, '[data-team-tile="alpha"]')
  await click(alphaTile)
  await focusEl(alphaTile)
  assert.equal(focusSummary(pane).tile, 'alpha')

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    beta,
  ])
  await env.tick()

  const focused = focusSummary(pane)
  assert.equal(focused.tile, 'all', 'focus moves to All tile when focused worker retires')
  assert.equal(focused.inTeam, true)
  assert.equal(focused.connected, true)
  assert.equal(req(pane, '[data-team-tile="all"]').getAttribute('aria-pressed'), 'true')
})

test('5b. focus on last live worker tile moves to Team heading (tabIndex=-1) when it retires', async () => {
  const posts = [
    { author: 'coordinator', text: 'Coordinating final worker' },
    { author: 'alpha', text: 'Alpha finishing' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const { env, pane } = await openOverview({ plan: { goal: 'Focus move to heading' }, posts, members: [lead, alpha] })

  const alphaTile = req(pane, '[data-team-tile="alpha"]')
  await click(alphaTile)
  await focusEl(alphaTile)
  assert.equal(focusSummary(pane).tile, 'alpha')

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
  ])
  await env.tick()

  assert.equal(absent(pane, '[data-team-row]'), true, 'strip hides after last worker retires')
  const focused = focusSummary(pane)
  assert.equal(focused.isTeamHeading, true, 'focus moves to Team heading when strip disappears')
  assert.equal(focused.tabIndex, '-1', 'Team heading has tabIndex=-1')
  assert.equal(focused.text, 'Team')
  assert.equal(focused.inTeam, true)
  assert.equal(focused.connected, true)
})

test('5c. focus on All tile moves to Team heading (tabIndex=-1) when last live worker retires', async () => {
  const posts = [
    { author: 'coordinator', text: 'Coordinating final worker' },
    { author: 'alpha', text: 'Alpha finishing' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const { env, pane } = await openOverview({ plan: { goal: 'All focus to heading' }, posts, members: [lead, alpha] })

  await focusEl(req(pane, '[data-team-tile="all"]'))
  assert.equal(focusSummary(pane).tile, 'all')

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
  ])
  await env.tick()

  assert.equal(absent(pane, '[data-team-row]'), true)
  const focused = focusSummary(pane)
  assert.equal(focused.isTeamHeading, true, 'focus moves from All to Team heading when strip disappears')
  assert.equal(focused.tabIndex, '-1')
  assert.equal(focused.text, 'Team')
  assert.equal(focused.inTeam, true)
  assert.equal(focused.connected, true)
})

test('5d. focus on [data-team-more] moves to All when +N goes away and strip stays', async () => {
  const ro = installTrackingResizeObserver()
  const posts = [
    { author: 'coordinator', text: 'Coordinating narrow team' },
    { author: 'alpha', text: 'Alpha active' },
    { author: 'beta', text: 'Beta active' },
    { author: 'gamma', text: 'Gamma active' },
    { author: 'delta', text: 'Delta active' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const beta = member('beta', { status: 'working', run_state: 'running', last_post_seq: 3 })
  const gamma = member('gamma', { status: 'working', run_state: 'running', last_post_seq: 4 })
  const delta = member('delta', { status: 'working', run_state: 'running', last_post_seq: 5 })
  const { env, pane } = await openOverview({ plan: { goal: 'Narrow overflow' }, posts, members: [lead, alpha, beta, gamma, delta] })

  await ro.fireWidth(120)
  const moreBtn = req(pane, '[data-team-more]')
  await focusEl(moreBtn)
  assert.equal(focusSummary(pane).more, true)

  // Retire beta, gamma and delta so 1 live worker stays and +N disappears while the strip remains.
  env.backend.setMembers('sw1', [
    lead,
    alpha,
    member('beta', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 3 }),
    member('gamma', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 85, last_post_seq: 4 }),
    member('delta', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 86, last_post_seq: 5 }),
  ])
  await env.tick()

  assert.equal(absent(pane, '[data-team-more]'), true, '+N button removed when 1 live worker fits')
  assert.equal(pane.querySelector('[data-team-row]') !== null, true, 'Team strip stays mounted')
  const focused = focusSummary(pane)
  assert.equal(focused.tile, 'all', 'focus moves from removed +N button to All tile')
  assert.equal(focused.inTeam, true)
  assert.equal(focused.connected, true)
})

test('5e. focus on [data-team-more] moves to Team heading (tabIndex=-1) when +N and strip go away', async () => {
  const ro = installTrackingResizeObserver()
  const posts = [
    { author: 'coordinator', text: 'Coordinating narrow team' },
    { author: 'alpha', text: 'Alpha active' },
    { author: 'beta', text: 'Beta active' },
    { author: 'gamma', text: 'Gamma active' },
    { author: 'delta', text: 'Delta active' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const beta = member('beta', { status: 'working', run_state: 'running', last_post_seq: 3 })
  const gamma = member('gamma', { status: 'working', run_state: 'running', last_post_seq: 4 })
  const delta = member('delta', { status: 'working', run_state: 'running', last_post_seq: 5 })
  const { env, pane } = await openOverview({ plan: { goal: 'Narrow strip hide' }, posts, members: [lead, alpha, beta, gamma, delta] })

  await ro.fireWidth(120)
  await focusEl(req(pane, '[data-team-more]'))
  assert.equal(focusSummary(pane).more, true)

  // All 4 workers retire -> both +N and the entire strip disappear.
  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    member('beta', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 85, last_post_seq: 3 }),
    member('gamma', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 90, last_post_seq: 4 }),
    member('delta', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 91, last_post_seq: 5 }),
  ])
  await env.tick()

  assert.equal(absent(pane, '[data-team-row]'), true)
  const focused = focusSummary(pane)
  assert.equal(focused.isTeamHeading, true, 'focus moves from removed +N to Team heading when strip hides')
  assert.equal(focused.tabIndex, '-1')
  assert.equal(focused.text, 'Team')
  assert.equal(focused.inTeam, true)
  assert.equal(focused.connected, true)
})

test('5f. control: focus on a different live worker tile stays there when another worker retires', async () => {
  const posts = [
    { author: 'coordinator', text: 'Coordinating team' },
    { author: 'alpha', text: 'Alpha active' },
    { author: 'beta', text: 'Beta active' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const beta = member('beta', { status: 'working', run_state: 'running', last_post_seq: 3 })
  const { env, pane } = await openOverview({ plan: { goal: 'Focus control live tile' }, posts, members: [lead, alpha, beta] })

  await click(req(pane, '[data-team-tile="alpha"]'))
  await focusEl(req(pane, '[data-team-tile="beta"]'))
  assert.equal(focusSummary(pane).tile, 'beta')

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    beta,
  ])
  await env.tick()

  const focused = focusSummary(pane)
  assert.equal(focused.tile, 'beta', 'focus stays on unaffected live worker tile')
  assert.equal(focused.connected, true)
})

test('5g. control: focus outside Team stays outside Team when a worker retires and when the strip hides', async () => {
  const posts = [
    { author: 'coordinator', text: 'Coordinating team' },
    { author: 'alpha', text: 'Alpha active' },
    { author: 'beta', text: 'Beta active' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const beta = member('beta', { status: 'working', run_state: 'running', last_post_seq: 3 })
  const plan = {
    goal: 'Focus control outside Team',
    threads: [{ title: 'Work', tasks: [{ title: 'Alpha task', owner: 'alpha' }, { title: 'Beta task', owner: 'beta' }] }],
  }
  const { env, pane } = await openOverview({ plan, posts, members: [lead, alpha, beta] })

  await click(req(pane, '[data-team-tile="alpha"]'))
  const progressToggle = req(pane, '[data-overview-section="progress"] button[aria-expanded]')
  await focusEl(progressToggle)
  assert.equal(focusSummary(pane).inProgress, true)

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    beta,
  ])
  await env.tick()
  let focused = focusSummary(pane)
  assert.equal(focused.inProgress, true, 'focus stays on Progress toggle after first retirement')
  assert.equal(focused.inTeam, false)
  assert.equal(focused.connected, true)

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    member('beta', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 90, last_post_seq: 3 }),
  ])
  await env.tick()
  focused = focusSummary(pane)
  assert.equal(focused.inProgress, true, 'focus stays on Progress toggle after strip hides')
  assert.equal(focused.inTeam, false)
  assert.equal(focused.connected, true)
})

test('5h. control: focus on an <input> text field stays there when a worker retires and when the strip hides', async () => {
  const externalInput = document.createElement('input')
  externalInput.type = 'text'
  externalInput.id = 'external-composer-input'
  document.body.append(externalInput)
  cleanups.push(() => externalInput.remove())

  const posts = [
    { author: 'coordinator', text: 'Coordinating team' },
    { author: 'alpha', text: 'Alpha active' },
    { author: 'beta', text: 'Beta active' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const beta = member('beta', { status: 'working', run_state: 'running', last_post_seq: 3 })
  const { env, pane } = await openOverview({ plan: { goal: 'Focus control input' }, posts, members: [lead, alpha, beta] })

  await click(req(pane, '[data-team-tile="alpha"]'))
  await focusEl(externalInput)
  assert.equal(focusSummary(pane).id, 'external-composer-input')

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    beta,
  ])
  await env.tick()
  let focused = focusSummary(pane)
  assert.equal(focused.tag, 'INPUT', 'focus stays in external input after worker retires')
  assert.equal(focused.id, 'external-composer-input')
  assert.equal(focused.inTeam, false)
  assert.equal(focused.connected, true)

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    member('beta', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 90, last_post_seq: 3 }),
  ])
  await env.tick()
  focused = focusSummary(pane)
  assert.equal(focused.tag, 'INPUT', 'focus stays in external input after strip hides')
  assert.equal(focused.id, 'external-composer-input')
  assert.equal(focused.inTeam, false)
  assert.equal(focused.connected, true)
})

test('5i. control: no [aria-live] region exists in Team on render or after worker retirement', async () => {
  const posts = [
    { author: 'coordinator', text: 'Coordinating team' },
    { author: 'alpha', text: 'Alpha active' },
    { author: 'beta', text: 'Beta active' },
  ]
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', last_post_seq: 1 })
  const alpha = member('alpha', { status: 'working', run_state: 'running', last_post_seq: 2 })
  const beta = member('beta', { status: 'working', run_state: 'running', last_post_seq: 3 })
  const { env, pane } = await openOverview({ plan: { goal: 'No aria-live' }, posts, members: [lead, alpha, beta] })

  const assertNoAriaLive = (phase) => {
    const teamSec = req(pane, '[data-overview-section="team"]')
    assert.equal(teamSec.hasAttribute('aria-live'), false, `${phase}: Team section has no aria-live`)
    assert.equal(teamSec.querySelectorAll('[aria-live]').length, 0, `${phase}: no [aria-live] inside Team`)
  }

  assertNoAriaLive('initial render')
  await click(req(pane, '[data-team-tile="alpha"]'))
  assertNoAriaLive('worker selected')

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    beta,
  ])
  await env.tick()
  assertNoAriaLive('selected worker retired')

  env.backend.setMembers('sw1', [
    lead,
    member('alpha', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 80, last_post_seq: 2 }),
    member('beta', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 90, last_post_seq: 3 }),
  ])
  await env.tick()
  assertNoAriaLive('last live worker retired')
})
