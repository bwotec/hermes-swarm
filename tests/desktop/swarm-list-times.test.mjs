// Swarms list rows show start, end and total duration from created_at/closed_at, and active
// rows show a live "active" duration on the shared visible clock (never updated_at).
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, cleanup, member, openPane, setDocumentHidden, settle, setup, textOf } from './harness.mjs'

afterEach(cleanup)

// 1_800_000_000 is 2027-01-15 05:00:00 in the harness zone (UTC-3).
const CREATED = 1_800_000_000
const CLOSED = CREATED + 47 * 60 // 05:47:00
const NOW = CREATED + 125 // 05:02:05, so an active Swarm started 02:05 ago
const TWO_DAYS_LATER = CREATED + 2 * 86_400
const STALE_UPDATED = CREATED + 2 * 86_400

const rowOf = (pane, id) => pane.querySelector(`[data-swarm-row="${id}"]`)
const timesOf = (pane, id) => textOf(rowOf(pane, id)?.querySelector('[data-row-times]'))
const clockIntervals = (env) => env.liveIntervals().filter((t) => t.ms === 1000).length

/** Open the pane on the list with per-Swarm timestamps set before the first fetch. */
async function openList({ language = 'en', now = NOW, swarms, times = {} } = {}) {
  const env = await setup({ language, now, swarms })
  for (const [id, stamps] of Object.entries(times)) {
    Object.assign(env.backend.swarm(id), stamps)
  }
  const pane = await openPane(env)
  return { env, pane }
}

const activeSpec = (id, title = 'Checkout refactor') => ({
  id,
  title,
  members: [member('impl-1'), member('impl-2')],
})

const closedSpec = (id, state = 'closed', title = 'Catalog migration') => ({
  id,
  title,
  state,
  members: [member('impl-1', { run_state: 'stopped', status: 'done' })],
})

/** One second of wall time and one shared-clock tick. */
async function second(env, ms = 1000) {
  await env.advance(ms)
  await env.fireIntervals(1000)
}

test('closed and abandoned rows show start, end and total from created_at and closed_at, never updated_at (en, pt-BR)', async () => {
  const expected = {
    en: '5:00 AM–5:47 AM · 47 min 00 s',
    'pt-BR': '05:00–05:47 · 47 min 00 s',
  }
  const hover = {
    en: ['Jan 15, 2027, 5:00:00 AM', 'Jan 15, 2027, 5:47:00 AM'],
    'pt-BR': ['15 de jan. de 2027, 05:00:00', '15 de jan. de 2027, 05:47:00'],
  }
  for (const language of ['en', 'pt-BR']) {
    const { pane } = await openList({
      language,
      swarms: [closedSpec('sw-closed'), closedSpec('sw-abandoned', 'abandoned', 'Old spike')],
      times: {
        'sw-closed': { created_at: CREATED, closed_at: CLOSED, updated_at: STALE_UPDATED },
        'sw-abandoned': { created_at: CREATED, closed_at: CLOSED, updated_at: STALE_UPDATED },
      },
    })
    for (const id of ['sw-closed', 'sw-abandoned']) {
      assert.equal(timesOf(pane, id), expected[language], `${language} ${id}: start–end · total`)
      const row = rowOf(pane, id)
      assert.equal(absent(row, '[data-live-timer]'), true, `${language} ${id}: no live timer on an ended Swarm`)
      const times = [...row.querySelectorAll('[data-row-times] time')]
      assert.equal(times.length, 2, `${language} ${id}: start and end are time elements`)
      assert.deepEqual(
        times.map((el) => el.getAttribute('title')),
        hover[language],
        `${language} ${id}: hover shows full timestamps with seconds`,
      )
      assert.deepEqual(
        times.map((el) => el.getAttribute('datetime')),
        ['2027-01-15T08:00:00.000Z', '2027-01-15T08:47:00.000Z'],
        `${language} ${id}: machine dates name created_at and closed_at`,
      )
      const staleDate = language === 'en' ? '1/17/27' : '17/01/2027'
      assert.equal(textOf(row).includes(staleDate), false, `${language} ${id}: updated_at is never shown`)
    }
    await cleanup()
  }
})

