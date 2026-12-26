// The Overview's thread and task clock follows the state shown beside it: without a recorded end
// it reads "running" only while that state is Moving, and any other state shows neutral elapsed
// wording, still live on the shared clock. Under a Member filter a thread card's clock is marked as
// the whole thread's time, because the state and count beside it are the filtered Member's.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

/** Live-region roles: a timer carrying one of these would announce its ticks. */
const LIVE_REGION_ROLES = ['alert', 'log', 'marquee', 'status', 'timer']

// 1_800_000_000 is 2027-01-15 05:00:00 in the harness zone (UTC-3).
const START = 1_800_000_000 + 2 * 60 // 05:02:00
const END = START + 28 * 60 // 05:30:00
const NOW = START + 12 * 60 + 4 // 05:14:04, so 12:04 since the start

const clockIntervals = (env) => env.liveIntervals().filter((t) => t.ms === 1000).length
const threadCard = (pane, id) => pane.querySelector(`[data-thread-card="${id}"]`)
const times = (start, end = null, reopened = false) => ({ start, end, reopened })

const COPY = {
  en: {
    running: 'start 5:02 AM · running 12:04',
    runningAria: 'start Jan 15, 2027, 5:02:00 AM · running 12:04',
    elapsed: 'start 5:02 AM · 12:04 elapsed',
    elapsedTick: 'start 5:02 AM · 12:05 elapsed',
    elapsedLive: '12:04 elapsed',
    elapsedAria: 'start Jan 15, 2027, 5:02:00 AM · 12:04 elapsed',
    elapsedAriaTick: 'start Jan 15, 2027, 5:02:00 AM · 12:05 elapsed',
    ended: '5:02 AM–5:30 AM · 28 min 00 s',
    whole: 'whole thread',
    runningWord: /running/,
  },
  'pt-BR': {
    running: 'início 05:02 · em andamento 12:04',
    runningAria: 'início 15 de jan. de 2027, 05:02:00 · em andamento 12:04',
    elapsed: 'início 05:02 · 12:04 decorridos',
    elapsedTick: 'início 05:02 · 12:05 decorridos',
    elapsedLive: '12:04 decorridos',
    elapsedAria: 'início 15 de jan. de 2027, 05:02:00 · 12:04 decorridos',
    elapsedAriaTick: 'início 15 de jan. de 2027, 05:02:00 · 12:05 decorridos',
    ended: '05:02–05:30 · 28 min 00 s',
    whole: 'frente inteira',
    runningWord: /em andamento/,
  },
}

const worker = (name, status) =>
  member(name, {
    status,
    run_state: status === 'working' || status === 'needs_attention' ? 'running' : 'stopped',
    rule: status === 'working' ? 'run_state == running' : status === 'done' ? 'done_post' : 'idle',
    last_post_seq: 1,
    last_post_preview: status === 'done' ? '[done] shipped' : 'Working',
  })

