// Plan thread and task times in the Overview, from the detail answer's `thread_times`:
// moving start plus live running duration, done start-end plus total duration, reopened mark,
// no time without a recorded start, hover/accessibility, shared clock, unchanged poll and both
// languages.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  act,
  cleanup,
  click,
  member,
  openPane,
  setDocumentHidden,
  settle,
  setup,
  textOf,
} from './harness.mjs'

afterEach(cleanup)

/** Live-region roles: a timer carrying one of these would announce its ticks. */
const LIVE_REGION_ROLES = ['alert', 'log', 'marquee', 'status', 'timer']

// 1_800_000_000 is 2027-01-15 05:00:00 in the harness zone (UTC-3).
const START = 1_800_000_000 + 2 * 60 // 05:02:00
const END = START + 28 * 60 // 05:30:00
const NOW = START + 12 * 60 + 4 // 05:14:04, so running 12:04
const DONE_NOW = END + 60 // 05:31:00, same day
const REOPENED_NOW = END + 10 * 60 // 05:40:00, same day

const clockIntervals = (env) => env.liveIntervals().filter((t) => t.ms === 1000).length
const threadCard = (pane, id) => pane.querySelector(`[data-thread-card="${id}"]`)

const plan = (threads = [{ title: 'Build', tasks: [{ title: 'Parser', owner: 'impl-1' }] }]) => ({
  goal: 'Ship checkout',
  threads,
})

const members = (status = 'working') => [
  member('coordinator', { role: 'coordinator', status: 'working' }),
  member('impl-1', {
    status,
    run_state: status === 'working' ? 'running' : 'stopped',
    rule: status === 'working' ? 'run_state == running' : 'done_post',
    last_post_seq: 1,
    last_post_preview: status === 'working' ? 'Working on parser' : '[done] Parser shipped',
  }),
  member('impl-2', {
    status,
    run_state: status === 'working' ? 'running' : 'stopped',
    rule: status === 'working' ? 'run_state == running' : 'done_post',
    last_post_seq: 2,
    last_post_preview: status === 'working' ? 'Working on CLI' : '[done] CLI shipped',
  }),
]

const times = (start, end = null, reopened = false) => ({ start, end, reopened })

const swarm = ({ language = 'en', now = NOW, plan: threadPlan = plan(), thread_times, status = 'working' } = {}) => ({
  id: 'sw1',
  title: 'Ship checkout',
  plan: threadPlan,
  members: members(status),
  posts: [
    { author: 'impl-1', text: status === 'working' ? 'Working on parser' : '[done] Parser shipped' },
    { author: 'impl-2', text: status === 'working' ? 'Working on CLI' : '[done] CLI shipped' },
  ],
  ...(thread_times !== undefined ? { thread_times } : {}),
  language,
  now,
})

async function openOverview(spec) {
  const language = spec.language ?? 'en'
  const now = spec.now ?? NOW
  const env = await setup({
    language,
    now,
    swarms: [swarm({ ...spec, language, now })],
  })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, pane }
}

async function expandCard(card) {
  const toggle = card.querySelector('button[aria-expanded]')
  assert.equal(toggle !== null, true, 'thread card has a disclosure toggle')
  if (toggle.getAttribute('aria-expanded') !== 'true') await click(toggle)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'thread card is expanded')
}

