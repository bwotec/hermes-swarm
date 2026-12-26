// The count that a Member reports for its task ("78 of 80 screens"), in the row of the task on Overview.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, REPO, absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

const { joinParts, fullDetail } = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(cleanup)

const NOW = 1_800_002_340 // 05:39:00 in the harness zone (UTC-3)
const COUNT = { done: 78, total: 80, unit: 'screens', at: NOW }
const PLAN = {
  goal: 'Cakes on the web',
  threads: [
    {
      id: 'checks',
      title: 'Checks',
      tasks: [
        { id: 'screens', title: 'Check the 80 screens', owner: 'qa-1' },
        { title: 'Look into the payment error', owner: 'coder-1' },
      ],
    },
  ],
}

const row = (name, status, seq) =>
  member(name, { status, run_state: status === 'working' ? 'running' : 'stopped', last_post_seq: seq, last_post_preview: `Post of ${name}` })

async function open({ count = COUNT, task_counts = count && { checks: { screens: count } }, language = 'en', now = NOW, status = 'working', thread_times = {}, plan = PLAN } = {}) {
  const members = [member('coordinator', { role: 'coordinator' }), row('qa-1', status, 1), row('coder-1', 'working', 2)]
  const posts = [{ author: 'qa-1', text: 'Post of qa-1' }, { author: 'coder-1', text: 'Post of coder-1' }]
  const env = await setup({ language, now, swarms: [{ id: 'sw1', title: 'Cakes', plan, members, posts, thread_times, task_counts: task_counts || undefined }] })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, pane }
}

const counts = (root) => [...root.querySelectorAll('[data-task-count]')]
const words = (root) => counts(root).map(textOf)
const bar = (root) => root.querySelector('[data-task-count-bar]')
const running = (pane) => pane.querySelector('[data-overview-section="running"]')
/** A new answer of the engine with these counts. */
async function answer(env, task_counts) {
  env.backend.setTaskCounts('sw1', task_counts)
  await env.tick()
}

for (const [language, unit, text] of [
  ['en', 'screens', '78 of 80 screens 97% · updated at 5:39 AM'],
  ['pt-BR', 'telas', '78 de 80 telas 97% · atualizado às 05:39'],
]) {
  test(`${language}: the row of the task shows the fraction, the unit, the percentage and the time, and no other row does`, async () => {
    const { pane } = await open({ language, count: { ...COUNT, unit } })
    assert.deepEqual(words(running(pane)), [text])
    const [taskRow, otherRow] = running(pane).querySelectorAll('[data-running-row]')
    assert.match(textOf(taskRow), /Check the 80 screens.*(78 of 80|78 de 80).*Post of qa-1/)
    assert.equal(counts(otherRow).length, 0)
    assert.equal(bar(pane).getAttribute('aria-hidden'), 'true')
    assert.equal(bar(pane).firstElementChild.style.width, '97.5%')
  })
}

test('without a count the row shows none, also when a post speaks of one', async () => {
  const { env, pane } = await open({ count: null })
  env.backend.addPost('sw1', { author: 'qa-1', text: '[checkpoint] 78 of 80 screens, 97%' })
  await env.tick()
  assert.deepEqual(words(pane), [])
})

test('the percentage is rounded down, and 100% stands only for a full count', async () => {
  const { env, pane } = await open({ count: { ...COUNT, done: 999, total: 1000 } })
  assert.match(words(running(pane))[0], /^999 of 1,000 screens 99% ·/)
  for (const [done, total, percent] of [[999_999_999, 1_000_000_000, 99], [0, 3, 0], [1, 3, 33], [29, 100, 29], [57, 100, 57], [80, 80, 100]]) {
    await answer(env, { checks: { screens: { ...COUNT, done, total } } })
    assert.match(words(running(pane))[0], new RegExp(` ${percent}% ·`), `${done} of ${total}`)
  }
})

test('a full count does not finish the task: it still runs, and the bar does not take the colour of done', async () => {
  const { pane } = await open({ count: { ...COUNT, done: 80 } })
  assert.match(textOf(pane.querySelector('[data-overview-section="progress"]')), /0 of 2 tasks done/)
  assert.equal(running(pane).querySelectorAll('[data-running-row]').length, 2)
  assert.doesNotMatch(bar(pane).outerHTML, /--ui-success/)
})

