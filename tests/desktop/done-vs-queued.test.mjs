// Done, not started and resting Members look different in every tab.
// Covers direct antPose/antDoneMark, rendered completion tick geometry & contrast tokens,
// Team / Members / TranscriptPanel / Colony tiles & card / Replay frames, running [done],
// stale/quoted/superseded markers, en & pt-BR copy paths, off-window previews vs no-update
// vs load error, live repaint when tick toggles on still, and Board/Mentions identity controls.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  React,
  absent,
  act,
  button,
  cleanup,
  click,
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
  type, showRetired,
} from './harness.mjs'
import { byThread } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { Ant, antPose } = plugin

const T = 1_800_000_000
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

function req(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

const poll = async (env) => {
  await act(async () => {
    const timer = env.liveIntervals().find((t) => t.ms !== 250)
    if (timer) await timer.fn()
  })
  await settle()
}

const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const replayPos = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')

function setMemberCreatedAt(env, map) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.members) res.members = res.members.map((m) => (m.name in map ? { ...m, created_at: map[m.name] } : m))
    return res
  }
}

/** Independently inspect the rendered completion mark inside `[data-ant]` (geometry, tokens, a11y, no z). */
function inspectDoneMark(antEl) {
  if (!antEl) return { present: false, svgCount: 0, hasZ: false }
  const svgs = [...antEl.querySelectorAll('svg')]
  const mark = antEl.querySelector('svg[data-ant-done-mark]')
  const hasZ = antEl.querySelector('[data-cells="z"]') !== null
  if (!mark) {
    return {
      present: false,
      svgCount: svgs.length,
      firstViewBox: svgs[0]?.getAttribute('viewBox') ?? null,
      hasZ,
    }
  }
  const circles = [...mark.querySelectorAll('circle')]
  const paths = [...mark.querySelectorAll('path, polyline')]
  const hasSuccessFill = circles.some((c) => (c.getAttribute('fill') ?? '').trim() === 'var(--ui-green)')
  const hasThemeHalo = circles.some((c) => {
    const fill = (c.getAttribute('fill') ?? '').trim()
    return /^var\(--[\w-]+/.test(fill) && fill !== 'var(--ui-green)'
  })
  const tickPath = paths.find((p) => {
    const raw = p.getAttribute('d') ?? p.getAttribute('points') ?? ''
    const nums = raw.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
    if (nums.length < 6) return false
    const [x0, y0, x1, y1, x2, y2] = nums
    // Non-degenerate angled checkmark: down-right then up-right.
    return x1 > x0 && y1 > y0 && x2 > x1 && y2 < y1
  })
  const tickStroke = (tickPath?.getAttribute('stroke') ?? '').trim()
  return {
    present: true,
    svgCount: svgs.length,
    firstViewBox: svgs[0]?.getAttribute('viewBox') ?? null,
    tag: mark.tagName.toLowerCase(),
    ariaHidden: mark.getAttribute('aria-hidden'),
    pointerEvents: mark.style.pointerEvents,
    width: mark.style.width || mark.getAttribute('width') || '',
    height: mark.style.height || mark.getAttribute('height') || '',
    circleCount: circles.length,
    hasSuccessFill,
    hasThemeHalo,
    hasTickShape: Boolean(tickPath),
    tickStrokeIsThemeVar: /^var\(--[\w-]+/.test(tickStroke),
    hasZ,
  }
}

function assertDoneMarkPresent(antEl, label) {
  const info = inspectDoneMark(antEl)
  const expectedSpriteViewBox = antEl?.style?.width === '22px' ? '0 0 22 18' : '0 0 44 36'
  assert.equal(info.present, true, `${label}: completion mark svg is rendered`)
  assert.equal(info.firstViewBox, expectedSpriteViewBox, `${label}: sprite svg remains first`)
  assert.equal(info.ariaHidden, 'true', `${label}: decorative mark is aria-hidden`)
  assert.equal(info.pointerEvents, 'none', `${label}: mark does not steal pointer events`)
  assert.equal(info.hasSuccessFill, true, `${label}: mark disc uses var(--ui-green)`)
  assert.equal(info.hasThemeHalo, true, `${label}: mark uses contrasting host theme halo`)
  assert.equal(info.hasTickShape, true, `${label}: mark draws an angled checkmark path (not colour/dot only)`)
  assert.equal(info.tickStrokeIsThemeVar, true, `${label}: tick stroke uses host theme variable`)
  assert.equal(info.hasZ, false, `${label}: done ant draws no sleep marks`)
  return info
}

function assertNoDoneMark(antEl, label) {
  const info = inspectDoneMark(antEl)
  assert.equal(info.present, false, `${label}: must not render completion mark`)
  assert.equal(info.svgCount, 1, `${label}: only the sprite svg is rendered`)
  return info
}

async function openSwarmTab(spec, tabLabel, { language = 'en', gateway = null } = {}) {
  const env = await setup({ language, gateway, swarms: [{ id: 'sw1', title: 'Ship', ...spec }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  if (tabLabel) await click(button(pane, tabLabel))
  await showRetired(pane)
  return { env, pane }
}

// -- 1. Direct antPose & antDoneMark contract -------------------------------------------------

test('antPose returns a string with done/working/waiting/parked/retired precedence, closed vs abandoned, and antDoneMark separate', () => {
  assert.equal(typeof plugin.antDoneMark, 'function', 'antDoneMark helper is exported')
  const { antDoneMark } = plugin

  const leadActive = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' })
  const leadClosed = member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' })
  const working = member('w-work', { status: 'working', run_state: 'running', rule: 'run_active' })
  const waiting = member('w-wait', { status: 'needs_attention', run_state: 'stopped', waiting_on: ['coordinator'] })
  const review = member('w-rev', { status: 'review', run_state: 'stopped', rule: 'checkpoint_awaiting_review' })
  const parked = member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended' })
  const planned = member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' })
  const doneStopped = member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' })
  const doneOpen = member('w-open', { status: 'done', run_state: 'running', rule: 'latest_post_done' })
  const retiredDone = member('w-ret-done', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 10 })
  const retiredByRule = member('w-ret-rule', { status: 'done', run_state: 'stopped', rule: 'member_killed' })

  // Active Swarm (2-arg backward-compatible and explicit active)
  const activeExpected = [
    ['leadActive', leadActive, 'working', false],
    ['working', working, 'working', false],
    ['waiting', waiting, 'resting', false],
    ['review', review, 'resting', false],
    ['parked', parked, 'resting', false],
    ['planned', planned, 'resting', false],
    ['doneStopped', doneStopped, 'still', true],
    ['doneOpen', doneOpen, 'still', true],
    ['retiredDone', retiredDone, 'retired', false],
    ['retiredByRule', retiredByRule, 'retired', false],
  ]
  for (const [label, m, wantPose, wantMark] of activeExpected) {
    const pose = antPose(m, m)
    assert.equal(typeof pose, 'string', `${label}: antPose returns string`)
    assert.equal(pose, wantPose, `active ${label}: antPose`)
    assert.equal(antDoneMark(m, m), wantMark, `active ${label}: antDoneMark`)
  }

  // Closed Swarm: every non-retired Member (including Lead and non-done workers) uses still; closed never grants tick.
  for (const closedOpt of [true, { closed: true }, { swarmState: 'closed' }]) {
    for (const [label, m, wantMark] of [
      ['leadClosed', leadClosed, false],
      ['working', working, false],
      ['waiting', waiting, false],
      ['review', review, false],
      ['parked', parked, false],
      ['planned', planned, false],
      ['doneStopped', doneStopped, true],
      ['doneOpen', doneOpen, true],
    ]) {
      assert.equal(antPose(m, m, closedOpt), 'still', `closed ${label}`)
      assert.equal(antDoneMark(m, m), wantMark, `closed ${label}: doneMark unchanged`)
    }
    assert.equal(antPose(retiredDone, retiredDone, closedOpt), 'retired', 'retired wins over done and closed')
    assert.equal(antDoneMark(retiredDone, retiredDone), false, 'retired never gets done mark on closed')
  }

  // Abandoned Swarm: closed rule does NOT extend to abandoned.
  const abandonedOpt = { swarmState: 'abandoned' }
  assert.equal(antPose(leadClosed, leadClosed, abandonedOpt), 'resting', 'abandoned Lead stays resting')
  assert.equal(antPose(parked, parked, abandonedOpt), 'resting', 'abandoned parked stays resting')
  assert.equal(antPose(planned, planned, abandonedOpt), 'resting', 'abandoned planned stays resting')
  assert.equal(antPose(waiting, waiting, abandonedOpt), 'resting', 'abandoned waiting stays resting')
  assert.equal(antPose(working, working, abandonedOpt), 'working', 'abandoned working stays working')
  assert.equal(antPose(doneStopped, doneStopped, abandonedOpt), 'still', 'abandoned done stays still')
  assert.equal(antPose(retiredDone, retiredDone, abandonedOpt), 'retired', 'abandoned retired stays retired')

  // Replay status precedence (`replay_state` overrides raw status when present)
  assert.equal(antPose({ name: 'w' }, { status: 'done', replay_state: 'done' }), 'still')
  assert.equal(antDoneMark({ name: 'w' }, { status: 'done', replay_state: 'done' }), true)
  assert.equal(antPose({ name: 'w' }, { status: 'done', replay_state: 'retired' }), 'retired')
  assert.equal(antDoneMark({ name: 'w' }, { status: 'done', replay_state: 'retired' }), false)
  assert.equal(antPose({ name: 'w' }, { status: 'working', replay_state: 'working' }), 'working')
  assert.equal(antPose({ name: 'w' }, { status: 'idle', replay_state: 'resting' }), 'resting')
  assert.equal(antPose({ name: 'w' }, { status: 'idle', replay_state: 'resting' }, { closed: true }), 'still')
  assert.equal(antDoneMark({ name: 'w' }, { status: 'idle', replay_state: 'resting' }), false)
})

// -- 2. Rendered completion mark across tile sizes, no colour-only cue, Board/Mentions controls

test('completion mark renders angled shape in both standard and compact tiles without clipping, and never appears on Board or Mentions', async () => {
  // Standalone check of both tile sizes (standard 50x44 members vs compact 22x18 colony) and retired override.
  const standardHost = await mount(React.createElement(Ant, { name: 'w-done', pose: 'still', size: 'members', done: true }))
  const compactHost = await mount(React.createElement(Ant, { name: 'w-done', pose: 'still', size: 'colony', done: true }))
  const retiredHost = await mount(React.createElement(Ant, { name: 'w-ret', pose: 'retired', size: 'members', done: true }))
  const stillOnlyHost = await mount(React.createElement(Ant, { name: 'w-still', pose: 'still', size: 'members', done: false }))

  const stdInfo = assertDoneMarkPresent(req(standardHost, '[data-ant]'), 'standard members tile')
  const cmpInfo = assertDoneMarkPresent(req(compactHost, '[data-ant]'), 'compact colony tile')
  assert.equal(stdInfo.width, '16px', 'standard tile mark is 16px wide')
  assert.equal(stdInfo.height, '16px', 'standard tile mark is 16px tall')
  assert.equal(cmpInfo.width, '12px', 'compact colony tile mark is 12px wide')
  assert.equal(cmpInfo.height, '12px', 'compact colony tile mark is 12px tall')
  assertNoDoneMark(req(retiredHost, '[data-ant]'), 'retired Ant ignores done=true')
  assertNoDoneMark(req(stillOnlyHost, '[data-ant]'), 'plain still Ant has no done mark')
  await cleanup()

  // Rendered Colony compact tile (3 job cells at 380 px -> mid band -> size: 'colony' 22x18) + Board + Mentions controls.
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
    member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1, last_post_preview: '@coordinator [done] all set' }),
    member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    member('w-work', { status: 'working', run_state: 'running', rule: 'run_active' }),
  ]
  const plan = {
    goal: 'Ship feature',
    threads: [
      { title: 'Alpha', tasks: [{ title: 'Finish', owner: 'w-done' }] },
      { title: 'Beta', tasks: [{ title: 'Queue', owner: 'w-plan' }] },
      { title: 'Gamma', tasks: [{ title: 'Build', owner: 'w-work' }] },
    ],
  }
  const posts = [{ author: 'w-done', text: '@coordinator [done] all set' }]

  const { pane } = await openSwarmTab(byThread({ members, plan, posts }), 'Graph')
  const colonyAnt = req(pane, '[data-colony-ant="w-done"] [data-ant]')
  assert.equal(colonyAnt.style.width, '22px', 'mid Colony renders compact 22px tile')
  const colonyMark = assertDoneMarkPresent(colonyAnt, 'compact Colony tile for w-done')
  assert.equal(colonyMark.width, '12px', 'compact Colony tile renders 12px tick badge')
  assertNoDoneMark(req(pane, '[data-colony-ant="w-plan"] [data-ant]'), 'planned Colony tile')
  assertNoDoneMark(req(pane, '[data-colony-ant="w-work"] [data-ant]'), 'working Colony tile')

  // Colony card row uses colonyLarge (44x36) bare tile with 16px tick mark and accessible word Done.
  await click(req(pane, '[data-colony-cell-btn="job:Alpha"]'))
  const cardAnt = req(pane, '[data-colony-card-row="w-done"] [data-ant]')
  assert.equal(cardAnt.style.background, '', 'Colony card ant stays bare')
  const cardMark = assertDoneMarkPresent(cardAnt, 'ColonyCard row for w-done')
  assert.equal(cardMark.width, '16px', 'ColonyCard row renders 16px tick badge')

  // Mentions graph control: identity-only still ant, zero completion mark.
  await click(req(pane, '[data-graph-view="mentions"]'))
  const mentionsAnt = req(pane, '[data-mentions-node="w-done"] [data-ant]')
  assert.equal(mentionsAnt.getAttribute('data-ant-pose'), 'still')
  assertNoDoneMark(mentionsAnt, 'Mentions node is identity-only')

  // Board Post control: identity-only author chip, zero completion mark.
  await click(button(pane, 'Board'))
  const boardAnt = req(pane, '[data-seq="1"] [data-ant]')
  assert.equal(boardAnt.getAttribute('data-ant-pose'), 'still')
  assertNoDoneMark(boardAnt, 'Board Post chip is identity-only')
})

// -- 3. Overview Team poses, completion marks, closed vs abandoned ----------------------------

test('Overview Team distinguishes done, planned, parked, waiting, working, retired, closed non-done, and abandoned', async () => {
  // Active batch A (4 workers fit OV_DEFAULT_SLOTS = 5 without overflow)
  const activeA = [
    member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
    member('w-work', { status: 'working', run_state: 'running', rule: 'run_active' }),
    member('w-wait', { status: 'needs_attention', run_state: 'stopped', waiting_on: ['coordinator'] }),
    member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
  ]
  const { pane: paneA } = await openSwarmTab({ members: activeA }, null)
  assert.equal(req(paneA, '[data-team-lead] [data-ant]').getAttribute('data-ant-pose'), 'working')
  assertNoDoneMark(req(paneA, '[data-team-lead] [data-ant]'), 'active Lead')

  assert.equal(req(paneA, '[data-team-tile="w-work"] [data-ant]').getAttribute('data-ant-pose'), 'working')
  assertNoDoneMark(req(paneA, '[data-team-tile="w-work"] [data-ant]'), 'Team w-work')

  assert.equal(req(paneA, '[data-team-tile="w-wait"] [data-ant]').getAttribute('data-ant-pose'), 'resting')
  assert.equal(req(paneA, '[data-team-tile="w-wait"] [data-ant]').querySelector('[data-cells="z"]') !== null, true)
  assertNoDoneMark(req(paneA, '[data-team-tile="w-wait"] [data-ant]'), 'Team w-wait')

  const planTile = req(paneA, '[data-team-tile="w-plan"]')
  assert.equal(req(planTile, '[data-ant]').getAttribute('data-ant-pose'), 'resting')
  assert.equal(req(planTile, '[data-ant]').querySelector('[data-cells="z"]') !== null, true)
  assertNoDoneMark(req(planTile, '[data-ant]'), 'Team w-plan')
  assert.match(planTile.getAttribute('aria-label') ?? '', /Not started/)

  const doneTile = req(paneA, '[data-team-tile="w-done"]')
  assert.equal(req(doneTile, '[data-ant]').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(req(doneTile, '[data-ant]'), 'Team w-done')
  assert.match(doneTile.getAttribute('aria-label') ?? '', /\bDone\b/)
  // Decorative mark does not duplicate "Done" in visible/accessible text.
  assert.equal((doneTile.getAttribute('aria-label') ?? '').match(/\bDone\b/g)?.length ?? 0, 1)
  await cleanup()

  // Active batch B: review, parked after Run, running [done], retired with status done
  const activeB = [
    member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
    member('w-rev', { status: 'review', run_state: 'stopped', rule: 'checkpoint_awaiting_review' }),
    member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
    member('w-open', { status: 'done', run_state: 'running', rule: 'latest_post_done' }),
    member('w-ret', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 10 }),
  ]
  const { pane: paneB } = await openSwarmTab({ members: activeB }, null)
  assert.equal(req(paneB, '[data-team-tile="w-rev"] [data-ant]').getAttribute('data-ant-pose'), 'resting')
  assertNoDoneMark(req(paneB, '[data-team-tile="w-rev"] [data-ant]'), 'Team w-rev')

  const parkTile = req(paneB, '[data-team-tile="w-park"]')
  assert.equal(req(parkTile, '[data-ant]').getAttribute('data-ant-pose'), 'resting')
  assert.equal(req(parkTile, '[data-ant]').querySelector('[data-cells="z"]') !== null, true)
  assertNoDoneMark(req(parkTile, '[data-ant]'), 'Team w-park')
  assert.match(parkTile.getAttribute('aria-label') ?? '', /Standing by after a Run/)

  const openTile = req(paneB, '[data-team-tile="w-open"]')
  assert.equal(req(openTile, '[data-ant]').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(req(openTile, '[data-ant]'), 'Team running [done] w-open')
  assert.match(openTile.getAttribute('aria-label') ?? '', /Reported done · Run still open/)

  assert.equal(absent(paneB, '[data-team-tile="w-ret"]'), true, 'Team retired w-ret has no tile')
  await cleanup()

  // Closed Swarm: every non-retired Member uses still with zero z; only done gets the tick.
  const closedMembers = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
    member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
    member('w-ret', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 10 }),
  ]
  const { pane: paneClosed } = await openSwarmTab({ state: 'closed', members: closedMembers }, null)
  assert.equal(paneClosed.querySelectorAll('[data-overview-section="team"] [data-cells="z"]').length, 0, 'closed Team has zero sleep marks')
  const closedLeadAnt = req(paneClosed, '[data-team-lead] [data-ant]')
  assert.equal(closedLeadAnt.getAttribute('data-ant-pose'), 'still')
  assert.equal(closedLeadAnt.querySelectorAll('svg').length, 2, 'closed Lead renders sprite + neutral closed mark')
  assert.equal(closedLeadAnt.querySelector('svg[data-ant-done-mark]') === null, true, 'closed Lead has no done mark')
  const closedLeadMark = closedLeadAnt.querySelector('svg[data-ant-closed-mark]')
  assert.equal(closedLeadMark !== null, true, 'closed Lead renders neutral closed mark')
  assert.equal(
    [...closedLeadMark.querySelectorAll('circle')].some((c) => (c.getAttribute('fill') ?? '').trim() === 'var(--ui-text-secondary)'),
    true,
    'closed Lead mark uses secondary ink disc',
  )
  assert.equal(
    [...closedLeadMark.querySelectorAll('path, polyline')].some((p) => {
      const nums = (p.getAttribute('d') ?? p.getAttribute('points') ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
      return nums.length >= 6 && nums[2] > nums[0] && nums[3] > nums[1] && nums[4] > nums[2] && nums[5] < nums[3]
    }),
    true,
    'closed Lead mark draws an angled tick path',
  )
  assert.equal(req(paneClosed, '[data-team-tile="w-done"] [data-ant]').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(req(paneClosed, '[data-team-tile="w-done"] [data-ant]'), 'closed w-done')
  for (const nonDone of ['w-plan', 'w-park']) {
    assert.equal(req(paneClosed, `[data-team-tile="${nonDone}"] [data-ant]`).getAttribute('data-ant-pose'), 'still')
    assertNoDoneMark(req(paneClosed, `[data-team-tile="${nonDone}"] [data-ant]`), `closed non-done ${nonDone}`)
  }
  assert.equal(absent(paneClosed, '[data-team-tile="w-ret"]'), true, 'closed retired w-ret has no tile')
  await cleanup()

  // Abandoned Swarm: closed rule does NOT apply — non-done Lead/planned/parked keep resting + z.
  const { pane: paneAb } = await openSwarmTab({ state: 'abandoned', members: closedMembers }, null)
  assert.equal(req(paneAb, '[data-team-lead] [data-ant]').getAttribute('data-ant-pose'), 'resting')
  assert.equal(req(paneAb, '[data-team-lead] [data-ant]').querySelector('[data-cells="z"]') !== null, true)
  assert.equal(req(paneAb, '[data-team-tile="w-plan"] [data-ant]').getAttribute('data-ant-pose'), 'resting')
  assert.equal(req(paneAb, '[data-team-tile="w-plan"] [data-ant]').querySelector('[data-cells="z"]') !== null, true)
  assert.equal(req(paneAb, '[data-team-tile="w-park"] [data-ant]').getAttribute('data-ant-pose'), 'resting')
  assert.equal(req(paneAb, '[data-team-tile="w-park"] [data-ant]').querySelector('[data-cells="z"]') !== null, true)
  assert.equal(req(paneAb, '[data-team-tile="w-done"] [data-ant]').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(req(paneAb, '[data-team-tile="w-done"] [data-ant]'), 'abandoned w-done')
  assert.equal(absent(paneAb, '[data-team-tile="w-ret"]'), true, 'abandoned retired w-ret has no tile')
})

// -- 4. Members & TranscriptPanel: running [done], copy paths (en & pt-BR), Lead/stale/quoted -

for (const [language, words] of [
  [
    'en',
    {
      tab: 'Members',
      reportedDone: 'Reported done · Run still open',
      done: 'Done',
      leadDone: 'Lead · Done',
      working: 'Working',
      notStarted: 'Not started',
      startedNoPosts: 'Run started · no post yet',
      noPosts: 'No posts yet',
      parked: 'Standing by after a Run',
      stopped: 'Stopped',
      retired: 'Retired',
    },
  ],
  [
    'pt-BR',
    {
      tab: 'Membros',
      reportedDone: 'Conclusão informada · Run ainda aberto',
      done: 'Concluído',
      leadDone: 'Lead · Concluído',
      working: 'Trabalhando',
      notStarted: 'Não iniciado',
      startedNoPosts: 'Run iniciado · ainda sem post',
      noPosts: 'Nenhum post ainda',
      parked: 'Em espera após um Run',
      stopped: 'Parado',
      retired: 'Encerrado',
    },
  ],
]) {
  test(`Members and TranscriptPanel render every Member state, grouping, Lead guard, and stale/quoted control (${language})`, async () => {
    const gateway = fakeGateway().child('sa-done', {
      rows: [{ role: 'assistant', text: 'Verified test matrix', timestamp: T + 30 }],
      running: false,
    })
    const members = [
      // Lead stays run_state: 'running' permanently — never "Reported done · Run still open", never "Run started · no post yet"
      member('coordinator', { role: 'coordinator', status: 'done', run_state: 'running', rule: 'latest_post_done' }),
      member('w-open', { status: 'done', run_state: 'running', rule: 'latest_post_done', last_post_seq: 1, last_post_preview: '@coordinator [done] patch ready' }),
      member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', subagent_id: 'sa-done', last_post_seq: 2, last_post_preview: '@coordinator [done] merged' }),
      member('w-silent', { status: 'working', run_state: 'running', rule: 'run_active' }),
      member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
      member('w-starting', { status: 'queued', run_state: 'starting', rule: 'awaiting_start' }),
      member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 3, last_post_preview: 'Paused after pass 1' }),
      member('w-nodisp', { status: 'idle', run_state: 'stopped', rule: 'not_dispatched' }),
      member('w-stale', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 4, last_post_preview: '[done] stale from run 1' }),
      member('w-quoted', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 5, last_post_preview: 'Checking "[done]" guidance' }),
      member('w-stale-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 6, last_post_preview: '[done] from prior run' }),
      member('w-ret', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 50 }),
    ]
    const runs = [
      run('w-open', { started_at: T + 1, ended_at: null }),
      run('w-done', { subagent_id: 'sa-done', started_at: T + 1, ended_at: T + 20 }),
      run('w-park', { started_at: T + 1, ended_at: T + 15 }),
    ]

    const { env, pane } = await openMembers({ language, gateway, swarm: { members, runs } })
    cleanups.push(() => env.unload())

    const retiredToggle = req(pane, '[data-member-group="retired"] button[aria-expanded]')
    await click(retiredToggle)

    const statusEl = (name) => req(memberRow(pane, name), '[data-status]')
    const rowText = (name) => textOf(memberRow(pane, name))
    const antEl = (name) => req(memberRow(pane, name), '[data-ant]')

    // Lead guard: done + running stays Lead · Done (never Reported done) and no-post stays No posts yet.
    assert.equal(textOf(statusEl('coordinator')), words.leadDone)
    assert.equal(rowText('coordinator').includes(words.reportedDone), false)
    assert.equal(rowText('coordinator').includes(words.startedNoPosts), false)
    assert.equal(rowText('coordinator').includes(words.noPosts), true)
    assert.equal(antEl('coordinator').getAttribute('data-ant-pose'), 'still')
    assertDoneMarkPresent(antEl('coordinator'), `${language} Lead done`)

    // Running [done] stays in Active, reads Reported done · Run still open, still + tick, no success text ink.
    const activeGroup = req(pane, '[data-member-group="active"]')
    const standingByGroup = req(pane, '[data-member-group="standingBy"]')
    assert.equal(absent(activeGroup, '[data-member-row="w-open"]'), false, `${language}: running [done] stays in Active`)
    assert.equal(absent(standingByGroup, '[data-member-row="w-open"]'), true, `${language}: running [done] not in Standing by`)
    assert.equal(textOf(statusEl('w-open')), words.reportedDone)
    assert.notEqual(statusEl('w-open').style.color, 'var(--ui-success)', `${language}: running [done] has no verified-Done ink`)
    assert.equal(antEl('w-open').getAttribute('data-ant-pose'), 'still')
    assertDoneMarkPresent(antEl('w-open'), `${language} Members w-open`)

    // Stopped verified Done in Standing by.
    assert.equal(absent(standingByGroup, '[data-member-row="w-done"]'), false)
    assert.equal(textOf(statusEl('w-done')), words.done)
    assert.equal(antEl('w-done').getAttribute('data-ant-pose'), 'still')
    assertDoneMarkPresent(antEl('w-done'), `${language} Members w-done`)

    // Started silent worker keeps Working status and reads Run started · no post yet.
    assert.equal(textOf(statusEl('w-silent')), words.working)
    assert.equal(rowText('w-silent').includes(words.startedNoPosts), true)
    assert.equal(rowText('w-silent').includes(words.noPosts), false)
    assert.equal(antEl('w-silent').getAttribute('data-ant-pose'), 'working')
    assertNoDoneMark(antEl('w-silent'), `${language} Members w-silent`)

    // Planned without Run reads Not started + No posts yet; starting does NOT infer a started Run.
    assert.equal(textOf(statusEl('w-plan')), words.notStarted)
    assert.equal(rowText('w-plan').includes(words.noPosts), true)
    assert.equal(rowText('w-plan').includes(words.startedNoPosts), false)
    assert.equal(antEl('w-plan').getAttribute('data-ant-pose'), 'resting')
    assertNoDoneMark(antEl('w-plan'), `${language} Members w-plan`)

    assert.equal(textOf(statusEl('w-starting')), words.notStarted)
    assert.equal(rowText('w-starting').includes(words.startedNoPosts), false, `${language}: starting does not claim Run started`)
    assert.equal(rowText('w-starting').includes(words.noPosts), true)

    // Parked after a Run reads Standing by after a Run and preserves authored preview.
    assert.equal(textOf(statusEl('w-park')), words.parked)
    assert.equal(rowText('w-park').includes('Paused after pass 1'), true)
    assert.equal(antEl('w-park').getAttribute('data-ant-pose'), 'resting')
    assertNoDoneMark(antEl('w-park'), `${language} Members w-park`)

    // not_dispatched idle does NOT get Standing by after a Run.
    assert.equal(textOf(statusEl('w-nodisp')), words.stopped)
    assert.equal(rowText('w-nodisp').includes(words.parked), false)

    // Stale/quoted [done] markers in preview never trigger done mark or Reported done.
    for (const name of ['w-stale', 'w-quoted']) {
      assert.equal(textOf(statusEl(name)), words.working, `${language} ${name} stays Working`)
      assert.equal(rowText(name).includes(words.reportedDone), false)
      assert.equal(antEl(name).getAttribute('data-ant-pose'), 'working')
      assertNoDoneMark(antEl(name), `${language} ${name}`)
    }
    assert.equal(textOf(statusEl('w-stale-park')), words.parked)
    assert.equal(antEl('w-stale-park').getAttribute('data-ant-pose'), 'resting')
    assertNoDoneMark(antEl('w-stale-park'), `${language} w-stale-park`)

    // Retired wins over status done: dimmed retired, zero tick mark.
    assert.equal(textOf(statusEl('w-ret')), words.retired)
    assert.equal(antEl('w-ret').getAttribute('data-ant-pose'), 'retired')
    assertNoDoneMark(antEl('w-ret'), `${language} Members w-ret`)

    // TranscriptPanel shares badge pose + completion mark without altering transcript rows.
    await click(req(memberRow(pane, 'w-done'), '[data-member-control="transcript"]'))
    const trPanel = req(pane, '[data-transcript="w-done"]')
    assert.equal(req(trPanel, '[data-ant]').getAttribute('data-ant-pose'), 'still')
    assertDoneMarkPresent(req(trPanel, '[data-ant]'), `${language} TranscriptPanel w-done`)
    assert.equal(textOf(req(trPanel, '[data-status]')), words.done)
    assert.match(textOf(req(trPanel, '[data-transcript-row]')), /Verified test matrix/)
  })
}