function taskTimeIn(card, title) {
  const titleEl = [...card.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') === title)
  assert.equal(titleEl !== undefined, true, `task "${title}" is rendered in the thread card`)
  return titleEl.parentElement.querySelector('[data-task-times]')
}

const movingTimes = {
  Build: { ...times(START), tasks: { Parser: times(START) } },
}
const doneTimes = {
  Build: { ...times(START, END), tasks: { Parser: times(START, END) } },
}

// -- moving -----------------------------------------------------------------------------------

const MOVING_COPY = {
  en: {
    text: 'start 5:02 AM · running 12:04',
    tick: 'start 5:02 AM · running 12:05',
    running: 'running 12:04',
    runningTick: 'running 12:05',
    aria: 'start Jan 15, 2027, 5:02:00 AM · running 12:04',
    ariaTick: 'start Jan 15, 2027, 5:02:00 AM · running 12:05',
    fullStart: 'Jan 15, 2027, 5:02:00 AM',
  },
  'pt-BR': {
    text: 'início 05:02 · em andamento 12:04',
    tick: 'início 05:02 · em andamento 12:05',
    running: 'em andamento 12:04',
    runningTick: 'em andamento 12:05',
    aria: 'início 15 de jan. de 2027, 05:02:00 · em andamento 12:04',
    ariaTick: 'início 15 de jan. de 2027, 05:02:00 · em andamento 12:05',
    fullStart: '15 de jan. de 2027, 05:02:00',
  },
}

for (const language of ['en', 'pt-BR']) {
  test(`${language}: moving thread and task show start and a live running duration, hover and accessible names carry full times, and both tick on the shared clock`, async () => {
    const copy = MOVING_COPY[language]
    const { env, pane } = await openOverview({ language, now: NOW, thread_times: movingTimes })
    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread card rendered')

    const threadTime = card.querySelector('[data-thread-times]')
    assert.equal(threadTime !== null, true, 'thread time rendered')
    assert.equal(textOf(threadTime), copy.text)

    const threadStart = threadTime.querySelector('time')
    assert.equal(threadStart !== null, true, 'thread start is a <time> element')
    assert.equal(threadStart.getAttribute('datetime'), '2027-01-15T08:02:00.000Z')
    assert.equal(threadStart.getAttribute('title'), copy.fullStart)
    assert.equal(threadStart.getAttribute('aria-label'), copy.fullStart)

    const threadLive = threadTime.querySelector('[data-live-timer]')
    assert.equal(threadLive !== null, true, 'moving thread mounts a live timer')
    assert.equal(textOf(threadLive), copy.running)
    assert.equal(threadLive.getAttribute('aria-label'), copy.aria)
    assert.equal(threadLive.getAttribute('aria-live'), null, 'the tick is not announced')
    assert.equal(LIVE_REGION_ROLES.includes(threadLive.getAttribute('role')), false, 'no live-region role')
    assert.equal(clockIntervals(env), 1, 'one shared visible clock interval')

    await expandCard(card)
    const taskTime = taskTimeIn(card, 'Parser')
    assert.equal(taskTime !== null, true, 'moving task time rendered')
    assert.equal(textOf(taskTime), copy.text)
    assert.equal(taskTime.querySelector('time').getAttribute('title'), copy.fullStart)
    assert.equal(taskTime.querySelector('[data-live-timer]').getAttribute('aria-label'), copy.aria)
    assert.equal(clockIntervals(env), 1, 'thread and task share one clock interval')

    const calls = env.calls.length
    await env.advance(1000)
    await env.fireIntervals(1000)
    assert.equal(textOf(pane.querySelector('[data-thread-card="thread-0"] [data-thread-times]')), copy.tick)
    assert.equal(textOf(taskTimeIn(pane.querySelector('[data-thread-card="thread-0"]'), 'Parser')), copy.tick)
    const liveAfter = pane.querySelector('[data-thread-card="thread-0"] [data-thread-times] [data-live-timer]')
    assert.equal(textOf(liveAfter), copy.runningTick)
    assert.equal(liveAfter.getAttribute('aria-label'), copy.ariaTick)
    assert.equal(env.calls.length, calls, 'a clock tick makes no request')
  })
}

// -- done -------------------------------------------------------------------------------------

const DONE_COPY = {
  en: {
    text: '5:02 AM–5:30 AM · 28 min 00 s',
    fullStart: 'Jan 15, 2027, 5:02:00 AM',
    fullEnd: 'Jan 15, 2027, 5:30:00 AM',
  },
  'pt-BR': {
    text: '05:02–05:30 · 28 min 00 s',
    fullStart: '15 de jan. de 2027, 05:02:00',
    fullEnd: '15 de jan. de 2027, 05:30:00',
  },
}

for (const language of ['en', 'pt-BR']) {
  test(`${language}: done thread and task show start-end and total duration with full-timestamp hover and no live timer`, async () => {
    const copy = DONE_COPY[language]
    const { env, pane } = await openOverview({
      language,
      now: DONE_NOW,
      status: 'done',
      thread_times: doneTimes,
    })
    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread card rendered')

    const threadTime = card.querySelector('[data-thread-times]')
    assert.equal(threadTime !== null, true, 'thread time rendered')
    assert.equal(textOf(threadTime), copy.text)
    const threadTimes = [...threadTime.querySelectorAll('time')]
    assert.deepEqual(
      threadTimes.map((el) => el.getAttribute('title')),
      [copy.fullStart, copy.fullEnd],
      'hover shows full start and end with seconds',
    )
    assert.deepEqual(
      threadTimes.map((el) => el.getAttribute('aria-label')),
      [copy.fullStart, copy.fullEnd],
      'accessible names carry full start and end',
    )
    assert.deepEqual(
      threadTimes.map((el) => el.getAttribute('datetime')),
      ['2027-01-15T08:02:00.000Z', '2027-01-15T08:30:00.000Z'],
    )
    assert.equal(absent(threadTime, '[data-live-timer]'), true, 'done thread has no live timer')
    assert.equal(clockIntervals(env), 0, 'no clock interval for static times')

    await expandCard(card)
    const taskTime = taskTimeIn(card, 'Parser')
    assert.equal(taskTime !== null, true, 'done task time rendered')
    assert.equal(textOf(taskTime), copy.text)
    assert.deepEqual(
      [...taskTime.querySelectorAll('time')].map((el) => el.getAttribute('title')),
      [copy.fullStart, copy.fullEnd],
    )
    assert.equal(absent(taskTime, '[data-live-timer]'), true, 'done task has no live timer')
    assert.equal(clockIntervals(env), 0)
  })
}

// -- reopened ---------------------------------------------------------------------------------

const REOPENED_COPY = {
  en: { text: '5:02 AM–5:30 AM · 28 min 00 s · reopened', mark: 'reopened' },
  'pt-BR': { text: '05:02–05:30 · 28 min 00 s · reaberta', mark: 'reaberta' },
}

for (const language of ['en', 'pt-BR']) {
  test(`${language}: reopened thread and task keep their first start and last end, carry a reopened mark, and show no live timer`, async () => {
    const copy = REOPENED_COPY[language]
    const reopened = {
      Build: { ...times(START, END, true), tasks: { Parser: times(START, END, true) } },
    }
    // A reopened thread is moving again; its last end is still shown instead of a live timer.
    const { env, pane } = await openOverview({
      language,
      now: REOPENED_NOW,
      status: 'working',
      thread_times: reopened,
    })
    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread card rendered')
    assert.equal(card.querySelector('[data-thread-state="moving"]') !== null, true, 'reopened thread is moving')

    const threadTime = card.querySelector('[data-thread-times]')
    assert.equal(threadTime !== null, true, 'reopened thread time rendered')
    assert.equal(textOf(threadTime), copy.text)
    const threadMark = threadTime.querySelector('[data-reopened-mark]')
    assert.equal(threadMark !== null, true, 'thread reopened mark rendered')
    assert.equal(textOf(threadMark), copy.mark)
    assert.equal(absent(threadTime, '[data-live-timer]'), true, 'reopened thread with an end has no live timer')
    assert.equal(clockIntervals(env), 0)

    await expandCard(card)
    const taskTime = taskTimeIn(card, 'Parser')
    assert.equal(taskTime !== null, true, 'reopened task time rendered')
    assert.equal(textOf(taskTime), copy.text)
    assert.equal(textOf(taskTime.querySelector('[data-reopened-mark]')), copy.mark)
    assert.equal(absent(taskTime, '[data-live-timer]'), true, 'reopened task has no live timer')
  })
}

// -- no data ----------------------------------------------------------------------------------

for (const language of ['en', 'pt-BR']) {
  test(`${language}: a null thread entry shows no time on the thread or its tasks`, async () => {
    const { pane } = await openOverview({ language, thread_times: { Build: null } })
    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread card rendered')
    assert.equal(absent(card, '[data-thread-times]'), true, 'null thread entry renders no thread time')
    await expandCard(card)
    assert.equal(absent(card, '[data-task-times]'), true, 'null thread entry renders no task time')
  })

  test(`${language}: a detail answer without thread_times shows no time`, async () => {
    const { pane } = await openOverview({ language })
    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread card rendered')
    assert.equal(absent(card, '[data-thread-times]'), true, 'missing field renders no thread time')
    await expandCard(card)
    assert.equal(absent(card, '[data-task-times]'), true, 'missing field renders no task time')
  })
}

test('no time for a missing identity, a null task entry, or a thread whose start is null while a task has times', async () => {
  const missingIdentity = await openOverview({ thread_times: { Other: { ...times(START), tasks: {} } } })
  let card = threadCard(missingIdentity.pane, 'thread-0')
  assert.equal(absent(card, '[data-thread-times]'), true, 'missing thread identity renders nothing')
  await expandCard(card)
  assert.equal(absent(card, '[data-task-times]'), true, 'missing thread identity hides task times')
  await cleanup()

  const nullTask = await openOverview({
    thread_times: { Build: { ...times(START), tasks: { Parser: null } } },
  })
  card = threadCard(nullTask.pane, 'thread-0')
  assert.equal(textOf(card.querySelector('[data-thread-times]')), 'start 5:02 AM · running 12:04')
  await expandCard(card)
  assert.equal(absent(card, '[data-task-times]'), true, 'null task entry renders no task time')
  await cleanup()

  const nullThreadStart = await openOverview({
    thread_times: { Build: { ...times(null), tasks: { Parser: times(START) } } },
  })
  card = threadCard(nullThreadStart.pane, 'thread-0')
  assert.equal(absent(card, '[data-thread-times]'), true, 'thread with no recorded start shows nothing')
  await expandCard(card)
  const taskTime = taskTimeIn(card, 'Parser')
  assert.equal(taskTime !== null, true, 'task time still shows when only the thread start is null')
  assert.equal(textOf(taskTime), 'start 5:02 AM · running 12:04')
})

// -- live tick, hidden pause, unchanged poll --------------------------------------------------

test('the live duration ticks on the shared clock, pauses while hidden, catches up on return, and makes no request', async () => {
  const { env, pane } = await openOverview({ thread_times: movingTimes })
  const timeText = () => textOf(pane.querySelector('[data-thread-card="thread-0"] [data-thread-times]'))
  assert.equal(timeText(), 'start 5:02 AM · running 12:04')
  assert.equal(clockIntervals(env), 1)

  const calls = env.calls.length
  await env.advance(7000)
  await env.fireIntervals(1000)
  assert.equal(timeText(), 'start 5:02 AM · running 12:11')
  assert.equal(env.calls.length, calls, 'the tick makes no request')

  await setDocumentHidden(true)
  assert.equal(clockIntervals(env), 0, 'hidden stops the shared clock')
  await env.advance(30_000)
  assert.equal(timeText(), 'start 5:02 AM · running 12:11', 'nothing runs while hidden')
  await setDocumentHidden(false)
  assert.equal(clockIntervals(env), 1, 'shown again restarts the shared clock')
  assert.equal(timeText(), 'start 5:02 AM · running 12:41', 'catches up from the timestamp on return')
})

test('an unchanged detail poll keeps the thread times and the shared clock keeps ticking', async () => {
  const env = await setup({ now: NOW, swarms: [swarm({ thread_times: movingTimes })] })
  const answers = []
  const original = env.backend.handle.bind(env.backend)
  env.backend.handle = async (requestPath, opts) => {
    const answer = await original(requestPath, opts)
    if (requestPath.startsWith('/swarms/sw1')) answers.push(answer)
    return answer
  }
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  answers.length = 0

  const card = threadCard(pane, 'thread-0')
  assert.equal(textOf(card.querySelector('[data-thread-times]')), 'start 5:02 AM · running 12:04')
  const poll = env.liveIntervals().find((t) => t.ms === 1500)
  assert.equal(poll !== undefined, true, 'the polling interval is live')

  await env.advance(5000)
  await act(async () => {
    await poll.fn()
  })
  await settle()
  assert.equal(
    answers.some((answer) => answer.unchanged === true),
    true,
    'the detail poll answered unchanged',
  )
  const unchanged = answers.find((answer) => answer.unchanged === true)
  assert.equal('thread_times' in unchanged, false, 'the unchanged answer omits thread_times')
  assert.equal(
    textOf(threadCard(pane, 'thread-0').querySelector('[data-thread-times]')),
    'start 5:02 AM · running 12:04',
    'an unchanged poll keeps the times',
  )
  assert.equal(
    threadCard(pane, 'thread-0').querySelector('[data-thread-times]') !== null,
    true,
    'the time element still renders',
  )

  await env.fireIntervals(1000)
  assert.equal(
    textOf(threadCard(pane, 'thread-0').querySelector('[data-thread-times]')),
    'start 5:02 AM · running 12:09',
    'the shared clock still advances the running time',
  )
})

test('a delta poll replaces moving times with done times and stops the live timer', async () => {
  const env = await setup({ now: NOW, swarms: [swarm({ thread_times: movingTimes })] })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  assert.equal(clockIntervals(env), 1, 'moving times mount the live clock')

  const liveSwarm = env.backend.swarm('sw1')
  liveSwarm.thread_times = doneTimes
  liveSwarm.rev += 1
  await env.tick()
  assert.equal(
    textOf(threadCard(pane, 'thread-0').querySelector('[data-thread-times]')),
    '5:02 AM–5:30 AM · 28 min 00 s',
    'the delta answer updates the thread times to done',
  )
  assert.equal(clockIntervals(env), 0, 'done times stop the live clock')
})

// -- identity lookup --------------------------------------------------------------------------

test('times are looked up by thread and task identity (id else title), not by map or Plan position', async () => {
  const planWithIds = {
    goal: 'Ship checkout',
    threads: [
      {
        id: 'build',
        title: 'Build pipeline',
        tasks: [
          { id: 'parser', title: 'Parser core', owner: 'impl-1' },
          { title: 'CLI', owner: 'impl-2' },
        ],
      },
      { title: 'Docs', tasks: [{ title: 'README', owner: 'impl-1' }] },
    ],
  }
  const lookup = {
    // Map order reversed against the Plan order, and ids differ from titles.
    Docs: { ...times(START + 180), tasks: { README: times(START + 180) } },
    build: {
      ...times(START),
      tasks: { CLI: times(START + 120), parser: times(START + 60) },
    },
  }
  const { pane } = await openOverview({ now: START + 300, plan: planWithIds, thread_times: lookup })

  const card0 = threadCard(pane, 'thread-0')
  const card1 = threadCard(pane, 'thread-1')
  assert.equal(textOf(card0.querySelector('[data-thread-times]')), 'start 5:02 AM · running 05:00')
  assert.equal(textOf(card1.querySelector('[data-thread-times]')), 'start 5:05 AM · running 02:00')

  await expandCard(card0)
  await expandCard(card1)
  assert.equal(textOf(taskTimeIn(card0, 'Parser core')), 'start 5:03 AM · running 04:00')
  assert.equal(textOf(taskTimeIn(card0, 'CLI')), 'start 5:04 AM · running 03:00')
  assert.equal(textOf(taskTimeIn(card1, 'README')), 'start 5:05 AM · running 02:00')
})