test('a count of 30 minutes shows its age and loses the colour of running work, with no new answer', async () => {
  const { env, pane } = await open({ now: NOW + 29 * 60 + 59 })
  assert.equal(words(running(pane))[0], '78 of 80 screens 97% · updated at 5:39 AM')
  assert.match(bar(pane).innerHTML, /--ui-accent/)
  await env.advance(1000)
  await env.fireIntervals(1000)
  assert.equal(words(running(pane))[0], '78 of 80 screens 97% · updated at 5:39 AM · 30 min. ago')
  await env.advance(61_000)
  await env.fireIntervals(1000)
  assert.equal(words(running(pane))[0], '78 of 80 screens 97% · updated at 5:39 AM · 31 min. ago')
  assert.doesNotMatch(bar(pane).innerHTML, /--ui-accent/)
})

for (const [language, text] of [
  ['en', '78 of 80 screens 97% · updated on 1/15/27, 5:39 AM · 2 days ago'],
  ['pt-BR', '78 de 80 screens 97% · atualizado em 15/01/2027, 05:39 · há 2 dias'],
]) {
  test(`${language}: a count of another day names the day`, async () => {
    const { pane } = await open({ language, now: NOW + 2 * 86_400 })
    assert.equal(words(running(pane))[0], text)
  })
}

test('the next answer replaces the count, also with a lower one, and takes it away', async () => {
  const { env, pane } = await open()
  await answer(env, { checks: { screens: { ...COUNT, done: 40, total: 95 } } })
  assert.match(words(running(pane))[0], /^40 of 95 screens 42%/)
  await answer(env, undefined)
  assert.deepEqual(words(pane), [])
})

test('the finished task and the open thread show the count too', async () => {
  const { pane } = await open({ status: 'done' })
  assert.equal(counts(running(pane)).length, 0)
  await click(pane.querySelector('[data-overview-section="progress"] button[aria-expanded]'))
  assert.equal(counts(pane.querySelector('[data-overview-section="progress"]')).length, 1)
  const card = pane.querySelector('[data-thread-card="thread-0"]')
  const toggle = card.querySelector('button[aria-expanded]')
  if (toggle.getAttribute('aria-expanded') !== 'true') await click(toggle)
  assert.equal(counts(card).length, 1)
})

test('a task without an id is found by its title in its own thread', async () => {
  const { pane } = await open({ task_counts: { checks: { 'Look into the payment error': COUNT }, Other: { screens: COUNT } } })
  const [first, second] = running(pane).querySelectorAll('[data-running-row]')
  assert.deepEqual([counts(first).length, counts(second).length], [0, 1])
})

test('a count stands beside the times of its task and of the others', async () => {
  const times = (start) => ({ start, end: null, reopened: false })
  const tasks = { screens: times(NOW - 3600), 'Look into the payment error': times(NOW - 1800) }
  const { env, pane } = await open({ thread_times: { checks: { ...times(NOW - 3600), tasks } } })
  const starts = () => [...running(pane).querySelectorAll('[data-task-times] time')].map(textOf)
  assert.deepEqual(starts(), ['4:39 AM', '5:09 AM'])
  assert.equal(words(running(pane)).length, 1)
  await answer(env, undefined)
  assert.deepEqual([starts(), words(pane)], [['4:39 AM', '5:09 AM'], []])
})

test('a task with an id and an empty title shows the count under the name of its owner', async () => {
  const plan = { threads: [{ title: 'checks', tasks: [{ id: 'screens', title: '', owner: 'qa-1' }] }] }
  const { pane } = await open({ plan })
  const taskRow = running(pane).querySelector('[data-running-row]')
  assert.match(textOf(taskRow), /@qa-1.*78 of 80 screens/)
})