test('TranscriptPanel inherits closed Swarm pose (still without tick) for a non-done Member', async () => {
  const gateway = fakeGateway().child('sa-park', {
    rows: [{ role: 'assistant', text: 'Stopped before finish', timestamp: T + 20 }],
    running: false,
  })
  const members = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended', subagent_id: 'sa-park' }),
  ]
  const runs = [run('w-park', { subagent_id: 'sa-park', started_at: T + 1, ended_at: T + 15 })]
  const { env, pane } = await openMembers({ gateway, swarm: { state: 'closed', members, runs } })
  cleanups.push(() => env.unload())

  await click(req(memberRow(pane, 'w-park'), '[data-member-control="transcript"]'))
  const trAnt = req(pane, '[data-transcript="w-park"] [data-ant]')
  assert.equal(trAnt.getAttribute('data-ant-pose'), 'still')
  assert.equal(trAnt.querySelector('[data-cells="z"]') === null, true)
  assertNoDoneMark(trAnt, 'closed TranscriptPanel non-done w-park')
})

// -- 5. Colony card: off-window preview, post availability, No update yet, load error, ink, jump

for (const [language, words] of [
  [
    'en',
    {
      graph: 'Graph',
      done: 'Done',
      reportedDone: 'Reported done · Run still open',
      notStarted: 'Not started',
      parked: 'Standing by after a Run',
      noUpdate: 'No update yet',
      waiting: 'Waiting @w-done',
      retiredTip: 'Retired',
    },
  ],
  [
    'pt-BR',
    {
      graph: 'Grafo',
      done: 'Concluído',
      reportedDone: 'Conclusão informada · Run ainda aberto',
      notStarted: 'Não iniciado',
      parked: 'Em espera após um Run',
      noUpdate: 'Nenhuma atualização ainda',
      waiting: 'Aguardando @w-done',
      retiredTip: 'Encerrado',
    },
  ],
]) {
  test(`Colony card separates off-window previews, No update yet, waiting, verified-Done ink, load error, and click-to-jump (${language})`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
      member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1, last_post_preview: 'Off-window delivery' }),
      member('w-offseq', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 2, last_post_preview: null }),
      member('w-open', { status: 'done', run_state: 'running', rule: 'latest_post_done', last_post_seq: 205, last_post_preview: '@coordinator [done] ready' }),
      member('w-nopost', { status: 'queued', run_state: 'planned', rule: 'awaiting_start', last_post_seq: null, last_post_preview: null }),
      member('w-wait', { status: 'needs_attention', run_state: 'stopped', waiting_on: ['w-done'], last_post_seq: null, last_post_preview: null }),
      member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: null, last_post_preview: null }),
      member('w-ret', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 40, last_post_seq: 3, last_post_preview: 'Final note' }),
    ]
    const plan = {
      goal: 'Ship Colony card',
      threads: [
        {
          title: 'Core',
          tasks: [
            { title: 'Deliver', owner: 'w-done' },
            { title: 'Off-window seq', owner: 'w-offseq' },
            { title: 'Open finish', owner: 'w-open' },
            { title: 'Queued slot', owner: 'w-nopost' },
          ],
        },
        {
          title: 'Follow',
          tasks: [
            { title: 'Blocked', owner: 'w-wait' },
            { title: 'Parked', owner: 'w-park' },
            { title: 'Retired', owner: 'w-ret' },
          ],
        },
      ],
    }
    const posts = [{ author: 'w-open', text: '@coordinator [done] ready' }]
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...byThread({ members, plan, posts }) }] })
    cleanups.push(() => env.unload())
    // Patch the loaded post seq to 205 so seq 1, 2, 3 are genuinely off-window.
    env.backend.swarm('sw1').posts[0].seq = 205

    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, words.graph))
    await showRetired(pane)

    // Colony tile aria-labels match localized status words.
    assert.match(req(pane, '[data-colony-ant="w-done"]').getAttribute('aria-label') ?? '', new RegExp(`\\b${words.done}\\b`))
    assert.equal((req(pane, '[data-colony-ant="w-open"]').getAttribute('aria-label') ?? '').includes(words.reportedDone), true)
    assert.equal((req(pane, '[data-colony-ant="w-nopost"]').getAttribute('aria-label') ?? '').includes(words.notStarted), true)
    assert.equal((req(pane, '[data-colony-ant="w-park"]').getAttribute('aria-label') ?? '').includes(words.parked), true)
    assert.equal((req(pane, '[data-colony-ant="w-ret"]').getAttribute('aria-label') ?? '').includes(words.retiredTip), true)

    // Core job card: w-done, w-offseq, w-open, w-nopost
    await click(req(pane, '[data-colony-cell-btn="job:Core"]'))
    const card0 = req(pane, '[data-colony-card="job:Core"]')

    // w-done: off-window preview preserved, no No update yet, verified Done uses var(--ui-success), tick present.
    const rowDone = req(card0, '[data-colony-card-row="w-done"]')
    assert.equal(textOf(rowDone).includes('Off-window delivery'), true)
    assert.equal(absent(rowDone, '[data-colony-no-update]'), true)
    assert.equal(textOf(rowDone.lastElementChild), words.done)
    assert.equal(rowDone.lastElementChild.style.color, 'var(--ui-success)', `${language}: verified Done uses success ink`)
    assertDoneMarkPresent(req(rowDone, '[data-ant]'), `${language} ColonyCard w-done`)

    // w-offseq: last_post_seq=2 without loaded preview -> hasAuthoredPost is true -> must NOT show No update yet!
    const rowOffSeq = req(card0, '[data-colony-card-row="w-offseq"]')
    assert.equal(absent(rowOffSeq, '[data-colony-no-update]'), true, `${language}: off-window seq not mislabelled No update yet`)
    assert.equal(textOf(rowOffSeq).includes(words.noUpdate), false)

    // w-open: Reported done · Run still open, NOT var(--ui-success) ink, tick still rendered.
    const rowOpen = req(card0, '[data-colony-card-row="w-open"]')
    assert.equal(textOf(rowOpen.lastElementChild), words.reportedDone)
    assert.notEqual(rowOpen.lastElementChild.style.color, 'var(--ui-success)', `${language}: open [done] omits verified-Done ink`)
    assertDoneMarkPresent(req(rowOpen, '[data-ant]'), `${language} ColonyCard w-open`)

    // w-nopost: genuine no authored post shows No update yet + Not started, muted ink, resting with z, no tick.
    const rowNoPost = req(card0, '[data-colony-card-row="w-nopost"]')
    assert.equal(textOf(req(rowNoPost, '[data-colony-no-update]')), words.noUpdate)
    assert.equal(textOf(rowNoPost.lastElementChild), words.notStarted)
    assert.notEqual(rowNoPost.lastElementChild.style.color, 'var(--ui-success)')
    assert.equal(req(rowNoPost, '[data-ant]').getAttribute('data-ant-pose'), 'resting')
    assertNoDoneMark(req(rowNoPost, '[data-ant]'), `${language} ColonyCard w-nopost`)

    // Transient list-poll failures (reconnecting): last-good preview preserved, genuine no-update preserved, never flipped by error.
    const origHandle = env.backend.handle
    let failCount = 3
    env.backend.handle = (reqPath, opts) => {
      if (failCount > 0 && (reqPath === '/swarms' || reqPath.startsWith('/swarms?'))) {
        failCount -= 1
        throw Object.assign(new Error('Service unavailable'), { status: 503 })
      }
      return origHandle(reqPath, opts)
    }
    for (let i = 0; i < 3; i += 1) {
      await env.advance(1500)
      await poll(env)
    }
    assert.equal(req(pane, '[data-live-state]').getAttribute('data-live-state'), 'reconnecting')
    assert.equal(textOf(req(pane, '[data-colony-card-row="w-done"]')).includes('Off-window delivery'), true)
    assert.equal(absent(req(pane, '[data-colony-card-row="w-done"]'), '[data-colony-no-update]'), true)
    assert.equal(textOf(req(pane, '[data-colony-card-row="w-nopost"] [data-colony-no-update]')), words.noUpdate)
    env.backend.handle = origHandle

    // Follow job card: waiting preserved (no No update yet), parked shows Standing by + No update yet, retired keeps muted ink & no tick.
    await click(req(pane, '[data-colony-cell-btn="job:Follow"]'))
    const card1 = req(pane, '[data-colony-card="job:Follow"]')
    const rowWait = req(card1, '[data-colony-card-row="w-wait"]')
    assert.equal(textOf(rowWait).includes(words.waiting), true)
    assert.equal(absent(rowWait, '[data-colony-no-update]'), true, `${language}: waiting info preserved over No update yet`)

    const rowPark = req(card1, '[data-colony-card-row="w-park"]')
    assert.equal(textOf(req(rowPark, '[data-colony-no-update]')), words.noUpdate)
    assert.equal(textOf(rowPark.lastElementChild), words.parked)
    assert.notEqual(rowPark.lastElementChild.style.color, 'var(--ui-success)')

    const rowRet = req(card1, '[data-colony-card-row="w-ret"]')
    assert.equal(textOf(rowRet.lastElementChild), words.done, `${language}: retired keeps legacy live word`)
    assert.notEqual(rowRet.lastElementChild.style.color, 'var(--ui-success)', `${language}: retired never gets verified-Done ink`)
    assert.equal(req(rowRet, '[data-ant]').getAttribute('data-ant-pose'), 'retired')
    assertNoDoneMark(req(rowRet, '[data-ant]'), `${language} ColonyCard w-ret`)

    // Click-to-jump from ColonyCard row opens Members tab and focuses that Member.
    await click(req(pane, '[data-colony-cell-btn="job:Core"]'))
    await click(req(pane, '[data-colony-card-row="w-done"]'))
    assert.equal(req(pane, '[data-tab="members"]').getAttribute('aria-selected'), 'true')
    const focusedRow = document.activeElement?.closest?.('[data-member-row]')
    assert.equal(focusedRow?.getAttribute('data-member-row') ?? null, 'w-done', `${language}: card click jumps and focuses Member`)
  })
}