test('times from another day include the date for closed and active rows (en, pt-BR)', async () => {
  const cases = {
    en: {
      closed: '1/15/27, 5:00 AM–1/15/27, 5:47 AM · 47 min 00 s',
      active: 'started 1/15/27, 5:00 AM · active 48 h 02 min',
    },
    'pt-BR': {
      closed: '15/01/2027, 05:00–15/01/2027, 05:47 · 47 min 00 s',
      active: 'iniciado 15/01/2027, 05:00 · ativo 48 h 02 min',
    },
  }
  const activeNow = TWO_DAYS_LATER + 125
  for (const language of ['en', 'pt-BR']) {
    const { pane } = await openList({
      language,
      now: activeNow,
      swarms: [closedSpec('sw-closed'), activeSpec('sw-active')],
      times: {
        'sw-closed': { created_at: CREATED, closed_at: CLOSED, updated_at: STALE_UPDATED },
        'sw-active': { created_at: CREATED, updated_at: STALE_UPDATED },
      },
    })
    assert.equal(timesOf(pane, 'sw-closed'), cases[language].closed)
    assert.equal(timesOf(pane, 'sw-active'), cases[language].active)
    const start = rowOf(pane, 'sw-active').querySelector('[data-row-times] time')
    assert.equal(
      start.getAttribute('title'),
      language === 'en' ? 'Jan 15, 2027, 5:00:00 AM' : '15 de jan. de 2027, 05:00:00',
      `${language}: active start hover keeps the full timestamp with seconds`,
    )
    await cleanup()
  }
})

test('active rows show started and a live active duration on the shared clock; the running badge stays (en, pt-BR)', async () => {
  const cases = {
    en: {
      start: '5:00 AM',
      started: 'started',
      active: 'active 02:05',
      active7: 'active 02:07',
      activeHour: 'active 1 h 02 min',
      badge: '2 running',
      aria: 'started Jan 15, 2027, 5:00:00 AM, active for 02:05',
      aria7: 'started Jan 15, 2027, 5:00:00 AM, active for 02:07',
      title: 'Jan 15, 2027, 5:00:00 AM',
    },
    'pt-BR': {
      start: '05:00',
      started: 'iniciado',
      active: 'ativo 02:05',
      active7: 'ativo 02:07',
      activeHour: 'ativo 1 h 02 min',
      badge: '2 em execução',
      aria: 'iniciado em 15 de jan. de 2027, 05:00:00, ativo há 02:05',
      aria7: 'iniciado em 15 de jan. de 2027, 05:00:00, ativo há 02:07',
      title: '15 de jan. de 2027, 05:00:00',
    },
  }
  for (const language of ['en', 'pt-BR']) {
    const c = cases[language]
    const { env, pane } = await openList({
      language,
      swarms: [activeSpec('sw1')],
      times: { sw1: { created_at: CREATED, updated_at: STALE_UPDATED } },
    })
    assert.equal(timesOf(pane, 'sw1'), `${c.started} ${c.start} · ${c.active}`)
    const row = rowOf(pane, 'sw1')
    const timer = row.querySelector('[data-live-timer]')
    assert.equal(timer !== null, true, `${language}: active row mounts a live timer`)
    assert.equal(textOf(timer), c.active)
    assert.equal(timer.getAttribute('aria-label'), c.aria, `${language}: accessible name carries full start and duration`)
    assert.equal(timer.getAttribute('aria-live'), null, `${language}: timer has no live region`)
    assert.equal(row.querySelector('[data-row-times] time').getAttribute('title'), c.title)
    assert.equal(textOf(row.querySelector('[data-row-state]')), c.badge, `${language}: running badge unchanged`)
    assert.equal(clockIntervals(env), 1, `${language}: one shared 1 s clock`)

    const calls = env.calls.length
    await second(env, 2000)
    assert.equal(timesOf(pane, 'sw1'), `${c.started} ${c.start} · ${c.active7}`)
    assert.equal(timer.getAttribute('aria-label'), c.aria7)
    assert.equal(env.calls.length, calls, `${language}: a clock tick makes no request`)

    await second(env, 3600 * 1000)
    assert.equal(timesOf(pane, 'sw1'), `${c.started} ${c.start} · ${c.activeHour}`)
    await cleanup()
  }
})

