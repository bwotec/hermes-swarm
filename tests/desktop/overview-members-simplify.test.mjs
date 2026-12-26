// Overview and Members/Transcript focus, ResizeObserver, reveal, and helper parity:
// 1. Keyboard focus returns to the same Transcript button across close, group changes, focusMember, and Swarm switches.
// 2. TeamSection keeps one ResizeObserver across re-renders and worker-count changes (no observer churn).
// 3. focusMember store-update discipline and batched single-pass reveal in MembersTab.
// 4. openMemberPost removal + behavioral parity for SeqLink, ProgressRing, TaskGlyph, MemberBadge, and memberPlanTask.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  React,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  fakeGateway,
  member,
  memberRow,
  mount,
  openMembers,
  openPane,
  run,
  settle,
  setup,
  textOf,
  type,
  readMarkKey, showRetired,
} from './harness.mjs'

const { READ_MARK_DELAY_MS } = await import(pathToFileURL(PLUGIN_PATH).href)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const cleanups = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  await cleanup()
})

const controllerOf = (env) => env.contribution('statusBar.right').render().props.value

function req(root, selector, label = selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${label}`)
  return el
}

function focusInfo() {
  const active = document.activeElement
  return {
    tag: active?.tagName ?? null,
    member: active?.closest?.('[data-member-row]')?.getAttribute('data-member-row') ?? null,
    control: active?.closest?.('[data-member-control]')?.getAttribute('data-member-control') ?? null,
    label: active?.getAttribute?.('aria-label') ?? null,
    connected: Boolean(active?.isConnected),
  }
}

const searchInput = (pane) => req(pane, '[data-members-search] input', 'Members search input')

const groupOfRow = (pane, name) =>
  memberRow(pane, name)?.closest('[data-member-group]')?.getAttribute('data-member-group') ?? null

async function openTranscript(pane, name) {
  const btn = req(memberRow(pane, name), '[data-member-control="transcript"]', `Transcript button for @${name}`)
  await act(async () => {
    btn.focus()
  })
  await click(btn)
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

function installSvgAnimateSpy() {
  const proto = window.SVGElement.prototype
  const origDesc = Object.getOwnPropertyDescriptor(proto, 'animate')
  const origMatchMedia = window.matchMedia
  let started = 0
  let cancelled = 0
  Object.defineProperty(proto, 'animate', {
    configurable: true,
    writable: true,
    value() {
      started += 1
      let done = false
      return {
        cancel() {
          if (!done) {
            done = true
            cancelled += 1
          }
        },
      }
    },
  })
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  cleanups.push(() => {
    if (origDesc) Object.defineProperty(proto, 'animate', origDesc)
    else delete proto.animate
    window.matchMedia = origMatchMedia
  })
  return {
    counts: () => ({ started, cancelled, active: started - cancelled }),
  }
}

function tileDotBackground(container) {
  const ant = container?.querySelector('[data-ant]')
  const wrap = ant?.parentElement
  if (!wrap) return null
  const dot = [...wrap.children].find(
    (child) => child !== ant && child.getAttribute('aria-hidden') === 'true' && child.style?.borderRadius === '50%',
  )
  return dot?.style?.background ?? null
}

function badgeHeaderFacts(container) {
  const ant = req(container, '[data-ant]')
  const statusEl = req(container, '[data-status]')
  const handle = [...container.querySelectorAll('span')].find((el) => /^@[\w-]+$/.test(textOf(el)))
  return {
    handle: textOf(handle),
    statusText: textOf(statusEl),
    dataStatus: statusEl.getAttribute('data-status'),
    tip: statusEl.closest('[data-tip]')?.getAttribute('data-tip') ?? null,
    ant: ant.getAttribute('data-ant'),
    pose: ant.getAttribute('data-ant-pose'),
    dotBg: tileDotBackground(container),
  }
}

const msgRow = (text) => ({ role: 'assistant', text, timestamp: 1_800_000_010, row_kind: 'message' })

async function openOverview(swarm = {}, options = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

async function openProfiledPane(env, onRender) {
  const row = env.contribution('palette').data
  await mount(React.createElement(row.icon))
  await act(async () => {
    row.run()
  })
  await env.tick()
  const workspace = env.fake.lastWorkspace()
  if (!workspace) throw new Error('the palette row did not open a workspace')
  const pane = await mount(React.createElement(React.Profiler, { id: 'pane', onRender }, workspace.options.render()))
  await env.tick()
  return pane
}

// -- 1. Keyboard focus return in Members (guards deleting transcriptButtonsRef) -------------------

test('1. keyboard focus returns to the same Transcript button across transcript close, group changes, focusMember, and Swarm switches', async (t) => {
  await t.test('closing a transcript returns focus to the exact Member Transcript button (prefix-overlapping names, expanded Retired, and search-revealed Retired)', async () => {
    const gateway = fakeGateway()
      .child('sa-1', { rows: [msgRow('row impl-1')], running: false })
      .child('sa-10', { rows: [msgRow('row impl-10')], running: false })
      .child('sa-old', { rows: [msgRow('row old-1')], running: false })
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
      member('impl-10', { run_state: 'running', status: 'working', subagent_id: 'sa-10' }),
      member('old-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_050, subagent_id: 'sa-old' }),
    ]
    const runs = [
      run('impl-1', { subagent_id: 'sa-1' }),
      run('impl-10', { subagent_id: 'sa-10' }),
      run('old-1', { subagent_id: 'sa-old', ended_at: 1_800_000_050, end_status: 'killed' }),
    ]
    const plan = { tasks: { 'old-1': 'Legacy cleanup' } }
    const { pane } = await openMembers({ gateway, swarm: { members, runs, plan } })

    for (const name of ['impl-1', 'impl-10']) {
      await openTranscript(pane, name)
      assert.equal(document.activeElement?.closest('[data-transcript]') !== null, true, `${name}: focus enters transcript`)
      await click(button(pane, 'All Members'))
      assert.deepEqual(
        focusInfo(),
        { tag: 'BUTTON', member: name, control: 'transcript', label: `Transcript for @${name}`, connected: true },
        `${name}: closing transcript returns focus to exact Transcript button`,
      )
    }

    // Expanded Retired group: open and close @old-1 transcript returns focus to @old-1 Transcript button.
    const retiredToggle = req(pane, '[data-member-group="retired"] button[aria-expanded]')
    await click(retiredToggle)
    await openTranscript(pane, 'old-1')
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      focusInfo(),
      { tag: 'BUTTON', member: 'old-1', control: 'transcript', label: 'Transcript for @old-1', connected: true },
      'expanded Retired: closing transcript returns focus to @old-1 Transcript button',
    )
    assert.equal(req(pane, '[data-member-group="retired"] button[aria-expanded]').getAttribute('aria-expanded'), 'true')

    // Collapse Retired, reveal @old-1 via search query, open and close transcript -> focus returns to @old-1.
    await click(req(pane, '[data-member-group="retired"] button[aria-expanded]'))
    assert.equal(absent(pane, '[data-member-row="old-1"]'), true)
    await type(searchInput(pane), 'Legacy')
    assert.equal(absent(pane, '[data-member-row="old-1"]'), false)
    await openTranscript(pane, 'old-1')
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      { ...focusInfo(), searchValue: searchInput(pane).value },
      {
        tag: 'BUTTON',
        member: 'old-1',
        control: 'transcript',
        label: 'Transcript for @old-1',
        connected: true,
        searchValue: 'Legacy',
      },
      'search-revealed Retired: closing transcript keeps search and returns focus to @old-1 Transcript button',
    )
  })

  await t.test('member-group changes while transcript is open (ACTIVE -> STANDING BY, active -> closed TEAM) and live roster moves keep focus on the connected Transcript button', async () => {
    const gateway = fakeGateway()
      .child('sa-1', { rows: [msgRow('impl-1 trace')], running: false })
      .child('sa-2', { rows: [msgRow('impl-2 trace')], running: false })
    const initialMembers = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
      member('impl-2', { run_state: 'stopped', status: 'idle', subagent_id: 'sa-2' }),
    ]
    const runs = [run('impl-1', { subagent_id: 'sa-1' }), run('impl-2', { subagent_id: 'sa-2' })]
    const { env, pane } = await openMembers({ gateway, swarm: { state: 'active', members: initialMembers, runs } })

    assert.equal(groupOfRow(pane, 'impl-1'), 'active')

    // Open @impl-1 transcript, move @impl-1 from ACTIVE to STANDING BY while open, then close.
    await openTranscript(pane, 'impl-1')
    env.backend.setMembers('sw1', [
      initialMembers[0],
      member('impl-1', { run_state: 'stopped', status: 'done', subagent_id: 'sa-1' }),
      initialMembers[2],
    ])
    await env.tick()
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      { ...focusInfo(), group: groupOfRow(pane, 'impl-1') },
      {
        tag: 'BUTTON',
        member: 'impl-1',
        control: 'transcript',
        label: 'Transcript for @impl-1',
        connected: true,
        group: 'standingBy',
      },
      'ACTIVE -> STANDING BY while transcript open returns focus to connected button in STANDING BY',
    )

    // Open @impl-1 transcript again, close the Swarm (STANDING BY -> TEAM) while open, then close transcript.
    await openTranscript(pane, 'impl-1')
    env.backend.setState('sw1', 'closed')
    await env.tick()
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      { ...focusInfo(), group: groupOfRow(pane, 'impl-1') },
      {
        tag: 'BUTTON',
        member: 'impl-1',
        control: 'transcript',
        label: 'Transcript for @impl-1',
        connected: true,
        group: 'team',
      },
      'Swarm closing while transcript open returns focus to connected button in TEAM',
    )

    // Live roster move (TEAM -> active ACTIVE -> RETIRED while Retired is expanded) keeps focus on @impl-1 Transcript button.
    env.backend.setState('sw1', 'active')
    env.backend.setMembers('sw1', [
      initialMembers[0],
      member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
      member('impl-2', { run_state: 'stopped', status: 'idle', subagent_id: 'sa-2' }),
      member('old-0', { run_state: 'killed', status: 'done', killed_at: 1_800_000_040 }),
    ])
    await env.tick()
    assert.deepEqual(
      { ...focusInfo(), group: groupOfRow(pane, 'impl-1') },
      {
        tag: 'BUTTON',
        member: 'impl-1',
        control: 'transcript',
        label: 'Transcript for @impl-1',
        connected: true,
        group: 'active',
      },
      'live TEAM -> ACTIVE move keeps focus on @impl-1 Transcript button',
    )

    // Expand Retired, re-focus @impl-1 Transcript button, then retire @impl-1 on a poll.
    await click(req(pane, '[data-member-group="retired"] button[aria-expanded]'))
    const implBtn = req(memberRow(pane, 'impl-1'), '[data-member-control="transcript"]')
    await act(async () => {
      implBtn.focus()
    })
    env.backend.setMembers('sw1', [
      initialMembers[0],
      member('impl-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_080, subagent_id: 'sa-1' }),
      member('impl-2', { run_state: 'stopped', status: 'idle', subagent_id: 'sa-2' }),
      member('old-0', { run_state: 'killed', status: 'done', killed_at: 1_800_000_040 }),
    ])
    await env.tick()
    assert.deepEqual(
      { ...focusInfo(), group: groupOfRow(pane, 'impl-1') },
      {
        tag: 'BUTTON',
        member: 'impl-1',
        control: 'transcript',
        label: 'Transcript for @impl-1',
        connected: true,
        group: 'retired',
      },
      'live ACTIVE -> expanded RETIRED move keeps focus on @impl-1 Transcript button',
    )

    // Collapse Retired, open @impl-2 transcript, retire @impl-2 while transcript is open -> closes cleanly without error.
    await click(req(pane, '[data-member-group="retired"] button[aria-expanded]'))
    await openTranscript(pane, 'impl-2')
    env.backend.setMembers('sw1', [
      initialMembers[0],
      member('impl-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_080, subagent_id: 'sa-1' }),
      member('impl-2', { run_state: 'killed', status: 'done', killed_at: 1_800_000_090, subagent_id: 'sa-2' }),
      member('old-0', { run_state: 'killed', status: 'done', killed_at: 1_800_000_040 }),
    ])
    await env.tick()
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      { transcriptAbsent: absent(pane, '[data-transcript]'), impl2Hidden: absent(pane, '[data-member-row="impl-2"]') },
      { transcriptAbsent: true, impl2Hidden: true },
      'retiring member while transcript open and Retired collapsed closes cleanly',
    )
  })

  await t.test('after focusMember from Graph (active and retired), transcript close returns focus to Transcript without focusMember re-stealing focus', async () => {
    const gateway = fakeGateway()
      .child('sa-1', { rows: [msgRow('active row')], running: false })
      .child('sa-old', { rows: [msgRow('retired row')], running: false })
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
      member('old-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_050, subagent_id: 'sa-old' }),
    ]
    const runs = [
      run('impl-1', { subagent_id: 'sa-1' }),
      run('old-1', { subagent_id: 'sa-old', ended_at: 1_800_000_050, end_status: 'killed' }),
    ]
    const posts = [
      { author: 'coordinator', text: '@impl-1 start' },
      { author: 'old-1', text: '@coordinator wrapped' },
    ]
    const env = await setup({ gateway, swarms: [{ id: 'sw1', title: 'Ship', members, runs, posts }] })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await showRetired(pane)

    // Jump to retired @old-1 from the Colony -> Members auto-expands Retired and focuses @old-1 control.
    await click(req(pane, '[data-colony-ant="old-1"]'))
    assert.deepEqual(
      {
        member: focusInfo().member,
        control: focusInfo().control,
        connected: focusInfo().connected,
        retiredExpanded: req(pane, '[data-member-group="retired"] button[aria-expanded]').getAttribute('aria-expanded'),
      },
      { member: 'old-1', control: 'status', connected: true, retiredExpanded: 'true' },
      'focusMember reveals Retired and focuses @old-1 first control',
    )

    // Opening and closing @old-1 transcript returns focus to @old-1 Transcript button (not @old-1 status).
    await openTranscript(pane, 'old-1')
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      focusInfo(),
      { tag: 'BUTTON', member: 'old-1', control: 'transcript', label: 'Transcript for @old-1', connected: true },
      'closing @old-1 transcript after focusMember returns focus to @old-1 Transcript button',
    )

    // Opening and closing @impl-1 transcript returns focus to @impl-1 Transcript button.
    await openTranscript(pane, 'impl-1')
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      focusInfo(),
      { tag: 'BUTTON', member: 'impl-1', control: 'transcript', label: 'Transcript for @impl-1', connected: true },
      'closing @impl-1 transcript returns focus to @impl-1 Transcript button',
    )

    // Leaving Members for Overview and returning must not re-run a stale focusMember.
    await click(button(pane, 'Overview'))
    const membersTabBtn = req(pane, '[data-tab="members"]')
    await act(async () => {
      membersTabBtn.focus()
    })
    await click(membersTabBtn)
    assert.equal(focusInfo().member, null, 'returning to Members does not re-steal focus to @old-1')
  })

  await t.test('after a Swarm switch (both after close and while a transcript is open), closing a transcript focuses the current Swarm Transcript button', async () => {
    const gateway = fakeGateway()
      .child('sa-1', { rows: [msgRow('shared subagent row')], running: false })
      .child('sa-2', { rows: [msgRow('second worker row')], running: false })
    const roster = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
      member('impl-2', { run_state: 'stopped', status: 'idle', subagent_id: 'sa-2' }),
    ]
    const runs = [run('impl-1', { subagent_id: 'sa-1' }), run('impl-2', { subagent_id: 'sa-2' })]
    const env = await setup({
      gateway,
      swarms: [
        { id: 'sw1', title: 'Alpha', members: roster, runs },
        { id: 'sw2', title: 'Beta', members: roster, runs },
      ],
    })
    const pane = await openPane(env)

    const enterMembers = async (swarmId) => {
      await click(req(pane, `[data-swarm-row="${swarmId}"]`))
      await env.tick()
      await click(req(pane, '[data-tab="members"]'))
    }

    // Alpha: open and close @impl-1, then reopen @impl-1 and switch Swarms while it is still open.
    await enterMembers('sw1')
    await openTranscript(pane, 'impl-1')
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      focusInfo(),
      { tag: 'BUTTON', member: 'impl-1', control: 'transcript', label: 'Transcript for @impl-1', connected: true },
      'Alpha: closing @impl-1 returns focus to Alpha Transcript button',
    )

    await openTranscript(pane, 'impl-1')
    await click(button(pane, 'Swarms'))
    await enterMembers('sw2')
    assert.deepEqual(
      {
        title: textOf(pane.querySelector('[data-swarm-title]')),
        transcriptAbsent: absent(pane, '[data-transcript]'),
        focusedMember: focusInfo().member,
      },
      { title: 'Beta', transcriptAbsent: true, focusedMember: null },
      'Beta opens cleanly on its roster with no leaked transcript or focus from Alpha',
    )

    // Beta: open and close @impl-1 -> focus lands on Beta's connected Transcript button.
    await openTranscript(pane, 'impl-1')
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      { ...focusInfo(), inPane: pane.contains(document.activeElement), title: textOf(pane.querySelector('[data-swarm-title]')) },
      {
        tag: 'BUTTON',
        member: 'impl-1',
        control: 'transcript',
        label: 'Transcript for @impl-1',
        connected: true,
        inPane: true,
        title: 'Beta',
      },
      'Beta: closing @impl-1 returns focus to Beta connected Transcript button',
    )

    // Return to Alpha: open and close @impl-2 -> focus lands on Alpha's connected Transcript button.
    await click(button(pane, 'Swarms'))
    await enterMembers('sw1')
    await openTranscript(pane, 'impl-2')
    await click(button(pane, 'All Members'))
    assert.deepEqual(
      { ...focusInfo(), inPane: pane.contains(document.activeElement), title: textOf(pane.querySelector('[data-swarm-title]')) },
      {
        tag: 'BUTTON',
        member: 'impl-2',
        control: 'transcript',
        label: 'Transcript for @impl-2',
        connected: true,
        inPane: true,
        title: 'Alpha',
      },
      'Alpha return: closing @impl-2 returns focus to Alpha connected Transcript button',
    )
  })
})

// -- 2. TeamSection ResizeObserver without churn --------------------------------------------------

test('2. TeamSection keeps one ResizeObserver across re-renders and worker-count changes', async (t) => {
  await t.test('keeps one ResizeObserver across polls, tile filters, disclosures, and worker count changes (2 -> 3 -> 5 -> 3) while resize updates +N', async () => {
    const ro = installTrackingResizeObserver()
    const lead = member('coordinator', { role: 'coordinator', status: 'working' })
    const makeWorkers = (n) =>
      Array.from({ length: n }, (_, i) =>
        member(`w-${i + 1}`, {
          status: i === 0 ? 'working' : 'done',
          run_state: i === 0 ? 'running' : 'stopped',
          ...(i === 1 ? { last_post_seq: 1, last_post_preview: '[done] Task 2' } : {}),
        }),
      )
    const plan = {
      goal: 'Resize stability',
      threads: [{ title: 'Core', tasks: [{ title: 'Task 1', owner: 'w-1' }, { title: 'Task 2', owner: 'w-2' }] }],
    }
    const { env, pane } = await openOverview({ plan, members: [lead, ...makeWorkers(2)], posts: [{ author: 'w-2', text: '[done] Task 2' }] })

    assert.deepEqual(ro.counts(), { created: 1, disconnected: 0, live: 1 }, 'initial mount creates 1 ResizeObserver')

    // Re-renders with constant worker count: unchanged poll, post arrival, tile filter, Progress/Thread disclosures.
    await env.tick()
    env.backend.addPost('sw1', { author: 'w-1', text: 'Progress update' })
    await env.tick()
    await click(req(pane, '[data-team-tile="w-1"]'))
    await click(req(pane, '[data-team-tile="all"]'))
    await click(req(pane, '[data-overview-section="progress"] button[aria-expanded]'))
    await click(req(pane, '[data-thread-card="thread-0"] button[aria-expanded]'))
    assert.deepEqual(
      ro.counts(),
      { created: 1, disconnected: 0, live: 1 },
      'polls, filters, and disclosures keep the same single observer',
    )

    // Worker count changes while workers.length > 0 (2 -> 3 -> 5 -> 3) must NOT tear down and recreate the observer.
    for (const count of [3, 5, 3]) {
      env.backend.setMembers('sw1', [lead, ...makeWorkers(count)])
      await env.tick()
    }
    assert.deepEqual(
      ro.counts(),
      { created: 1, disconnected: 0, live: 1 },
      'worker count changes (2 -> 3 -> 5 -> 3) keep the exact same ResizeObserver without churn',
    )

    // The single observer still responds to container resizes and toggles +N cleanly.
    env.backend.setMembers('sw1', [lead, ...makeWorkers(4)])
    await env.tick()
    await ro.fireWidth(120)
    assert.deepEqual(
      {
        moreText: textOf(pane.querySelector('[data-team-more]')),
        ...ro.counts(),
      },
      { moreText: '+2 Members', created: 1, disconnected: 0, live: 1 },
      'narrow resize collapses excess into +2 via the same observer',
    )

    await ro.fireWidth(400)
    assert.deepEqual(
      {
        moreAbsent: absent(pane, '[data-team-more]'),
        workerTiles: pane.querySelectorAll('[data-team-tile]').length - 1,
        ...ro.counts(),
      },
      { moreAbsent: true, workerTiles: 4, created: 1, disconnected: 0, live: 1 },
      'wide resize restores all 4 worker tiles via the same observer',
    )
  })

  await t.test('transitions 0 -> 1 -> 2 -> 3 workers with one observer attachment and disconnects cleanly at 0 workers and tab unmount', async () => {
    const ro = installTrackingResizeObserver()
    const lead = member('coordinator', { role: 'coordinator', status: 'working' })
    const w = (i) => member(`w-${i}`, { status: 'working' })
    const { env, pane } = await openOverview({
      members: [lead],
      stall: { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600 },
    })

    assert.deepEqual(
      { rowAbsent: absent(pane, '[data-team-row]'), ...ro.counts() },
      { rowAbsent: true, created: 0, disconnected: 0, live: 0 },
      '0 workers renders no team row and creates 0 observers',
    )

    env.backend.setMembers('sw1', [lead, w(1)])
    await env.tick()
    assert.deepEqual(ro.counts(), { created: 1, disconnected: 0, live: 1 }, '0 -> 1 worker attaches 1 observer')

    env.backend.setMembers('sw1', [lead, w(1), w(2)])
    await env.tick()
    env.backend.setMembers('sw1', [lead, w(1), w(2), w(3)])
    await env.tick()
    assert.deepEqual(
      ro.counts(),
      { created: 1, disconnected: 0, live: 1 },
      '1 -> 2 -> 3 workers keeps the exact same observer',
    )

    env.backend.setMembers('sw1', [lead])
    await env.tick()
    assert.deepEqual(
      { rowAbsent: absent(pane, '[data-team-row]'), ...ro.counts() },
      { rowAbsent: true, created: 1, disconnected: 1, live: 0 },
      '3 -> 0 workers disconnects the observer cleanly',
    )

    env.backend.setMembers('sw1', [lead, w(1)])
    await env.tick()
    assert.deepEqual(ro.counts(), { created: 2, disconnected: 1, live: 1 }, '0 -> 1 re-attaches cleanly')

    await click(button(pane, 'Members'))
    assert.deepEqual(ro.counts(), { created: 2, disconnected: 2, live: 0 }, 'unmounting Overview disconnects the observer')
  })
})

// -- 3. focusMember store updates and batched reveal ----------------------------------------------

test('3. focusMember store updates and batched reveal in MembersTab', async (t) => {
  await t.test('Colony clicks batch tab+focusMember into one trigger store update and MembersTab emits one clear store update across active, retired, and unknown targets; Mentions clicks set no focusMember', async () => {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { run_state: 'running', status: 'working' }),
      member('old-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_050 }),
    ]
    const plan = {
      goal: 'Focus member updates',
      threads: [{ title: 'Core', tasks: [{ title: 'Build core', owner: 'impl-1' }] }],
    }
    const posts = [
      { author: 'coordinator', text: '@impl-1 start' },
      { author: 'old-1', text: '@coordinator wrapped' },
    ]
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, plan, posts }] })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()

    const store = controllerOf(env).store
    const updates = []
    const unsub = store.subscribe(() => {
      const s = store.get()
      updates.push({ tab: s.tab, focusMember: s.focusMember })
    })
    cleanups.push(unsub)

    // Mentions -> active worker @impl-1.
    await click(button(pane, 'Graph'))
    await showRetired(pane)
    await click(req(pane, '[data-graph-view="mentions"]'))
    updates.length = 0
    await click(req(pane, '[data-mentions-node="impl-1"]'))
    assert.deepEqual(
      { updates: [...updates], transcript: !absent(pane, '[data-transcript="impl-1"]') },
      {
        updates: [
          { tab: 'members', focusMember: null },
          { tab: 'members', focusMember: null },
        ],
        transcript: true,
      },
      'Mentions click on active worker produces 1 update for the tab and 1 for the transcript',
    )

    // Colony ant -> collapsed retired worker @old-1.
    await click(button(pane, 'Graph'))
    updates.length = 0
    await click(req(pane, '[data-colony-ant="old-1"]'))
    assert.deepEqual(
      { updates: [...updates], focused: focusInfo().member, control: focusInfo().control },
      {
        updates: [
          { tab: 'members', focusMember: 'old-1' },
          { tab: 'members', focusMember: null },
        ],
        focused: 'old-1',
        control: 'status',
      },
      'Colony click on a collapsed retired worker produces 1 trigger update and 1 clear update',
    )

    // Colony card -> @impl-1.
    await click(button(pane, 'Graph'))
    await click(req(pane, '[data-colony-cell-btn="job:Worker"]'))
    const card = req(pane, '[data-colony-card="job:Worker"]')
    const cardMemberBtn = [...card.querySelectorAll('button')].find((b) => textOf(b).includes('@impl-1'))
    assert.equal(cardMemberBtn !== undefined, true, 'Colony card renders @impl-1 button')
    updates.length = 0
    await click(cardMemberBtn)
    assert.deepEqual(
      { updates: [...updates], focused: focusInfo().member, control: focusInfo().control },
      {
        updates: [
          { tab: 'members', focusMember: 'impl-1' },
          { tab: 'members', focusMember: null },
        ],
        focused: 'impl-1',
        control: 'status',
      },
      'Colony card click on @impl-1 produces 1 trigger update and 1 clear update',
    )

    // Unknown member on Members tab -> 1 clear update from MembersTab.
    updates.length = 0
    await act(async () => {
      store.set({ focusMember: 'ghost-member' })
    })
    await settle()
    assert.deepEqual(
      updates,
      [
        { tab: 'members', focusMember: 'ghost-member' },
        { tab: 'members', focusMember: null },
      ],
      'unknown focusMember clears in 1 store update',
    )
  })

  await t.test('focusMember targeting a collapsed retired member while a non-matching search query is active batches reveal into one render commit and one clear store update', async () => {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { run_state: 'running', status: 'working' }),
      member('old-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_050 }),
    ]
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members }] })
    const store = controllerOf(env).store
    let pane = null
    let tracking = false
    const commits = []
    pane = await openProfiledPane(env, () => {
      if (!tracking || !pane) return
      const input = pane.querySelector('[data-members-search] input')
      commits.push({
        focusMember: store.get().focusMember,
        queryValue: input ? input.value : null,
        hasOldRow: pane.querySelector('[data-member-row="old-1"]') !== null,
      })
    })
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, 'Members'))

    // Retired starts collapsed; enter a non-matching search query so BOTH !retiredOpen and query hide @old-1.
    assert.equal(req(pane, '[data-member-group="retired"] button[aria-expanded]').getAttribute('aria-expanded'), 'false')
    await type(searchInput(pane), 'impl-1')
    assert.equal(absent(pane, '[data-member-row="old-1"]'), true)

    const storeUpdates = []
    const unsub = store.subscribe(() => {
      storeUpdates.push(store.get().focusMember)
    })
    cleanups.push(unsub)

    commits.length = 0
    tracking = true
    await act(async () => {
      store.set({ focusMember: 'old-1' })
    })
    await settle()
    tracking = false

    const hiddenCommits = commits.filter((c) => c.focusMember === 'old-1' && !c.hasOldRow)
    assert.deepEqual(
      {
        storeUpdates,
        hiddenCommitCount: hiddenCommits.length,
        queryAfter: searchInput(pane).value,
        retiredExpanded: req(pane, '[data-member-group="retired"] button[aria-expanded]').getAttribute('aria-expanded'),
        focusedMember: focusInfo().member,
        focusedControl: focusInfo().control,
        focusedConnected: focusInfo().connected,
      },
      {
        storeUpdates: ['old-1', null],
        hiddenCommitCount: 1,
        queryAfter: '',
        retiredExpanded: 'true',
        focusedMember: 'old-1',
        focusedControl: 'status',
        focusedConnected: true,
      },
      'setRetiredOpen(true) and setQuery("") batch in one reveal commit (only the initial store commit sees @old-1 hidden) and emit one clear store update',
    )
  })
})

// -- 4. Step 8 behavioral parity & openMemberPost deletion ----------------------------------------

test('4. Step 8 parity: openMemberPost removed while SeqLink, ProgressRing, TaskGlyph, MemberBadge, and memberPlanTask preserve behavior', async (t) => {
  await t.test('openMemberPost is deleted from the controller while Overview Attention, Overview previews, and Members #seq links jump via showPost and hold the read mark', async () => {
    fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
    const posts = Array.from({ length: 6 }, (_, i) => ({ author: 'coordinator', text: `Board post ${i + 1}` }))
    const members = [
      member('coordinator', {
        role: 'coordinator',
        status: 'working',
        last_post_seq: 1,
        last_post_preview: 'Lead kickoff',
      }),
      member('impl-1', {
        run_state: 'running',
        status: 'working',
        last_post_seq: 2,
        last_post_preview: 'Working note',
      }),
      member('m-attn', {
        run_state: 'stopped',
        status: 'needs_attention',
        reason: 'stopped_with_handoff',
        next_actor: 'coordinator',
        evidence_seq: 3,
      }),
      member('m-zero', {
        run_state: 'running',
        status: 'working',
        last_post_seq: 0,
        last_post_preview: 'Zero seq preview',
      }),
    ]
    const plan = {
      goal: 'Jump parity',
      threads: [
        {
          title: 'Core',
          tasks: [
            { title: 'Implement jump', owner: 'impl-1' },
            { title: 'Check zero seq', owner: 'm-zero' },
          ],
        },
      ],
    }
    const { env, pane } = await openOverview({ members, plan, posts })
    env.ctx.storage.set(readMarkKey(), 1)

    // Non-positive seq on preview omits the #seq button while keeping the preview text.
    const runningRows = [...pane.querySelectorAll('[data-running-row]')]
    const zeroRow = runningRows.find((r) => textOf(r).includes('Zero seq preview'))
    assert.equal(zeroRow !== undefined, true, 'zero-seq task preview renders')
    assert.equal(absent(zeroRow, '[data-preview-seq]'), true, 'non-positive seq omits preview #seq button')

    const verifyJump = async (fromTab, selector, seq, expectFocus) => {
      await click(req(pane, selector, `${fromTab} #${seq}`))
      await env.advance(READ_MARK_DELAY_MS + 200)
      assert.deepEqual(
        {
          tab: pane.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab') ?? null,
          focusedAttr: pane.querySelector(`[data-seq="${seq}"]`)?.getAttribute('data-focused') ?? null,
          activeSeq: expectFocus ? (document.activeElement?.getAttribute('data-seq') ?? null) : String(seq),
          mark: env.ctx.storage.get(readMarkKey(), null),
        },
        { tab: 'board', focusedAttr: 'true', activeSeq: String(seq), mark: 1 },
        `${fromTab} #${seq}: opens Board focused on #${seq} and holds readMark at 1`,
      )
      await click(req(pane, `[data-tab="${fromTab}"]`))
    }

    await verifyJump('overview', '[data-attention-line="lead"][data-member="m-attn"] [data-attention-seq="3"]', 3, false)
    await verifyJump('overview', '[data-running-row] [data-preview-seq="2"]', 2, false)
    await verifyJump('overview', '[data-team-lead] [data-preview-seq="1"]', 1, false)

    await click(req(pane, '[data-tab="members"]'))
    await verifyJump('members', '[data-member-row="impl-1"] [data-member-control="last-post"]', 2, true)

    const controller = controllerOf(env)
    assert.equal(
      Object.hasOwn(controller, 'openMemberPost'),
      false,
      'openMemberPost is deleted from the controller once Overview and Members call app.showPost directly',
    )
  })

  await t.test('ProgressRing arcs and TaskGlyph shapes across all six statuses plus working-only WAAPI spin stay exact', async () => {
    const anim = installSvgAnimateSpy()
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('m-work', { status: 'working', run_state: 'running' }),
      member('m-rev', { status: 'review', run_state: 'stopped' }),
      member('m-done', { status: 'done', run_state: 'stopped', last_post_seq: 1, last_post_preview: '[done] Task done' }),
      member('m-attn', { status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
      member('m-idle', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
      member('m-wait', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    ]
    const posts = [{ author: 'm-done', text: '[done] Task done' }]
    const plan = {
      goal: 'All statuses',
      threads: [
        {
          title: 'All',
          tasks: [
            { title: 'Task working', owner: 'm-work' },
            { title: 'Task review', owner: 'm-rev' },
            { title: 'Task done', owner: 'm-done' },
            { title: 'Task attn', owner: 'm-attn' },
            { title: 'Task idle', owner: 'm-idle' },
            { title: 'Task queued', owner: 'm-wait' },
          ],
        },
      ],
    }
    const { env, pane } = await openOverview({ members, plan, posts })

    // ProgressRing: 1 track circle + 3 status arcs (done=1/6, review=1/6, working=1/6).
    const ring = req(pane, '[data-progress-ring]')
    const circles = [...ring.querySelectorAll('circle')]
    const pct = (1 / 6) * 100
    assert.deepEqual(
      {
        attrs: [
          ring.getAttribute('data-ring-done'),
          ring.getAttribute('data-ring-review'),
          ring.getAttribute('data-ring-working'),
          ring.getAttribute('data-ring-total'),
        ],
        arcCount: circles.length,
        arcStrokes: circles.slice(1).map((c) => c.getAttribute('stroke')),
        arcLens: circles.slice(1).map((c) => Number(String(c.getAttribute('stroke-dasharray')).split(' ')[0]).toFixed(3)),
        arcOffsets: circles.slice(1).map((c) => Number(c.getAttribute('stroke-dashoffset') || 0).toFixed(3)),
      },
      {
        attrs: ['1', '1', '1', '6'],
        arcCount: 4,
        arcStrokes: ['var(--ui-success)', ATTENTION, 'var(--ui-accent)'],
        arcLens: [pct.toFixed(3), pct.toFixed(3), pct.toFixed(3)],
        arcOffsets: [(0).toFixed(3), (-pct).toFixed(3), (-(2 * pct)).toFixed(3)],
      },
      'ProgressRing renders track plus done/review/working arcs with exact cumulative offsets',
    )

    // Expand Progress so all 6 TaskGlyph statuses render on screen.
    await click(req(pane, '[data-overview-section="progress"] button[aria-expanded]'))
    const glyphOf = (title) => {
      const titleEl = [...pane.querySelectorAll('span')].find((el) => textOf(el) === title)
      const row = titleEl?.parentElement?.parentElement
      const svg = req(row, 'svg[viewBox="0 0 14 14"]', `TaskGlyph for ${title}`)
      const circle = svg.querySelector('circle')
      const path = svg.querySelector('path')
      return {
        ariaHidden: svg.getAttribute('aria-hidden'),
        circleStroke: circle?.getAttribute('stroke') ?? null,
        circleDash: circle?.getAttribute('stroke-dasharray') ?? null,
        hasPath: path !== null,
        pathStroke: path?.getAttribute('stroke') ?? null,
      }
    }
    assert.deepEqual(
      {
        working: glyphOf('Task working'),
        review: glyphOf('Task review'),
        done: glyphOf('Task done'),
        needs_attention: glyphOf('Task attn'),
        idle: glyphOf('Task idle'),
        queued: glyphOf('Task queued'),
      },
      {
        working: { ariaHidden: 'true', circleStroke: 'var(--ui-accent)', circleDash: '24 9', hasPath: false, pathStroke: null },
        review: { ariaHidden: 'true', circleStroke: ATTENTION, circleDash: null, hasPath: false, pathStroke: null },
        done: { ariaHidden: 'true', circleStroke: 'var(--ui-success)', circleDash: null, hasPath: true, pathStroke: 'var(--ui-success)' },
        needs_attention: { ariaHidden: 'true', circleStroke: ATTENTION, circleDash: null, hasPath: true, pathStroke: ATTENTION },
        idle: { ariaHidden: 'true', circleStroke: 'var(--ui-text-secondary)', circleDash: null, hasPath: true, pathStroke: 'var(--ui-text-secondary)' },
        queued: { ariaHidden: 'true', circleStroke: 'var(--ui-text-secondary)', circleDash: '2 2', hasPath: false, pathStroke: null },
      },
      'TaskGlyph renders exact SVG primitives for all 6 statuses',
    )

    // WAAPI spin started only for the two working TaskGlyphs (Running card + default-open needs_attention thread), and cancels when m-work finishes.
    assert.deepEqual(anim.counts(), { started: 2, cancelled: 0, active: 2 }, 'WAAPI spin runs only on working TaskGlyph')
    env.backend.setMembers('sw1', [
      members[0],
      member('m-work', { status: 'done', run_state: 'stopped' }),
      ...members.slice(2),
    ])
    await env.tick()
    assert.deepEqual(anim.counts(), { started: 2, cancelled: 2, active: 0 }, 'WAAPI spin cancels when working task finishes')

    // All-queued Swarm renders only the 1 track circle in ProgressRing.
    await cleanup()
    const { pane: queuedPane } = await openOverview({
      members: [member('coordinator', { role: 'coordinator' }), member('q-1', { status: 'queued', run_state: 'planned' })],
      plan: { threads: [{ title: 'Queued', tasks: [{ title: 'Later', owner: 'q-1' }] }] },
      stall: { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600 },
    })
    assert.equal(req(queuedPane, '[data-progress-ring]').querySelectorAll('circle').length, 1, 'all-queued ring draws track only')
  })

  await t.test('MemberRow and TranscriptPanel share identical MemberBadge/meta headers and memberPlanTask display vs search parity', async () => {
    const gateway = fakeGateway()
      .child('sa-1', { rows: [msgRow('work row')], running: true })
      .child('sa-2', { rows: [msgRow('attn row')], running: false })
      .child('sa-old', { rows: [msgRow('old row')], running: false })
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { run_state: 'running', status: 'working', rule: 'run_state == running', subagent_id: 'sa-1' }),
      member('impl-2', {
        run_state: 'stopped',
        status: 'needs_attention',
        rule: 'ended_with_unread',
        waiting_on: ['verifier'],
        subagent_id: 'sa-2',
      }),
      member('old-1', {
        run_state: 'killed',
        status: 'done',
        rule: 'killed_member',
        killed_at: 1_800_000_050,
        subagent_id: 'sa-old',
      }),
    ]
    const runs = [
      run('impl-1', { subagent_id: 'sa-1' }),
      run('impl-2', { subagent_id: 'sa-2', ended_at: 1_800_000_100, end_status: 'completed', ended_with_unread: true }),
      run('old-1', { subagent_id: 'sa-old', ended_at: 1_800_000_050, end_status: 'killed' }),
    ]
    const plan = {
      tasks: { 'impl-1': ['Alpha', 'Beta'] },
      threads: [
        {
          title: 'Work',
          tasks: [
            { owner: 'impl-2', title: 'Thread task' },
            { owner: 'old-1', title: 'Retired task' },
          ],
        },
      ],
    }
    const { pane } = await openMembers({ gateway, swarm: { members, runs, plan } })
    await click(req(pane, '[data-member-group="retired"] button[aria-expanded]'))

    for (const [name, expectedTask, expectedDot] of [
      ['impl-1', '["Alpha","Beta"]', 'var(--ui-accent)'],
      ['impl-2', 'Thread task', ATTENTION],
      ['old-1', 'Retired task', null],
    ]) {
      const row = memberRow(pane, name)
      const rowFacts = badgeHeaderFacts(row)
      const rowTask = textOf(row.querySelector('[data-member-task]'))
      assert.equal(rowTask, expectedTask, `${name}: MemberRow task display`)
      assert.equal(rowFacts.dotBg, expectedDot, `${name}: MemberRow tile dot tone`)

      await openTranscript(pane, name)
      const panel = req(pane, `[data-transcript="${name}"]`)
      const panelFacts = badgeHeaderFacts(panel)
      assert.deepEqual(panelFacts, rowFacts, `${name}: TranscriptPanel badge matches MemberRow exactly`)
      assert.equal(textOf(panel).includes(expectedTask), true, `${name}: TranscriptPanel header meta includes task`)
      await click(button(pane, 'All Members'))
    }

    // Search Members still matches individual array-map tasks while displaying the stringified task.
    await type(searchInput(pane), 'Beta')
    assert.deepEqual(
      {
        rows: [...pane.querySelectorAll('[data-member-row]')].map((el) => el.getAttribute('data-member-row')),
        task: textOf(memberRow(pane, 'impl-1')?.querySelector('[data-member-task]')),
      },
      { rows: ['impl-1'], task: '["Alpha","Beta"]' },
      'array-map tasks match search individually while preserving MemberRow task display',
    )
  })
})