test('initial Swarm load failure shows error alert, never Colony No update yet', async () => {
  const env = await setup({
    swarms: [{ id: 'sw1', title: 'Ship', members: [member('coordinator', { role: 'coordinator' }), member('w-1', { status: 'queued', run_state: 'planned' })] }],
  })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  const origHandle = env.backend.handle
  env.backend.handle = (reqPath, opts) => {
    if (reqPath.startsWith('/swarms/sw1')) throw new Error('offline')
    return origHandle(reqPath, opts)
  }
  await click(button(pane, /Ship/))
  await env.tick()
  assert.equal(absent(pane, '[role="alert"]'), false)
  assert.equal(absent(pane, '[data-colony-no-update]'), true)
  assert.equal(textOf(pane).includes('No update yet'), false)
})

// -- 6. Live update repaint in Colony when still-with-tick <-> plain still flips --------------

test('Colony map repaints when a closed Member flips between plain still and still-with-tick without pose changing', async () => {
  const plan = { goal: 'Repaint', threads: [{ title: 'Work', tasks: [{ title: 'Item', owner: 'w-flip' }] }] }
  const { env, pane } = await openSwarmTab(
    {
      state: 'closed',
      members: [
        member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
        member('w-flip', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
      ],
      plan,
    },
    'Graph',
  )

  const antEl = () => req(pane, '[data-colony-ant="w-flip"] [data-ant]')
  assert.equal(antEl().getAttribute('data-ant-pose'), 'still')
  assertNoDoneMark(antEl(), 'before flip: closed non-done plain still')

  // Flip to done (pose stays 'still', done mark turns ON -> colonyKey must invalidate & repaint).
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('w-flip', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
  ])
  await poll(env)
  assert.equal(antEl().getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(antEl(), 'after flip to done: still + tick repainted')

  // Flip back to idle (pose stays 'still', done mark turns OFF).
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('w-flip', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
  ])
  await poll(env)
  assert.equal(antEl().getAttribute('data-ant-pose'), 'still')
  assertNoDoneMark(antEl(), 'after flip back to idle: tick removed')
})