async function openOverview({ language, plan, roster, thread_times, now = NOW }) {
  const env = await setup({
    language,
    now,
    swarms: [
      {
        id: 'sw1',
        title: 'Ship checkout',
        plan: { goal: 'Ship checkout', threads: plan },
        members: [member('coordinator', { role: 'coordinator', status: 'working' }), ...roster],
        posts: roster.map((row) => ({ author: row.name, text: row.last_post_preview })),
        thread_times,
        language,
        now,
      },
    ],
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

const oneTask = (owner) => [{ title: 'Build', tasks: [{ title: 'Parser', owner }] }]
const openTimes = { Build: { ...times(START), tasks: { Parser: times(START) } } }

// -- Stopped thread: neutral elapsed wording, still live --------------------------------------

for (const language of ['en', 'pt-BR']) {
  test(`${language}: a Stopped thread and its idle task with a start and no end read elapsed, not running, in text and accessible name, and still tick`, async () => {
    const copy = COPY[language]
    const { env, pane } = await openOverview({
      language,
      plan: oneTask('impl-1'),
      roster: [worker('impl-1', 'idle')],
      thread_times: openTimes,
    })
    const card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread card rendered')
    assert.equal(card.querySelector('[data-thread-state="stopped"]') !== null, true, 'thread shows Stopped')

    const clock = card.querySelector('[data-thread-times]')
    assert.equal(clock !== null, true, 'thread clock rendered')
    assert.equal(textOf(clock), copy.elapsed)
    const live = clock.querySelector('[data-live-timer]')
    assert.equal(live !== null, true, 'the elapsed time is still live')
    assert.equal(textOf(live), copy.elapsedLive)
    assert.equal(live.getAttribute('aria-label'), copy.elapsedAria)
    assert.equal(copy.runningWord.test(textOf(clock)), false, 'no running word in the visible text')
    assert.equal(copy.runningWord.test(live.getAttribute('aria-label')), false, 'no running word in the name')
    assert.equal(live.getAttribute('aria-live'), null, 'the tick is not announced')
    assert.equal(LIVE_REGION_ROLES.includes(live.getAttribute('role')), false, 'no live-region role')
    assert.equal(absent(clock, '[data-whole-thread-mark]'), true, 'no whole-thread mark without a filter')

    await expandCard(card)
    const taskClock = taskTimeIn(card, 'Parser')
    assert.equal(taskClock !== null, true, 'task clock rendered')
    assert.equal(textOf(taskClock), copy.elapsed)
    assert.equal(taskClock.querySelector('[data-live-timer]').getAttribute('aria-label'), copy.elapsedAria)
    assert.equal(clockIntervals(env), 1, 'thread and task share one clock interval')

    await env.advance(1000)
    await env.fireIntervals(1000)
    const after = threadCard(pane, 'thread-0').querySelector('[data-thread-times]')
    assert.equal(textOf(after), copy.elapsedTick)
    assert.equal(after.querySelector('[data-live-timer]').getAttribute('aria-label'), copy.elapsedAriaTick)
    assert.equal(textOf(taskTimeIn(threadCard(pane, 'thread-0'), 'Parser')), copy.elapsedTick)
  })
}

// -- Needs attention and Queued threads -------------------------------------------------------

for (const language of ['en', 'pt-BR']) {
  test(`${language}: Needs attention and Queued threads with a start and no end use the neutral wording`, async () => {
    const copy = COPY[language]
    const { pane } = await openOverview({
      language,
      plan: [
        { title: 'Build', tasks: [{ title: 'Parser', owner: 'impl-1' }] },
        { title: 'Docs', tasks: [{ title: 'README', owner: 'impl-9' }] },
      ],
      roster: [worker('impl-1', 'needs_attention')],
      thread_times: {
        Build: { ...times(START), tasks: { Parser: times(START) } },
        Docs: { ...times(START), tasks: { README: times(START) } },
      },
    })
    const attention = [...pane.querySelectorAll('[data-thread-card]')].find(
      (card) => card.querySelector('[data-thread-state="needs_attention"]') !== null,
    )
    const queued = [...pane.querySelectorAll('[data-thread-card]')].find(
      (card) => card.querySelector('[data-thread-state="queued"]') !== null,
    )
    assert.equal(attention !== undefined, true, 'a Needs attention thread is rendered')
    assert.equal(queued !== undefined, true, 'a Queued thread is rendered')
    for (const card of [attention, queued]) {
      const clock = card.querySelector('[data-thread-times]')
      assert.equal(textOf(clock), copy.elapsed)
      assert.equal(clock.querySelector('[data-live-timer]').getAttribute('aria-label'), copy.elapsedAria)
    }
    await expandCard(attention)
    assert.equal(textOf(taskTimeIn(attention, 'Parser')), copy.elapsed, 'a Needs attention task reads elapsed')
  })
}

// -- Moving and ended clocks read exactly as before -------------------------------------------

for (const language of ['en', 'pt-BR']) {
  test(`${language}: a Moving thread and task still read running, and an ended thread reads its span, both pinned`, async () => {
    const copy = COPY[language]
    const { pane } = await openOverview({
      language,
      plan: [
        { title: 'Build', tasks: [{ title: 'Parser', owner: 'impl-1' }] },
        { title: 'Docs', tasks: [{ title: 'README', owner: 'impl-2' }] },
      ],
      roster: [worker('impl-1', 'working'), worker('impl-2', 'done')],
      thread_times: {
        Build: { ...times(START), tasks: { Parser: times(START) } },
        Docs: { ...times(START, END), tasks: { README: times(START, END) } },
      },
    })
    const moving = [...pane.querySelectorAll('[data-thread-card]')].find(
      (card) => card.querySelector('[data-thread-state="moving"]') !== null,
    )
    const done = [...pane.querySelectorAll('[data-thread-card]')].find(
      (card) => card.querySelector('[data-thread-state="done"]') !== null,
    )
    assert.equal(moving !== undefined && done !== undefined, true, 'a Moving and a Done thread are rendered')
    const clock = moving.querySelector('[data-thread-times]')
    assert.equal(textOf(clock), copy.running)
    assert.equal(clock.querySelector('[data-live-timer]').getAttribute('aria-label'), copy.runningAria)
    assert.equal(textOf(done.querySelector('[data-thread-times]')), copy.ended)
    await expandCard(moving)
    assert.equal(textOf(taskTimeIn(moving, 'Parser')), copy.running)
  })
}

// -- Member filter: the thread clock is the whole thread's ------------------------------------

for (const language of ['en', 'pt-BR']) {
  test(`${language}: filtered to a finished worker while a peer works, the card shows Done and a clock marked as the whole thread's time; no mark without a filter`, async () => {
    const copy = COPY[language]
    const { pane } = await openOverview({
      language,
      plan: [
        {
          title: 'Build',
          tasks: [
            { title: 'Parser', owner: 'impl-1' },
            { title: 'CLI', owner: 'impl-2' },
          ],
        },
        { title: 'Docs', tasks: [{ title: 'README', owner: 'impl-1' }] },
      ],
      roster: [worker('impl-1', 'done'), worker('impl-2', 'working')],
      thread_times: {
        Build: { ...times(START), tasks: { Parser: times(START, END), CLI: times(START) } },
        Docs: { ...times(START, END), tasks: { README: times(START, END) } },
      },
    })
    let card = threadCard(pane, 'thread-0')
    assert.equal(card.querySelector('[data-thread-state="moving"]') !== null, true, 'unfiltered thread is Moving')
    assert.equal(textOf(card.querySelector('[data-thread-times]')), copy.running)
    assert.equal(absent(pane, '[data-whole-thread-mark]'), true, 'no whole-thread mark without a filter')

    await click(pane.querySelector('[data-team-tile="impl-1"]'))
    card = threadCard(pane, 'thread-0')
    assert.equal(card !== null, true, 'thread-0 under the filter')
    assert.equal(card.querySelector('[data-thread-state="done"]') !== null, true, 'filtered thread shows Done')
    const clock = card.querySelector('[data-thread-times]')
    assert.equal(textOf(clock), `${copy.elapsed} · ${copy.whole}`)
    assert.equal(textOf(clock.querySelector('[data-whole-thread-mark]')), copy.whole)
    assert.equal(
      clock.querySelector('[data-live-timer]').getAttribute('aria-label'),
      `${copy.elapsedAria} · ${copy.whole}`,
      'the accessible name carries the whole-thread mark',
    )
    assert.equal(copy.runningWord.test(textOf(clock)), false, 'a filtered Done card does not read running')

    const ended = threadCard(pane, 'thread-1')
    assert.equal(textOf(ended.querySelector('[data-thread-times]')), `${copy.ended} · ${copy.whole}`)

    await expandCard(card)
    const taskClock = taskTimeIn(card, 'Parser')
    assert.equal(textOf(taskClock), copy.ended, "a task row's own time carries no whole-thread mark")

    await click(pane.querySelector('[data-team-tile="impl-1"]'))
    card = threadCard(pane, 'thread-0')
    assert.equal(textOf(card.querySelector('[data-thread-times]')), copy.running, 'clearing the filter drops the mark')
    assert.equal(absent(pane, '[data-whole-thread-mark]'), true)
  })
}
