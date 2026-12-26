// A live timer with an accessible name exposes it on an element that may carry a name: a
// role that allows one and announces nothing on change, never a role-less span. Each caller
// that gives a name is read here as strings (role, name, live attributes), in both languages.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { WALL_START_SECONDS, button, cleanup, click, member, memberRow, openPane, run, setup, textOf } from './harness.mjs'
import { openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

/** Live-region roles: a timer carrying one of these would announce its ticks. */
const LIVE_REGION_ROLES = ['alert', 'log', 'marquee', 'status', 'timer']
/** The role a named timer takes: it allows a name from its author and is not a live region. */
const NAMED_TIMER_ROLE = 'img'

/** What assistive technology is told about one timer, as plain strings. */
const exposed = (timer) =>
  timer
    ? { role: timer.getAttribute('role'), name: timer.getAttribute('aria-label'), live: timer.getAttribute('aria-live') }
    : 'missing'

/** Assert every reading of `timers` (`{ where: [exposed(timer), name] }`) at once, so each caller
 *  shows its own result when one fails. */
function assertNamed(timers) {
  const seen = {}
  const want = {}
  for (const [where, [reading, name]] of Object.entries(timers)) {
    seen[where] = reading
    want[where] = { role: NAMED_TIMER_ROLE, name, live: null }
  }
  assert.deepEqual(seen, want, 'each name on a naming, non-live role')
  for (const [where, s] of Object.entries(seen)) {
    assert.equal(LIVE_REGION_ROLES.includes(s.role), false, `${where}: not a live region`)
  }
}

async function second(env, ms = 1000) {
  await env.advance(ms)
  await env.fireIntervals(1000)
}

// -- Swarm list -------------------------------------------------------------------------------

const CREATED = 1_800_000_000
const LIST_COPY = {
  en: {
    text: 'active 02:05',
    name: 'started Jan 15, 2027, 5:00:00 AM, active for 02:05',
    tick: 'started Jan 15, 2027, 5:00:00 AM, active for 02:06',
  },
  'pt-BR': {
    text: 'ativo 02:05',
    name: 'iniciado em 15 de jan. de 2027, 05:00:00, ativo há 02:05',
    tick: 'iniciado em 15 de jan. de 2027, 05:00:00, ativo há 02:06',
  },
}

for (const language of ['en', 'pt-BR']) {
  test(`${language}: the Swarm list timer carries its full name on a naming role, and only the timer changes on a tick`, async () => {
    const c = LIST_COPY[language]
    const env = await setup({
      language,
      now: CREATED + 125,
      swarms: [{ id: 'sw1', title: 'Checkout refactor', members: [member('impl-1')] }],
    })
    Object.assign(env.backend.swarm('sw1'), { created_at: CREATED })
    const pane = await openPane(env)
    const row = pane.querySelector('[data-swarm-row="sw1"]')
    const timer = row.querySelector('[data-live-timer]')
    assertNamed({ [`${language} Swarm list`]: [exposed(timer), c.name] })
    assert.equal(textOf(timer), c.text, 'visible text unchanged')

    const changed = []
    const seen = new row.ownerDocument.defaultView.MutationObserver((records) => changed.push(...records))
    seen.observe(row, { subtree: true, childList: true, characterData: true, attributes: true })
    await second(env)
    changed.push(...seen.takeRecords())
    seen.disconnect()
    assert.equal(timer.getAttribute('aria-label'), c.tick, 'the name follows the tick')
    assert.equal(changed.length > 0, true, 'the tick was observed')
    assert.equal(
      changed.every((m) => timer.contains(m.target)),
      true,
      'a tick rewrites only the timer and its text',
    )
    assert.deepEqual(
      [...new Set(changed.filter((m) => m.type === 'attributes').map((m) => m.attributeName))],
      ['aria-label'],
      'a tick changes no attribute but the name',
    )
  })
}

// -- Overview thread and task clocks ----------------------------------------------------------

const START = 1_800_000_000 + 2 * 60
const OVERVIEW_NOW = START + 12 * 60 + 4
const OVERVIEW_COPY = {
  en: {
    name: 'start Jan 15, 2027, 5:02:00 AM · running 12:04',
    tick: 'start Jan 15, 2027, 5:02:00 AM · running 12:05',
  },
  'pt-BR': {
    name: 'início 15 de jan. de 2027, 05:02:00 · em andamento 12:04',
    tick: 'início 15 de jan. de 2027, 05:02:00 · em andamento 12:05',
  },
}

const working = (name, seq) =>
  member(name, { status: 'working', run_state: 'running', rule: 'run_state == running', last_post_seq: seq, last_post_preview: 'Working' })

for (const language of ['en', 'pt-BR']) {
  test(`${language}: the Overview thread and task clocks carry their full names on a naming role`, async () => {
    const c = OVERVIEW_COPY[language]
    const moving = { start: START, end: null, reopened: false }
    const env = await setup({
      language,
      now: OVERVIEW_NOW,
      swarms: [
        {
          id: 'sw1',
          title: 'Ship checkout',
          plan: { goal: 'Ship checkout', threads: [{ title: 'Build', tasks: [{ title: 'Parser', owner: 'impl-1' }] }] },
          members: [member('coordinator', { role: 'coordinator', status: 'working' }), working('impl-1', 1)],
          posts: [{ author: 'impl-1', text: 'Working' }],
          thread_times: { Build: { ...moving, tasks: { Parser: moving } } },
        },
      ],
    })
    const pane = await openPane(env)
    await click(pane.querySelector('[data-swarm-row="sw1"]'))
    await env.tick()
    const clocks = () => {
      const card = pane.querySelector('[data-thread-card="thread-0"]')
      return {
        thread: exposed(card.querySelector('[data-thread-times] [data-live-timer]')),
        task: exposed(card.querySelector('[data-task-times] [data-live-timer]')),
      }
    }
    const toggle = pane.querySelector('[data-thread-card="thread-0"] button[aria-expanded]')
    if (toggle.getAttribute('aria-expanded') !== 'true') await click(toggle)
    const before = clocks()
    assertNamed({
      [`${language} thread clock`]: [before.thread, c.name],
      [`${language} task clock`]: [before.task, c.name],
    })

    await second(env)
    const after = clocks()
    assertNamed({
      [`${language} thread clock after a tick`]: [after.thread, c.tick],
      [`${language} task clock after a tick`]: [after.task, c.tick],
    })
  })
}

// -- Overview and Members Run timers ----------------------------------------------------------

const RUN_COPY = {
  en: { prefix: 'Working since', start: 'Jan 15, 2027, 5:00:01 AM', members: 'Members', overview: 'Overview' },
  'pt-BR': { prefix: 'Trabalhando desde', start: '15 de jan. de 2027, 05:00:01', members: 'Membros', overview: 'Visão geral' },
}

for (const language of ['en', 'pt-BR']) {
  test(`${language}: the Overview and Members Run timers carry their full names on a naming role`, async () => {
    const c = RUN_COPY[language]
    const env = await setup({
      language,
      swarms: [
        {
          id: 'sw1',
          title: 'Ship',
          members: [member('impl-1', { role: 'worker', status: 'working', last_post_seq: 1, last_post_preview: 'Working on it' })],
          runs: [run('impl-1', { started_at: 1_800_000_001 })],
          plan: { threads: [{ title: 'Work', tasks: [{ title: 'Do the work', owner: 'impl-1' }] }] },
        },
      ],
    })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()

    const runningTimer = () =>
      [...pane.querySelectorAll('[data-running-row]')]
        .find((row) => row.querySelector('[data-owner-chip="impl-1"]'))
        ?.querySelector('[data-run-timer]') ?? null
    const overviewRun = exposed(runningTimer())

    await click(button(pane, c.members))
    const membersTimer = memberRow(pane, 'impl-1').querySelector('[data-run-timer]')
    assertNamed({
      [`${language} Overview Run timer`]: [overviewRun, `${c.prefix} ${c.start} · 09:59`],
      [`${language} Members Run timer`]: [exposed(membersTimer), `${c.prefix} ${c.start} · 09:59`],
    })
    assert.equal(textOf(membersTimer), '09:59', 'visible text unchanged')

    await second(env)
    const membersTick = exposed(membersTimer)
    await click(button(pane, c.overview))
    assertNamed({
      [`${language} Members Run timer after a tick`]: [membersTick, `${c.prefix} ${c.start} · 10:00`],
      [`${language} Overview Run timer after a tick`]: [exposed(runningTimer()), `${c.prefix} ${c.start} · 10:00`],
    })
  })
}

// -- A timer without a name -------------------------------------------------------------------

for (const [language, expected] of [
  ['en', 'Last active 3 min ago'],
  ['pt-BR', 'Última atividade há 3 min'],
]) {
  test(`${language}: the last-activity text has no name and stays a plain span`, async () => {
    const { pane } = await openRouteMembers({
      language,
      swarm: {
        members: [member('coordinator', { role: 'coordinator' }), member('coder')],
        runs: [run('coder', { last_activity_at: WALL_START_SECONDS - 180 })],
      },
    })
    const activity = memberRow(pane, 'coder').querySelector('[data-member-activity]')
    assert.equal(activity !== null, true, 'last-activity text present')
    assert.deepEqual(
      [activity.tagName, textOf(activity), activity.getAttribute('role'), activity.getAttribute('aria-label'), activity.getAttribute('aria-live')],
      ['SPAN', expected, null, null, null],
    )
  })
}