// -- 7. Replay: forward/back/slider/closed final frame, superseded/quoted, abandoned, Live ----

test('Replay scrubs forward/back across closed final frame without leaking closed state earlier, handles superseded/quoted [done], and returns to Live', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3, last_post_preview: '@coordinator [done] built' }),
    member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 2, last_post_preview: '@coordinator paused' }),
    member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    member('w-sup', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 6, last_post_preview: 'Quoted "[done]" in notes' }),
    member('w-ret', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 35, last_post_seq: 4, last_post_preview: '@coordinator [done] before kill' }),
  ]
  const runs = [
    run('w-sup', { started_at: T + 5, ended_at: T + 15 }),
    run('w-park', { started_at: T + 5, ended_at: T + 15 }),
    run('w-done', { started_at: T + 5, ended_at: T + 25 }),
    run('w-ret', { started_at: T + 5, ended_at: T + 30 }),
    run('w-sup', { started_at: T + 25, ended_at: T + 45 }),
  ]
  const posts = [
    { author: 'w-sup', text: '@coordinator [done] pass 1' }, // k=1, T+10
    { author: 'w-park', text: '@coordinator paused' }, // k=2, T+12
    { author: 'w-done', text: '@coordinator [done] built' }, // k=3, T+20
    { author: 'w-ret', text: '@coordinator [done] before kill' }, // k=4, T+28
    { author: 'w-sup', text: '@coordinator continuing pass 2' }, // k=5, T+30 (superseded by Run 2 at T+25)
    { author: 'w-sup', text: '@coordinator Quoted "[done]" in notes' }, // k=6, T+40 (quoted, not opening; w-ret killed at T+35)
    { kind: 'system', author: 'system', text: 'Swarm closed.' }, // k=7, T+60 (closed final frame)
  ]
  const plan = {
    goal: 'Close cycle',
    threads: [
      { title: 'Done', tasks: [{ title: 'Ship', owner: 'w-done' }, { title: 'Retire', owner: 'w-ret' }] },
      { title: 'Other', tasks: [{ title: 'Park', owner: 'w-park' }, { title: 'Plan', owner: 'w-plan' }, { title: 'Super', owner: 'w-sup' }] },
    ],
  }

  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', state: 'closed', ...byThread({ members, runs, posts, plan }) }] })
  cleanups.push(() => env.unload())
  setMemberCreatedAt(env, { coordinator: T, 'w-done': T, 'w-park': T, 'w-plan': T, 'w-sup': T, 'w-ret': T })
  const sw = env.backend.swarm('sw1')
  sw.closed_at = T + 60
  const offsets = [10, 12, 20, 28, 30, 40, 60]
  sw.posts.forEach((p, i) => {
    p.created_at = T + offsets[i]
  })

  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Graph'))

  const antOf = (name) => req(pane, `[data-colony-ant="${name}"] [data-ant]`)
  const poseOf = (name) => antOf(name).getAttribute('data-ant-pose')
  const hasZ = (name) => antOf(name).querySelector('[data-cells="z"]') !== null

  // Start at k=0 then step forward to k=1 (T+10): NOT closed yet; w-plan sleeps with z; w-sup has [done] tick.
  await click(ctrl(pane, 'start'))
  await click(ctrl(pane, 'forward'))
  assert.equal(replayPos(pane), '1')
  assert.equal(poseOf('w-plan'), 'resting', 'earlier frame does not leak live closed state')
  assert.equal(hasZ('w-plan'), true, 'earlier frame keeps sleep marks on non-done resting worker')
  assert.equal(poseOf('w-sup'), 'still')
  assertDoneMarkPresent(antOf('w-sup'), 'k=1 w-sup [done]')

  // Forward to k=3 (T+20): w-done becomes still + tick; w-park & w-plan still sleep with z.
  await click(ctrl(pane, 'forward'))
  await click(ctrl(pane, 'forward'))
  assert.equal(replayPos(pane), '3')
  assert.equal(poseOf('w-done'), 'still')
  assertDoneMarkPresent(antOf('w-done'), 'k=3 w-done [done]')
  assert.equal(poseOf('w-park'), 'resting')
  assert.equal(hasZ('w-park'), true)
  assert.equal(poseOf('w-plan'), 'resting')
  assert.equal(hasZ('w-plan'), true)

  // At k=3 (T+20), w-done's Run (T+5..T+25) is still open: card & tile qualify Reported done with neutral ink while keeping still + tick, and w-plan shows No update yet.
  await click(req(pane, '[data-colony-cell-btn="job:Other"]'))
  assert.equal(textOf(req(pane, '[data-colony-card-row="w-plan"] [data-colony-no-update]')), 'No update yet')
  await click(req(pane, '[data-colony-cell-btn="job:Done"]'))
  const doneRowK3 = req(pane, '[data-colony-card-row="w-done"]')
  assert.equal(textOf(doneRowK3.lastElementChild), 'Reported done · Run still open')
  assert.notEqual(doneRowK3.lastElementChild.style.color, 'var(--ui-success)', 'k=3 w-done card uses neutral ink while Run is open')
  assert.equal(req(doneRowK3, '[data-ant]').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(req(doneRowK3, '[data-ant]'), 'k=3 card w-done [done]')
  const doneTileK3 = req(pane, '[data-colony-ant="w-done"]')
  for (const attr of ['aria-label', 'title']) {
    const label = doneTileK3.getAttribute(attr) ?? ''
    assert.equal(label.includes('Reported done · Run still open'), true, `k=3 w-done tile ${attr} qualifies open Run`)
    assert.equal(label.includes('· Done'), false, `k=3 w-done tile ${attr} omits unqualified Done`)
  }

  // Forward to k=4 (T+28, after w-done's Run ended at T+25): post-end verified Done with var(--ui-success) ink, still + tick stay on.
  await click(ctrl(pane, 'forward'))
  assert.equal(replayPos(pane), '4')
  assert.equal(poseOf('w-done'), 'still')
  assertDoneMarkPresent(antOf('w-done'), 'k=4 w-done post-end verified [done]')
  const doneRowK4 = req(pane, '[data-colony-card-row="w-done"]')
  assert.equal(textOf(doneRowK4.lastElementChild), 'Done')
  assert.equal(doneRowK4.lastElementChild.style.color, 'var(--ui-success)', 'k=4 w-done card uses verified Done ink after Run ends')
  assert.equal(req(doneRowK4, '[data-ant]').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(req(doneRowK4, '[data-ant]'), 'k=4 card w-done post-end verified [done]')
  const doneTileK4 = req(pane, '[data-colony-ant="w-done"]')
  for (const attr of ['aria-label', 'title']) {
    const label = doneTileK4.getAttribute(attr) ?? ''
    assert.equal(label.endsWith('· Done'), true, `k=4 w-done tile ${attr} switches to verified Done`)
    assert.equal(label.includes('Reported done · Run still open'), false, `k=4 w-done tile ${attr} drops open-Run qualifier`)
  }
  await click(req(pane, '[data-colony-cell-btn="job:Done"]'))

  // Forward to k=5 (T+30): w-sup's k=1 [done] is superseded by Run 2 at T+25 -> working, NO tick.
  await click(ctrl(pane, 'forward'))
  assert.equal(replayPos(pane), '5')
  assert.equal(poseOf('w-sup'), 'working')
  assertNoDoneMark(antOf('w-sup'), 'k=5 superseded [done]')

  // Forward to k=6 (T+40): w-sup quoted "[done]" stays working without tick; w-ret killed at T+35 becomes retired without tick.
  await click(ctrl(pane, 'forward'))
  assert.equal(replayPos(pane), '6')
  assert.equal(poseOf('w-sup'), 'working')
  assertNoDoneMark(antOf('w-sup'), 'k=6 quoted [done]')
  assert.equal(poseOf('w-ret'), 'retired')
  assertNoDoneMark(antOf('w-ret'), 'k=6 retired beats earlier [done]')

  // Forward to k=7 (T+60, closed final frame): zero sleep marks on any Member; non-done controls still without tick; w-done still + tick; w-ret retired.
  await click(ctrl(pane, 'forward'))
  assert.equal(replayPos(pane), '7')
  assert.equal(pane.querySelectorAll('[data-colony-ants] [data-cells="z"]').length, 0, 'closed final frame has zero sleep marks')
  for (const name of ['w-park', 'w-plan', 'w-sup']) {
    assert.equal(poseOf(name), 'still', `closed final frame ${name} uses still`)
    assertNoDoneMark(antOf(name), `closed final frame non-done ${name}`)
  }
  const closedReplayLeadAnt = antOf('coordinator')
  assert.equal(closedReplayLeadAnt.getAttribute('data-ant-pose'), 'still', 'closed final frame coordinator uses still')
  assert.equal(closedReplayLeadAnt.querySelectorAll('svg').length, 2, 'closed final frame coordinator renders sprite + neutral closed mark')
  assert.equal(closedReplayLeadAnt.querySelector('svg[data-ant-done-mark]') === null, true, 'closed final frame coordinator has no done mark')
  const closedReplayLeadMark = closedReplayLeadAnt.querySelector('svg[data-ant-closed-mark]')
  assert.equal(closedReplayLeadMark !== null, true, 'closed final frame coordinator renders neutral closed mark')
  assert.equal(
    [...closedReplayLeadMark.querySelectorAll('circle')].some((c) => (c.getAttribute('fill') ?? '').trim() === 'var(--ui-text-secondary)'),
    true,
    'closed final frame coordinator mark uses secondary ink disc',
  )
  assert.equal(
    [...closedReplayLeadMark.querySelectorAll('path, polyline')].some((p) => {
      const nums = (p.getAttribute('d') ?? p.getAttribute('points') ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
      return nums.length >= 6 && nums[2] > nums[0] && nums[3] > nums[1] && nums[4] > nums[2] && nums[5] < nums[3]
    }),
    true,
    'closed final frame coordinator mark draws an angled checkmark path',
  )
  assert.equal(poseOf('w-done'), 'still')
  assertDoneMarkPresent(antOf('w-done'), 'closed final frame w-done')
  assert.equal(poseOf('w-ret'), 'retired')
  assertNoDoneMark(antOf('w-ret'), 'closed final frame w-ret')

  // Card at k=7 confirms w-done gets success ink and w-ret gets Retired without success ink.
  await click(req(pane, '[data-colony-cell-btn="job:Done"]'))
  assert.equal(req(pane, '[data-colony-card-row="w-done"]').lastElementChild.style.color, 'var(--ui-success)')
  const retRowK7 = req(pane, '[data-colony-card-row="w-ret"]')
  assert.equal(textOf(retRowK7.lastElementChild), 'Retired')
  assert.notEqual(retRowK7.lastElementChild.style.color, 'var(--ui-success)')

  // Scrub BACK to k=2: sleep marks return on w-plan & w-park, w-done back to working without tick.
  await type(req(pane, '[data-replay-slider]'), '2')
  assert.equal(replayPos(pane), '2')
  assert.equal(poseOf('w-plan'), 'resting')
  assert.equal(hasZ('w-plan'), true)
  assert.equal(poseOf('w-done'), 'working')
  assertNoDoneMark(antOf('w-done'), 'scrub back k=2 w-done')

  // Return to Live: restores closed Live poses & completion mark.
  await click(ctrl(pane, 'live'))
  assert.equal(ctrl(pane, 'live').getAttribute('aria-pressed'), 'true')
  assert.equal(pane.querySelectorAll('[data-colony-ants] [data-cells="z"]').length, 0, 'closed Live has zero sleep marks')
  assert.equal(poseOf('coordinator'), 'still')
  assert.equal(poseOf('w-plan'), 'still')
  assertNoDoneMark(antOf('w-plan'), 'closed Live w-plan')
  assert.equal(poseOf('w-done'), 'still')
  assertDoneMarkPresent(antOf('w-done'), 'closed Live w-done')
  assert.equal(poseOf('w-ret'), 'retired')
  assertNoDoneMark(antOf('w-ret'), 'closed Live w-ret')
})

test('abandoned Swarm keeps sleep marks on non-done Members in both Live and Replay last frame', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
    member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
  ]
  const runs = [run('w-done', { started_at: T + 5, ended_at: T + 20 })]
  const posts = [{ author: 'w-done', text: '@coordinator [done] shipped' }]
  const plan = { goal: 'Abandoned', threads: [{ title: 'A', tasks: [{ title: 'T1', owner: 'w-done' }, { title: 'T2', owner: 'w-plan' }] }] }
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', state: 'abandoned', members, runs, posts, plan }] })
  cleanups.push(() => env.unload())
  const sw = env.backend.swarm('sw1')
  sw.closed_at = T + 30
  sw.posts[0].created_at = T + 15

  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Graph'))

  const antOf = (name) => req(pane, `[data-colony-ant="${name}"] [data-ant]`)
  // Live abandoned
  assert.equal(antOf('coordinator').getAttribute('data-ant-pose'), 'resting')
  assert.equal(antOf('coordinator').querySelector('[data-cells="z"]') !== null, true)
  assert.equal(antOf('w-plan').getAttribute('data-ant-pose'), 'resting')
  assert.equal(antOf('w-plan').querySelector('[data-cells="z"]') !== null, true)
  assert.equal(antOf('w-done').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(antOf('w-done'), 'abandoned Live w-done')

  // Replay last frame k=1 on abandoned Swarm
  await click(ctrl(pane, 'start'))
  await click(ctrl(pane, 'forward'))
  assert.equal(replayPos(pane), '1')
  assert.equal(antOf('w-plan').getAttribute('data-ant-pose'), 'resting')
  assert.equal(antOf('w-plan').querySelector('[data-cells="z"]') !== null, true)
  assert.equal(antOf('w-done').getAttribute('data-ant-pose'), 'still')
  assertDoneMarkPresent(antOf('w-done'), 'abandoned Replay last frame w-done')
})