test('several active rows share one 1 s clock, ended rows mount none, and hiding stops it then catches up', async () => {
  const { env, pane } = await openList({
    swarms: [activeSpec('sw-a', 'First'), activeSpec('sw-b', 'Second'), closedSpec('sw-closed')],
    times: {
      'sw-a': { created_at: CREATED },
      'sw-b': { created_at: CREATED },
      'sw-closed': { created_at: CREATED, closed_at: CLOSED },
    },
  })
  assert.equal(clockIntervals(env), 1, 'two active rows share one clock interval')
  assert.equal(absent(rowOf(pane, 'sw-closed'), '[data-live-timer]'), true, 'closed row mounts no timer')
  assert.equal(timesOf(pane, 'sw-a').endsWith('active 02:05'), true)
  assert.equal(timesOf(pane, 'sw-b').endsWith('active 02:05'), true)

  await second(env, 10_000)
  assert.equal(timesOf(pane, 'sw-a').endsWith('active 02:15'), true)
  assert.equal(timesOf(pane, 'sw-b').endsWith('active 02:15'), true)

  await setDocumentHidden(true)
  assert.equal(clockIntervals(env), 0, 'window hidden stops the timer clock')
  await env.advance(30_000)
  assert.equal(timesOf(pane, 'sw-a').endsWith('active 02:15'), true, 'nothing runs while hidden')
  await setDocumentHidden(false)
  assert.equal(clockIntervals(env), 1, 'shown again restarts the shared clock')
  assert.equal(timesOf(pane, 'sw-a').endsWith('active 02:45'), true, 'catches up from the timestamp on return')
  assert.equal(timesOf(pane, 'sw-b').endsWith('active 02:45'), true)
})

test('an unchanged list poll does not re-render the list; the shared clock still advances the timer', async () => {
  const env = await setup({ now: NOW, swarms: [activeSpec('sw1')] })
  Object.assign(env.backend.swarm('sw1'), { created_at: CREATED, updated_at: STALE_UPDATED })
  const answers = []
  const original = env.backend.handle.bind(env.backend)
  env.backend.handle = async (requestPath, opts) => {
    const answer = await original(requestPath, opts)
    if (requestPath === '/swarms' || requestPath.startsWith('/swarms?')) answers.push(answer)
    return answer
  }
  const pane = await openPane(env)
  answers.length = 0

  const row = rowOf(pane, 'sw1')
  assert.equal(timesOf(pane, 'sw1'), 'started 5:00 AM · active 02:05', 'initial timer from the harness clock')
  const poll = env.liveIntervals().find((t) => t.ms === 1500)
  assert.equal(poll !== undefined, true, 'the polling interval is live')

  await env.advance(5000)
  const callsBeforePoll = env.calls.length
  await act(async () => {
    await poll.fn()
  })
  await settle()
  assert.equal(answers.length >= 1, true, 'the list poll ran')
  assert.equal(answers.at(-1).unchanged, true, 'the list poll answered unchanged')
  assert.equal(env.calls.length, callsBeforePoll + 1, 'only the poll request went out')
  assert.equal(timesOf(pane, 'sw1'), 'started 5:00 AM · active 02:05', 'an unchanged poll does not re-render the row')
  assert.equal(rowOf(pane, 'sw1') === row, true, 'the row DOM node survives the poll')

  const callsBeforeTick = env.calls.length
  await env.fireIntervals(1000)
  assert.equal(timesOf(pane, 'sw1'), 'started 5:00 AM · active 02:10', 'the shared clock advances the timer')
  assert.equal(env.calls.length, callsBeforeTick, 'the clock tick makes no request')
  assert.equal(rowOf(pane, 'sw1') === row, true, 'the row DOM node survives the clock tick')
})
