// Working Members show a live timer for their current Run in the Members tab and the Overview's
// Running card, measured from the start of the newest open Run on the shared visible clock.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  WALL_START_SECONDS,
  absent,
  button,
  cleanup,
  click,
  member,
  memberRow,
  openPane,
  run,
  setDocumentHidden,
  setup,
  textOf,
  type,
} from './harness.mjs'

afterEach(cleanup)

/** Live-region roles: a timer carrying one of these would announce its ticks. */
const LIVE_REGION_ROLES = ['alert', 'log', 'marquee', 'status', 'timer']

const NOW = WALL_START_SECONDS
const clockIntervals = (env) => env.liveIntervals().filter((t) => t.ms === 1000).length
const timerIn = (root) => {
  const el = root?.querySelector('[data-run-timer]') ?? null
  return el
}
const runningRowOf = (pane, owner) =>
  [...pane.querySelectorAll('[data-running-row]')].find((row) => row.querySelector(`[data-owner-chip="${owner}"]`)) ?? null

/** The pane on one Swarm `Ship`, with the Overview tab active. */
async function openSwarm({ members = [], runs = [], plan = {}, language = 'en', now } = {}) {
  const env = await setup({
    language,
    now,
    swarms: [{ id: 'sw1', title: 'Ship', members, runs, plan }],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

const labels = {
  en: { members: 'Members', overview: 'Overview' },
  'pt-BR': { members: 'Membros', overview: 'Visão geral' },
}

async function showTab(pane, tab, language) {
  await click(button(pane, labels[language][tab]))
  return pane
}

/** A Worker `name` whose state is Working, with one Plan task so the Overview shows its row. */
const workingMember = (name, extra = {}) => member(name, { role: 'worker', status: 'working', ...extra })
const workingPlan = (owner) => ({ threads: [{ title: 'Work', tasks: [{ title: 'Do the work', owner }] }] })

for (const language of ['en', 'pt-BR']) {
  test(`${language}: Working Members show the timer from the newest open Run and both tabs agree`, async () => {
    const members = [workingMember('impl-1', { last_post_seq: 1, last_post_preview: 'Working on it' })]
    // Run ids follow fixture order: id 1 is open but its start is later (clock skew), id 2 is open
    // and newest, id 3 is ended and ignored. The timer must follow the highest-numbered open Run.
    const runs = [
      run('impl-1', { started_at: NOW - 40 }),
      run('impl-1', { started_at: NOW - 90 }),
      run('impl-1', { started_at: NOW - 10, ended_at: NOW - 5 }),
    ]
    const { env, pane } = await openSwarm({ members, runs, plan: workingPlan('impl-1'), language })
    await showTab(pane, 'members', language)

    const row = memberRow(pane, 'impl-1')
    const status = row.querySelector('[data-status]')
    const timer = timerIn(row)
    assert.equal(timer !== null, true, 'Members tab timer present')
    assert.equal(textOf(status), language === 'en' ? 'Working' : 'Trabalhando', 'state text unchanged')
    assert.equal(status.contains(timer), false, 'timer sits beside the state word, not inside it')
    assert.equal(
      textOf(row.querySelector('[data-member-head]')),
      `Worker @impl-1 ${language === 'en' ? 'Working' : 'Trabalhando'} 01:30`,
      'timer beside the state word',
    )
    assert.equal(textOf(timer), '01:30')
    assert.equal(clockIntervals(env), 1, 'one shared visible clock interval')

    await env.advance(1000)
    await env.fireIntervals(1000)
    assert.equal(textOf(timerIn(memberRow(pane, 'impl-1'))), '01:31')

    await showTab(pane, 'overview', language)
    const running = pane.querySelector('[data-overview-section="running"]')
    assert.equal(running !== null, true, 'Running card present')
    const runningTimer = timerIn(runningRowOf(pane, 'impl-1'))
    assert.equal(runningTimer !== null, true, 'Running card timer present')
    assert.equal(textOf(runningTimer), '01:31', 'same value as the Members tab')
    assert.equal(pane.querySelectorAll('[data-run-timer]').length, 1, 'only the Working row shows a timer')
    assert.equal(clockIntervals(env), 1, 'still one shared visible clock interval')

    await env.advance(1000)
    await env.fireIntervals(1000)
    assert.equal(textOf(timerIn(runningRowOf(pane, 'impl-1'))), '01:32')

    await showTab(pane, 'members', language)
    assert.equal(textOf(timerIn(memberRow(pane, 'impl-1'))), '01:32', 'Members tab catches up to the same value')
  })

  test(`${language}: continuing a Member in a new Run restarts the timer`, async () => {
    const members = [workingMember('impl-1', { last_post_seq: 1, last_post_preview: 'Working on it' })]
    const runs = [run('impl-1', { started_at: NOW - 600 })]
    const { env, pane } = await openSwarm({ members, runs, plan: workingPlan('impl-1'), language })
    await showTab(pane, 'members', language)

    assert.equal(textOf(timerIn(memberRow(pane, 'impl-1'))), '10:00')
    await env.advance(5000)
    await env.fireIntervals(1000)
    assert.equal(textOf(timerIn(memberRow(pane, 'impl-1'))), '10:05')

    // The Lead continues impl-1: a new open Run with a higher id starts 3 s before the current clock.
    const swarm = env.backend.swarm('sw1')
    swarm.runs.push({
      id: 2,
      swarm_id: 'sw1',
      member: 'impl-1',
      subagent_id: null,
      child_session_id: null,
      delegation_id: null,
      started_at: NOW + 5 - 3,
      ended_at: null,
      end_status: null,
      ended_with_unread: false,
      summary_redacted: null,
      requested_option: null,
    })
    swarm.rev += 1
    await env.tick()
    assert.equal(textOf(timerIn(memberRow(pane, 'impl-1'))), '00:03', 'timer restarted at the new Run')

    await env.advance(1000)
    await env.fireIntervals(1000)
    assert.equal(textOf(timerIn(memberRow(pane, 'impl-1'))), '00:04')

    await showTab(pane, 'overview', language)
    assert.equal(textOf(timerIn(runningRowOf(pane, 'impl-1'))), '00:04', 'Running card restarted with it')
  })
}

test('no open Run means no timer, including a Lead whose Run cannot be bound', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', rule: 'run_active' }),
    workingMember('impl-1', { last_post_seq: 1, last_post_preview: 'Working on it' }),
  ]
  const runs = [run('impl-1', { started_at: NOW - 100, ended_at: NOW - 50 })]
  const { env, pane } = await openSwarm({ members, runs, plan: workingPlan('impl-1') })
  await showTab(pane, 'members', 'en')

  assert.equal(textOf(memberRow(pane, 'coordinator').querySelector('[data-status]')), 'Lead · Working')
  assert.equal(textOf(memberRow(pane, 'impl-1').querySelector('[data-status]')), 'Working')
  assert.equal(absent(pane, '[data-run-timer]'), true, 'no timer in the Members tab without an open Run')
  assert.equal(clockIntervals(env), 0, 'no live clock interval without a timer')

  await showTab(pane, 'overview', 'en')
  assert.equal(pane.querySelector('[data-overview-section="running"]') !== null, true, 'Running card present')
  assert.equal(absent(pane, '[data-run-timer]'), true, 'no timer in the Running card without an open Run')
  assert.equal(clockIntervals(env), 0)
})

for (const [language, words] of [
  [
    'en',
    {
      working: 'Working',
      waiting: 'Waiting on @amber',
      retired: 'Retired',
      reported: 'Reported done · Run still open',
      unconfirmed: 'Needs attention',
    },
  ],
  [
    'pt-BR',
    {
      working: 'Trabalhando',
      waiting: 'Aguardando @amber',
      retired: 'Encerrado',
      reported: 'Conclusão informada · Run ainda aberto',
      unconfirmed: 'Precisa de atenção',
    },
  ],
]) {
  test(`${language}: waiting, retired, reported-done and unconfirmed Members keep their labels and get no timer`, async () => {
    const members = [
      workingMember('amber'),
      member('grove', { status: 'working', run_state: 'running', rule: 'unanswered_question', waiting_on: ['amber'] }),
      member('dusk', { status: 'done', run_state: 'running', rule: 'latest_post_done' }),
      member('silent', { status: 'needs_attention', run_state: 'running', rule: 'run_unconfirmed' }),
      member('iris', { status: 'working', run_state: 'killed', killed_at: NOW - 10, rule: 'member_killed' }),
    ]
    const runs = [
      run('amber', { started_at: NOW - 65 }),
      run('grove', { started_at: NOW - 30 }),
      run('dusk', { started_at: NOW - 30 }),
      run('silent', { started_at: NOW - 30 }),
      run('iris', { started_at: NOW - 30 }),
    ]
    const { env, pane } = await openSwarm({ members, runs, language, plan: workingPlan('amber') })
    await showTab(pane, 'members', language)

    const rowOf = (name) => memberRow(pane, name)
    assert.equal(textOf(rowOf('amber').querySelector('[data-status]')), words.working)
    assert.equal(timerIn(rowOf('amber')) !== null, true, 'Working Member has a timer')
    assert.equal(textOf(timerIn(rowOf('amber'))), '01:05')
    for (const [name, expected] of [
      ['grove', words.waiting],
      ['dusk', words.reported],
      ['silent', words.unconfirmed],
    ]) {
      assert.equal(textOf(rowOf(name).querySelector('[data-status]')), expected)
      assert.equal(absent(rowOf(name), '[data-run-timer]'), true, `${name} keeps its label with no timer`)
    }

    await click(pane.querySelector('[data-member-group="retired"] button[aria-expanded]'))
    assert.equal(textOf(rowOf('iris').querySelector('[data-status]')), words.retired)
    assert.equal(absent(rowOf('iris'), '[data-run-timer]'), true, 'retired Member has no timer')

    // The searchable state text is unchanged: only the Working Member matches "Working".
    const input = pane.querySelector('[data-members-search] input')
    await type(input, language === 'en' ? 'Working' : 'Trabalhando')
    const visible = [...pane.querySelectorAll('[data-member-row]')].map((row) => row.getAttribute('data-member-row'))
    assert.deepEqual(visible, ['amber'])
  })
}

for (const [language, start, labelPrefix] of [
  ['en', 'Jan 15, 2027, 5:00:01 AM', 'Working since'],
  ['pt-BR', '15 de jan. de 2027, 05:00:01', 'Trabalhando desde'],
]) {
  test(`${language}: timer accessible name carries the full start time and duration, and the tick is not announced`, async () => {
    const members = [workingMember('impl-1', { last_post_seq: 1, last_post_preview: 'Working on it' })]
    const runs = [run('impl-1', { started_at: 1_800_000_001 })]
    const { env, pane } = await openSwarm({ members, runs, plan: workingPlan('impl-1'), language })
    await showTab(pane, 'members', language)

    const membersTimer = timerIn(memberRow(pane, 'impl-1'))
    assert.equal(textOf(membersTimer), '09:59')
    assert.equal(membersTimer.getAttribute('aria-label'), `${labelPrefix} ${start} · 09:59`)
    assert.equal(membersTimer.getAttribute('aria-live'), null, 'the tick is not announced')
    assert.equal(LIVE_REGION_ROLES.includes(membersTimer.getAttribute('role')), false, 'no live-region role')

    await env.advance(1000)
    await env.fireIntervals(1000)
    assert.equal(textOf(membersTimer), '10:00')
    assert.equal(membersTimer.getAttribute('aria-label'), `${labelPrefix} ${start} · 10:00`)

    await showTab(pane, 'overview', language)
    const runningTimer = timerIn(runningRowOf(pane, 'impl-1'))
    assert.equal(runningTimer !== null, true, 'Running card timer present')
    assert.equal(textOf(runningTimer), '10:00')
    assert.equal(runningTimer.getAttribute('aria-label'), `${labelPrefix} ${start} · 10:00`)
    assert.equal(runningTimer.getAttribute('aria-live'), null, 'the tick is not announced')
    assert.equal(LIVE_REGION_ROLES.includes(runningTimer.getAttribute('role')), false, 'no live-region role')

    await env.advance(1000)
    await env.fireIntervals(1000)
    assert.equal(textOf(runningTimer), '10:01')
    assert.equal(runningTimer.getAttribute('aria-label'), `${labelPrefix} ${start} · 10:01`)
  })
}

test('Working timers share one clock, add no requests, and pause while the window is hidden', async () => {
  const members = [
    workingMember('amber', { last_post_seq: 1, last_post_preview: 'Working on alpha' }),
    workingMember('birch', { last_post_seq: 2, last_post_preview: 'Working on beta' }),
  ]
  const runs = [
    run('amber', { started_at: NOW - 65 }),
    run('birch', { started_at: NOW - 125 }),
  ]
  const { env, pane } = await openSwarm({ members, runs })
  await showTab(pane, 'members', 'en')

  const texts = () => ['amber', 'birch'].map((name) => textOf(timerIn(memberRow(pane, name))))
  assert.deepEqual(texts(), ['01:05', '02:05'])
  assert.equal(clockIntervals(env), 1, 'two timers share one 1 s interval')

  const before = { calls: env.calls.length, renders: null }
  await env.advance(1000)
  await env.fireIntervals(1000)
  assert.deepEqual(texts(), ['01:06', '02:06'])
  assert.equal(env.calls.length, before.calls, 'a clock tick makes no request')

  env.clearCalls()
  await env.advance(1000)
  await env.tick()
  assert.equal(env.calls.length > 0, true, 'a poll ran')
  assert.deepEqual(texts(), ['01:07', '02:07'], 'an unchanged poll still moves the timers')

  await setDocumentHidden(true)
  assert.equal(clockIntervals(env), 0, 'window hidden')
  await env.advance(60_000)
  assert.deepEqual(texts(), ['01:07', '02:07'], 'nothing ran while hidden')
  await setDocumentHidden(false)
  assert.equal(clockIntervals(env), 1)
  assert.deepEqual(texts(), ['02:07', '03:07'], 'recomputed from the timestamps on return')

  // The Running card shares the same clock and shows the same values.
  await showTab(pane, 'overview', 'en')
  assert.equal(clockIntervals(env), 1, 'one shared interval on the Running card')
  assert.deepEqual(
    ['amber', 'birch'].map((name) => textOf(timerIn(runningRowOf(pane, name)))),
    ['02:07', '03:07'],
  )
})