for (const [language, words] of [
  [
    'en',
    {
      graph: 'Graph',
      done: 'Done',
      reportedDone: 'Reported done · Run still open',
      working: 'Working',
    },
  ],
  [
    'pt-BR',
    {
      graph: 'Grafo',
      done: 'Concluído',
      reportedDone: 'Conclusão informada · Run ainda aberto',
      working: 'Trabalhando',
    },
  ],
]) {
  test(`Replay qualifies open-Run [done] on intermediate & ongoing last frames, scrubs back/forward & to Live, and verifies exact-boundary Run end (${language})`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
      member('w-open', { status: 'done', run_state: 'running', rule: 'latest_post_done', last_post_seq: 2, last_post_preview: '@coordinator [done] ready' }),
      member('w-exact', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3, last_post_preview: '@coordinator [done] ended on cutoff' }),
    ]
    const runs = [
      run('w-open', { started_at: T + 5, ended_at: null }),
      run('w-exact', { started_at: T + 5, ended_at: T + 30 }),
    ]
    const posts = [
      { author: 'coordinator', text: '@w-open @w-exact kickoff' }, // k=1, T+10 (both running, before [done])
      { author: 'w-open', text: '@coordinator [done] ready' }, // k=2, T+20 (w-open intermediate [done] with ended_at: null)
      { author: 'w-exact', text: '@coordinator [done] ended on cutoff' }, // k=3, T+30 (w-exact exact boundary ended_at === cutoff)
      { author: 'coordinator', text: '@w-open noted, keeping Swarm active' }, // k=4, T+40 (ongoing last frame; w-open Run still open, w-exact ended_at < cutoff)
    ]
    const plan = {
      goal: 'Open Run replay',
      threads: [
        {
          title: 'Delivery',
          tasks: [
            { title: 'Open finish', owner: 'w-open' },
            { title: 'Exact end', owner: 'w-exact' },
          ],
        },
      ],
    }

    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', state: 'active', members, runs, posts, plan }] })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, { coordinator: T, 'w-open': T, 'w-exact': T })
    const sw = env.backend.swarm('sw1')
    const offsets = [10, 20, 30, 40]
    sw.posts.forEach((p, i) => {
      p.created_at = T + offsets[i]
    })

    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, words.graph))
    await click(req(pane, '[data-colony-cell-btn="job:Worker"]'))

    const antOf = (name) => req(pane, `[data-colony-ant="${name}"] [data-ant]`)
    const tileOf = (name) => req(pane, `[data-colony-ant="${name}"]`)
    const rowOf = (name) => req(pane, `[data-colony-card-row="${name}"]`)

    const assertQualifiedOpen = (name, stage) => {
      const row = rowOf(name)
      assert.equal(textOf(row.lastElementChild), words.reportedDone, `${language} ${stage}: ${name} card qualifies open Run`)
      assert.notEqual(row.lastElementChild.style.color, 'var(--ui-success)', `${language} ${stage}: ${name} card uses neutral ink`)
      assert.equal(antOf(name).getAttribute('data-ant-pose'), 'still', `${language} ${stage}: ${name} map pose is still`)
      assertDoneMarkPresent(antOf(name), `${language} ${stage}: ${name} map tick`)
      assert.equal(req(row, '[data-ant]').getAttribute('data-ant-pose'), 'still', `${language} ${stage}: ${name} card pose is still`)
      assertDoneMarkPresent(req(row, '[data-ant]'), `${language} ${stage}: ${name} card tick`)
      const tile = tileOf(name)
      for (const attr of ['aria-label', 'title']) {
        const label = tile.getAttribute(attr) ?? ''
        assert.equal(label.includes(words.reportedDone), true, `${language} ${stage}: ${name} tile ${attr} qualifies open Run`)
        assert.equal(label.includes(`· ${words.done}`), false, `${language} ${stage}: ${name} tile ${attr} omits unqualified Done`)
      }
      return row.lastElementChild.style.color
    }

    const assertVerifiedDone = (name, stage) => {
      const row = rowOf(name)
      assert.equal(textOf(row.lastElementChild), words.done, `${language} ${stage}: ${name} card shows verified Done`)
      assert.equal(row.lastElementChild.style.color, 'var(--ui-success)', `${language} ${stage}: ${name} card uses var(--ui-success) ink`)
      assert.equal(antOf(name).getAttribute('data-ant-pose'), 'still', `${language} ${stage}: ${name} map pose is still`)
      assertDoneMarkPresent(antOf(name), `${language} ${stage}: ${name} map tick`)
      assert.equal(req(row, '[data-ant]').getAttribute('data-ant-pose'), 'still', `${language} ${stage}: ${name} card pose is still`)
      assertDoneMarkPresent(req(row, '[data-ant]'), `${language} ${stage}: ${name} card tick`)
      const tile = tileOf(name)
      for (const attr of ['aria-label', 'title']) {
        const label = tile.getAttribute(attr) ?? ''
        assert.equal(label.endsWith(`· ${words.done}`), true, `${language} ${stage}: ${name} tile ${attr} ends with verified Done`)
        assert.equal(label.includes(words.reportedDone), false, `${language} ${stage}: ${name} tile ${attr} drops open-Run qualifier`)
      }
    }

    const assertWorking = (name, stage) => {
      const row = rowOf(name)
      assert.equal(textOf(row.lastElementChild), words.working, `${language} ${stage}: ${name} card restores Working`)
      assert.notEqual(row.lastElementChild.style.color, 'var(--ui-success)', `${language} ${stage}: ${name} card omits success ink`)
      assert.equal(antOf(name).getAttribute('data-ant-pose'), 'working', `${language} ${stage}: ${name} map pose is working`)
      assertNoDoneMark(antOf(name), `${language} ${stage}: ${name} map has no tick`)
      assert.equal(req(row, '[data-ant]').getAttribute('data-ant-pose'), 'working', `${language} ${stage}: ${name} card pose is working`)
      assertNoDoneMark(req(row, '[data-ant]'), `${language} ${stage}: ${name} card has no tick`)
      const tile = tileOf(name)
      for (const attr of ['aria-label', 'title']) {
        const label = tile.getAttribute(attr) ?? ''
        assert.equal(label.endsWith(`· ${words.working}`), true, `${language} ${stage}: ${name} tile ${attr} ends with Working`)
      }
    }

    // Initial Live baseline on active Swarm: w-open qualified neutral, w-exact verified success.
    const liveOpenInk = assertQualifiedOpen('w-open', 'initial Live')
    assertVerifiedDone('w-exact', 'initial Live')

    // Start Replay at k=0, step forward to k=1 (T+10, before [done]): w-open is Working without tick.
    await click(ctrl(pane, 'start'))
    await click(ctrl(pane, 'forward'))
    assert.equal(replayPos(pane), '1')
    assertWorking('w-open', 'k=1 before [done]')
    assertWorking('w-exact', 'k=1 before [done]')

    // Step forward to k=2 (T+20, intermediate frame): w-open posted [done] while Run has ended_at: null -> qualified neutral + tick.
    await click(ctrl(pane, 'forward'))
    assert.equal(replayPos(pane), '2')
    assert.equal(assertQualifiedOpen('w-open', 'k=2 intermediate'), liveOpenInk)
    assertWorking('w-exact', 'k=2 before w-exact [done]')

    // Step forward to k=3 (T+30): w-exact hits exact boundary ended_at === cutoff -> verified Done + success ink; w-open stays qualified neutral.
    await click(ctrl(pane, 'forward'))
    assert.equal(replayPos(pane), '3')
    assert.equal(assertQualifiedOpen('w-open', 'k=3 intermediate'), liveOpenInk)
    assertVerifiedDone('w-exact', 'k=3 exact boundary ended_at === cutoff')

    // Step forward to k=4 (T+40, ongoing last frame of active Swarm): w-open stays qualified neutral + tick; w-exact (ended_at < cutoff) stays verified Done.
    await click(ctrl(pane, 'forward'))
    assert.equal(replayPos(pane), '4')
    assert.equal(assertQualifiedOpen('w-open', 'k=4 ongoing last frame'), liveOpenInk)
    assertVerifiedDone('w-exact', 'k=4 post-end ended_at < cutoff')

    // Scrub back to k=1 (before [done]): restores Working without tick.
    await type(req(pane, '[data-replay-slider]'), '1')
    assert.equal(replayPos(pane), '1')
    assertWorking('w-open', 'scrub back k=1')
    assertWorking('w-exact', 'scrub back k=1')

    // Scrub forward to k=2 and k=4: restores qualified state for w-open and verified Done for w-exact.
    await type(req(pane, '[data-replay-slider]'), '2')
    assert.equal(replayPos(pane), '2')
    assert.equal(assertQualifiedOpen('w-open', 'scrub forward k=2'), liveOpenInk)
    await type(req(pane, '[data-replay-slider]'), '4')
    assert.equal(replayPos(pane), '4')
    assert.equal(assertQualifiedOpen('w-open', 'scrub forward k=4 ongoing last frame'), liveOpenInk)
    assertVerifiedDone('w-exact', 'scrub forward k=4 post-end')

    // Return to Live: keeps qualified wording, neutral ink, and tick for w-open; verified Done for w-exact.
    await click(ctrl(pane, 'live'))
    assert.equal(ctrl(pane, 'live').getAttribute('aria-pressed'), 'true')
    assert.equal(assertQualifiedOpen('w-open', 'return to Live'), liveOpenInk)
    assertVerifiedDone('w-exact', 'return to Live')
  })
}