for (const [language, text] of [
  ['en', '78 of 80 screens 97% · updated at 5:39 AM'],
  ['pt-BR', '78 de 80 screens 97% · atualizado às 05:39'],
]) {
  test(`a task with two owners has one row with both names and one count, the newest one (${language})`, async () => {
    const shared = { id: 'screens', title: 'Check the 80 screens', owner: ['qa-1', 'coder-1'] }
    const { env, pane } = await open({ language, plan: { threads: [{ id: 'checks', title: 'Checks', tasks: [shared] }] } })
    const rows = () => [...running(pane).querySelectorAll('[data-running-row]')]
    const names = () => [...rows()[0].querySelectorAll('[data-owner-chip]')].map((el) => el.getAttribute('data-owner-chip'))
    assert.deepEqual([rows().length, names(), words(rows()[0])], [1, ['qa-1', 'coder-1'], [text]])
    await answer(env, { checks: { screens: { ...COUNT, done: 40 } } }) // the other owner counted, and it is not added
    assert.deepEqual([rows().length, names(), words(rows()[0])], [1, ['qa-1', 'coder-1'], [text.replace('78', '40').replace('97', '50')]])
  })
}

test('a list whose owners have not joined yet shows their names and no count, or the count that was there', async () => {
  const plan = { threads: [{ id: 'checks', title: 'Checks', tasks: [{ id: 'screens', title: 'Check the 80 screens', owner: ['late-1', 'late-2'] }] }] }
  const { env, pane } = await open({ plan, count: null })
  const card = pane.querySelector('[data-thread-card="thread-0"]')
  const toggle = card.querySelector('button[aria-expanded]')
  if (toggle.getAttribute('aria-expanded') !== 'true') await click(toggle)
  const names = () => textOf(card.querySelector('[data-owners-missing="unknown"]'))
  assert.match(names(), /@late-1, @late-2/)
  assert.deepEqual(words(pane), [])
  await answer(env, { checks: { screens: COUNT } })
  assert.match(names(), /@late-1, @late-2/)
  assert.deepEqual(words(card), ['78 of 80 screens 97% · updated at 5:39 AM'])
})

test('through a recorded Swarm the count comes in its own part and joins as in the full answer', () => {
  const code = `import json, sys; sys.path.insert(0, ${JSON.stringify(REPO)}); from tests.api.poll_story import record; print(json.dumps(record(counts=True)))`
  const printed = spawnSync('/usr/bin/python3', ['-I', '-c', code], { encoding: 'utf8', maxBuffer: 1 << 26 })
  assert.equal(printed.status, 0, printed.stderr)
  const countOf = (res) => fullDetail('sw1', res).threadTimes?.['th-Engine']?.tasks?.['t-1']?.count ?? null
  const seen = []
  let held
  for (const { step, answer: res, full } of JSON.parse(printed.stdout)) {
    if (res.unchanged) continue
    const joined = joinParts(res, held)
    held = joined.parts
    assert.deepEqual(joined.task_counts ?? null, full.task_counts ?? null, step)
    assert.deepEqual(countOf(joined), countOf(full), step)
    seen.push([step, countOf(joined)?.done ?? null])
  }
  const changes = seen.filter(([, done], at) => at > 0 && done !== seen[at - 1][1])
  assert.deepEqual(changes, [['3 of 4 parts', 3], ['2 of 4 parts', 2], ['1 of 4 parts', 1], ['a Plan change', null]])
})

test('what is no count is not shown and breaks nothing', async () => {
  const { env, pane } = await open()
  for (const bad of [null, 7, {}, { ...COUNT, done: 81 }, { ...COUNT, total: 0, done: 0 }, { ...COUNT, done: '78' }, { ...COUNT, unit: 7 }, { ...COUNT, at: null }]) {
    await answer(env, { checks: { screens: bad } })
    assert.deepEqual(words(pane), [], JSON.stringify(bad))
  }
  for (const bad of [null, [], 'x', { checks: null }]) {
    await answer(env, bad)
    assert.deepEqual(words(pane), [], JSON.stringify(bad))
  }
  assert.equal(running(pane).querySelectorAll('[data-running-row]').length, 2)
})

test('Replay shows no count, at no post', async () => {
  const { pane } = await open()
  await click(button(pane, 'Graph'))
  await click(pane.querySelector('[data-replay-control="back"]'))
  assert.equal(absent(pane, '[data-task-count]'), true)
  assert.doesNotMatch(textOf(pane), /78 of 80/)
})