// -- 8. Overview queued threads: partly done reads Queued / Na fila, zero-done reads Not started

for (const [language, words] of [
  [
    'en',
    {
      queued: 'Queued',
      notStarted: 'Not started',
      doneThread: 'Done',
      startedNoPosts: 'Run started · no post yet',
      parked: 'Standing by after a Run',
    },
  ],
  [
    'pt-BR',
    {
      queued: 'Na fila',
      notStarted: 'Não iniciado',
      doneThread: 'Concluída',
      startedNoPosts: 'Run iniciado · ainda sem post',
      parked: 'Em espera após um Run',
    },
  ],
]) {
  test(`Overview distinguishes partly-done queued threads (${words.queued}) from zero-done and empty queued threads (${words.notStarted}) while preserving Member labels (${language})`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
      member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1 }),
      member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
      member('w-silent', { status: 'working', run_state: 'running', rule: 'run_active' }),
      member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
    ]
    const posts = [{ author: 'w-done', text: '[done] Wave 1 schema' }]
    const plan = {
      goal: 'Between Waves',
      threads: [
        {
          title: 'Wave handoff',
          tasks: [
            { title: 'Wave 1 schema', owner: 'w-done' },
            { title: 'Wave 2 API', owner: 'w-plan' },
            { title: 'Wave 2 UI' },
            { title: 'Wave 2 docs' },
          ],
        },
        {
          title: 'Fresh backlog',
          tasks: [
            { title: 'Draft contract', owner: 'w-plan' },
            { title: 'Unassigned follow-up' },
          ],
        },
        {
          title: 'Empty placeholder',
          tasks: [],
        },
      ],
    }

    const { pane } = await openSwarmTab({ members, plan, posts }, null, { language })

    // Partly-done queued thread (1/4): shows Queued / Na fila, keeps [data-thread-state="queued"], never Not started.
    const card0 = req(pane, '[data-thread-card="thread-0"]')
    const state0 = req(card0, '[data-thread-state="queued"]')
    assert.equal(textOf(state0), words.queued, `${language}: 1/4 queued thread shows ${words.queued}`)
    assert.notEqual(textOf(state0), words.notStarted, `${language}: 1/4 queued thread must not show ${words.notStarted}`)
    assert.equal(textOf(card0).includes('1/4'), true, `${language}: partly-done thread shows 1/4`)

    // Zero-done planned-only sibling thread (0/2) and empty thread (0/0): show Not started / Não iniciado with [data-thread-state="queued"].
    const card1 = req(pane, '[data-thread-card="thread-1"]')
    const state1 = req(card1, '[data-thread-state="queued"]')
    assert.equal(textOf(state1), words.notStarted, `${language}: 0/2 queued thread shows ${words.notStarted}`)
    assert.equal(textOf(card1).includes('0/2'), true, `${language}: planned-only sibling shows 0/2`)

    const card2 = req(pane, '[data-thread-card="thread-2"]')
    const state2 = req(card2, '[data-thread-state="queued"]')
    assert.equal(textOf(state2), words.notStarted, `${language}: 0/0 empty thread shows ${words.notStarted}`)
    assert.equal(textOf(card2).includes('0/0'), true, `${language}: empty thread shows 0/0`)

    // Filter Overview to w-plan (owns only a planned task in thread-0 and thread-1):
    // filtered thread-0 drops to 0/1 and switches from Queued / Na fila to Not started / Não iniciado.
    await click(req(pane, '[data-team-tile="w-plan"]'))
    const filteredCard0 = req(pane, '[data-thread-card="thread-0"]')
    const filteredState0 = req(filteredCard0, '[data-thread-state="queued"]')
    assert.equal(textOf(filteredState0), words.notStarted, `${language}: w-plan filtered 0/1 slice shows ${words.notStarted}`)
    assert.notEqual(textOf(filteredState0), words.queued, `${language}: w-plan filtered 0/1 slice drops ${words.queued}`)
    assert.equal(textOf(filteredCard0).includes('0/1'), true, `${language}: w-plan filtered thread-0 shows 0/1`)
    const filteredCard1 = req(pane, '[data-thread-card="thread-1"]')
    assert.equal(textOf(req(filteredCard1, '[data-thread-state="queued"]')), words.notStarted)
    assert.equal(textOf(filteredCard1).includes('0/1'), true)
    assert.equal(absent(pane, '[data-thread-card="thread-2"]'), true)

    // Filter Overview to w-done (owns the 1 done task in thread-0): filtered slice is 1/1 Done.
    await click(req(pane, '[data-team-tile="w-done"]'))
    const doneCard0 = req(pane, '[data-thread-card="thread-0"]')
    assert.equal(textOf(req(doneCard0, '[data-thread-state="done"]')), words.doneThread)
    assert.equal(textOf(doneCard0).includes('1/1'), true)
    assert.equal(absent(pane, '[data-thread-card="thread-1"]'), true)

    // Clear filter back to All: thread-0 restores 1/4 Queued / Na fila, zero-done threads stay Not started.
    await click(req(pane, '[data-team-tile="all"]'))
    assert.equal(textOf(req(pane, '[data-thread-card="thread-0"] [data-thread-state="queued"]')), words.queued)
    assert.equal(textOf(req(pane, '[data-thread-card="thread-0"]')).includes('1/4'), true)
    assert.equal(textOf(req(pane, '[data-thread-card="thread-1"] [data-thread-state="queued"]')), words.notStarted)
    assert.equal(textOf(req(pane, '[data-thread-card="thread-2"] [data-thread-state="queued"]')), words.notStarted)

    // Confirm Member-level labels remain unchanged in Overview Team and Members tab.
    assert.equal((req(pane, '[data-team-tile="w-plan"]').getAttribute('aria-label') ?? '').includes(words.notStarted), true)
    assert.equal((req(pane, '[data-team-tile="w-park"]').getAttribute('aria-label') ?? '').includes(words.parked), true)

    await click(req(pane, '[data-tab="members"]'))
    assert.equal(textOf(req(memberRow(pane, 'w-plan'), '[data-status]')), words.notStarted)
    assert.equal(textOf(memberRow(pane, 'w-silent')).includes(words.startedNoPosts), true)
    assert.equal(textOf(req(memberRow(pane, 'w-park'), '[data-status]')), words.parked)
  })
}
