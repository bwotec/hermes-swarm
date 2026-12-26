// A Plan task with several owners: its row in the Overview, the totals, the Graph and Replay.
// Never pass a DOM node (or a container holding one) to any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, button, cleanup, click, member, openPane, run, setup, showRetired, textOf, type } from './harness.mjs'
import { mockGraphWidth, req } from './colony-port.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const NOW = 1_800_000_000
const VERDICT = { kind: 'none', seq: null, by: [], pending: [] }
const lead = member('coordinator', { role: 'coordinator' })
const works = { status: 'working', rule: 'run_active', state: 'working', run_state: 'running' }
const delivered = { status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict', verdict: VERDICT, run_state: 'stopped' }
const retired = { status: 'done', rule: 'member_killed', state: 'retired', run_state: 'killed', killed_at: NOW - 5 }
const writer = (over) => member('writer-1', { option_hint: 'writing', last_post_seq: 1, last_post_preview: 'November is ready.', ...over })
const coder = (over) => member('coder-1', { option_hint: 'code', ...over })
const report = (owner, more = []) => ({ goal: 'Report', threads: [{ title: 'Report', tasks: [{ title: 'Publish it', owner }, ...more] }] })

async function openOverview({ plan, members, posts = [{ author: 'writer-1', text: 'November is ready.' }], runs = [] }, language = 'en') {
  const env = await setup({ now: NOW, swarms: [{ id: 'sw1', title: 'Sales', plan, members: [lead, ...members], posts, runs }], language })
  const pane = await openPane(env)
  await click(button(pane, /Sales/))
  await env.tick()
  return { env, pane }
}
const running = (pane) => pane.querySelector('[data-overview-section="running"]')
const chips = (root) => [...root.querySelectorAll('[data-owner-chip]')].map((el) => el.getAttribute('data-owner-chip'))
const ticks = (root) => [...root.querySelectorAll('[data-owner-delivered]')].map((el) => el.getAttribute('data-owner-delivered'))
const missing = (root) => [...root.querySelectorAll('[data-owners-missing]')].map((el) => [el.getAttribute('data-owners-missing'), textOf(el)])

for (const [language, words, done] of [
  ['en', 'Missing Coder', 'delivered'],
  ['pt-BR', 'Falta o Coder', 'entregou'],
]) {
  test(`the row has both names, a tick on the one that delivered, and who is missing (${language})`, async () => {
    const { pane } = await openOverview(
      { plan: report(['writer-1', 'coder-1']), members: [writer(delivered), coder(works)], runs: [run('coder-1', { started_at: NOW - 120, ended_at: null })] },
      language,
    )
    const row = running(pane)
    assert.deepEqual(chips(row), ['writer-1', 'coder-1'])
    assert.deepEqual(ticks(row), ['writer-1'])
    assert.equal(textOf(row.querySelector('[data-owner-delivered]')), done)
    assert.deepEqual(missing(row), [['pending', words]])
    assert.equal(textOf(row).includes('November is ready.'), true, 'the newest post of any owner')
    assert.equal(textOf(row.querySelector('[data-run-timer]')).endsWith('02:00'), true, 'the Run of the one at work')
    const ring = pane.querySelector('[data-progress-ring]')
    assert.deepEqual([ring.getAttribute('data-ring-done'), ring.getAttribute('data-ring-total')], ['0', '1'], 'one task, once')
  })
}

test('nobody has delivered yet: the names stand there without a tick or a second list of them', async () => {
  const { pane } = await openOverview({ plan: report(['writer-1', 'coder-1']), members: [writer(works), coder(works)] })
  assert.deepEqual(chips(running(pane)), ['writer-1', 'coder-1'])
  assert.deepEqual([ticks(running(pane)), missing(running(pane))], [[], []])
})

test('each of them has delivered: the task is done once, and nobody is missing', async () => {
  const { pane } = await openOverview({ plan: report(['writer-1', 'coder-1']), members: [writer(delivered), coder(delivered)] })
  assert.equal(absent(pane, '[data-overview-section="running"]'), true)
  const ring = pane.querySelector('[data-progress-ring]')
  assert.deepEqual([ring.getAttribute('data-ring-done'), ring.getAttribute('data-ring-total')], ['1', '1'])
  await click(button(pane, /1 of 1/))
  const card = pane.querySelector('[data-overview-section="progress"]')
  assert.deepEqual([chips(card), ticks(card), missing(card)], [['writer-1', 'coder-1'], [], []])
})

for (const [language, left, unknown] of [
  ['en', 'Coder was retired before delivering', '@ghost is not in the Swarm'],
  ['pt-BR', 'O Coder foi encerrado antes de entregar', '@ghost não está no Swarm'],
]) {
  test(`an owner that was retired before delivering, or that nobody knows, is named (${language})`, async () => {
    const { pane } = await openOverview(
      { plan: report(['writer-1', 'coder-1'], [{ title: 'Sort it', owner: ['writer-1', 'ghost'] }]), members: [writer(delivered), coder({ ...retired, verdict: null })] },
      language,
    )
    await click(pane.querySelector('[data-overview-section="progress"] button'))
    const card = pane.querySelector('[data-overview-section="progress"]')
    assert.deepEqual(missing(card), [['left', left], ['unknown', unknown]])
    const { threads } = plugin.planModel(report(['writer-1', 'coder-1']), [writer(delivered), coder({ ...retired, verdict: null })], [writer(delivered), coder(retired)])
    assert.deepEqual([threads[0].tasks[0].status, threads[0].stateKey], ['idle', 'stopped'])
  })
}

const openProgress = async (pane) => {
  await click(pane.querySelector('[data-overview-section="progress"] button'))
  const thread = pane.querySelector('[data-thread-card="thread-0"]')
  if (thread.querySelector('button').getAttribute('aria-expanded') === 'false') await click(thread.querySelector('button'))
  return [pane.querySelector('[data-overview-section="progress"]'), thread]
}

for (const [language, two, five, whole, upNext, noOwner] of [
  ['en', '@ghost, @later are not in the Swarm', '@a-1, @a-2 +3 are not in the Swarm', '@a-1, @a-2, @a-3, @a-4, @a-5 are not in the Swarm', 'Up next · 1', /no owner|without owner/i],
  ['pt-BR', '@ghost, @later não estão no Swarm', '@a-1, @a-2 +3 não estão no Swarm', '@a-1, @a-2, @a-3, @a-4, @a-5 não estão no Swarm', 'Próximas · 1', /sem dono/i],
]) {
  test(`owners that the Plan names before any of them joins are shown, never as No owner (${language})`, async () => {
    const { pane } = await openOverview({ plan: report(['ghost', 'later']), members: [writer(works)] }, language)
    for (const place of await openProgress(pane)) {
      assert.deepEqual(missing(place), [['unknown', two]])
      assert.deepEqual(chips(place), [])
    }
    assert.equal(textOf(pane).includes(upNext), true, 'it waits like a task whose owner has not started')
    assert.equal(noOwner.test(textOf(pane)), false, 'neither a row, a group nor the head of the thread')
    const { tasks, totals } = plugin.planModel(report(['ghost', 'later']))
    assert.deepEqual([tasks[0].owner, tasks[0].status, totals.queued, totals.total], [null, 'queued', 1, 1])
  })

  test(`more unknown names than fit: the first two and a count, with all of them in the tip and for a screen reader (${language})`, async () => {
    const names = ['a-1', 'a-2', 'a-3', 'a-4', 'a-5']
    for (const [owner, delivers] of [[names, []], [['writer-1', ...names], ['writer-1']]]) {
      const { pane } = await openOverview({ plan: report(owner), members: [writer(delivered)] }, language)
      const [progress] = await openProgress(pane)
      const label = progress.querySelector('[data-owners-missing="unknown"]')
      assert.deepEqual([...label.children].map((el) => [el.getAttribute('aria-hidden'), el.textContent]), [['true', five], [null, whole]])
      assert.deepEqual([label.tabIndex, label.closest('[data-tip]').getAttribute('data-tip')], [0, whole])
      assert.deepEqual(ticks(progress), delivers)
      await cleanup()
    }
  })
}

test('one unknown name, also one that is written twice, and an empty list stay without an owner', async () => {
  for (const owner of ['ghost', ['ghost'], ['ghost', 'ghost'], []]) {
    const { pane } = await openOverview({ plan: report(owner), members: [writer(works)] })
    for (const place of await openProgress(pane)) {
      assert.deepEqual([missing(place), chips(place)], [[], []])
      assert.equal(textOf(place).includes('No owner'), true)
    }
    await cleanup()
  }
})

test('one of the planned owners joins: it gets its chip and the other name stays', async () => {
  const { pane } = await openOverview({ plan: report(['ghost', 'coder-1']), members: [writer(works), coder({ status: 'queued', state: 'queued', run_state: 'planned' })] })
  for (const place of await openProgress(pane)) {
    assert.deepEqual([chips(place), missing(place)], [['coder-1'], [['unknown', '@ghost is not in the Swarm']]])
  }
})

test('an owner that delivered before it was retired is not missing, nor is one of an engine that does not say', () => {
  const statusWith = (row) => plugin.planModel(report(['writer-1', 'coder-1']), [writer(delivered), row], [writer(delivered), row]).tasks[0].status
  assert.equal(statusWith(coder({ ...retired, verdict: VERDICT })), 'done')
  assert.equal(statusWith(coder({ ...retired, verdict: { ...VERDICT, kind: 'rejected', seq: 4 } })), 'idle')
  const { state: _state, verdict: _verdict, ...older } = coder(retired)
  assert.equal(statusWith(older), 'done')
})

test('more names than fit: the first two and a count, whose whole list is read by mouse, keyboard and screen reader', async () => {
  const names = ['writer-1', 'coder-1', 'coder-2', 'coder-3', 'coder-4']
  const members = [writer(delivered), ...names.slice(1).map((name) => member(name, { option_hint: 'code', ...works }))]
  members[4] = member('coder-4', { option_hint: 'code', ...delivered })
  const { pane } = await openOverview({ plan: report(names), members })
  const row = running(pane)
  assert.deepEqual(chips(row), ['writer-1', 'coder-1'])
  const more = row.querySelector('[data-owners-more]')
  const list = 'Coder 2 · @coder-2, Coder 3 · @coder-3, Coder 4 · @coder-4 (delivered)'
  assert.equal(more.firstElementChild.textContent, '+3')
  assert.equal(more.firstElementChild.getAttribute('aria-hidden'), 'true')
  assert.equal(more.lastElementChild.textContent, list, 'for a screen reader')
  assert.equal(more.tabIndex, 0, 'the keyboard reaches it')
  assert.equal(more.closest('[data-tip]').getAttribute('data-tip'), list)
  const three = await openOverview({ plan: report(names.slice(0, 3)), members: members.slice(0, 3) })
  assert.deepEqual(chips(running(three.pane)), names.slice(0, 3))
  assert.equal(absent(running(three.pane), '[data-owners-more]'), true)
})

test('the filter by a Member keeps the shared task, whichever owner is chosen', async () => {
  const { pane } = await openOverview({ plan: report(['writer-1', 'coder-1'], [{ title: 'Other', owner: 'coder-1' }]), members: [writer(works), coder(works)] })
  await click(pane.querySelector('[data-team-tile="writer-1"]'))
  assert.equal(textOf(pane.querySelector('[data-progress-ring]').closest('button')).startsWith('0 of 1'), true)
  await click(pane.querySelector('[data-team-tile="writer-1"]'))
  await click(pane.querySelector('[data-team-tile="coder-1"]'))
  assert.equal(textOf(pane.querySelector('[data-progress-ring]').closest('button')).startsWith('0 of 2'), true)
})

test('each owner has its thread, and none of them a task of its own beside the shared one', () => {
  const plan = { threads: [{ title: 'One', tasks: [{ title: 'Ready', owner: 'coder-1' }] }, { title: 'Two', tasks: [{ title: 'Both', owner: ['writer-1', 'coder-1'] }] }] }
  const rows = [writer(works), coder(delivered)]
  const model = plugin.planModel(plan, rows, rows)
  assert.deepEqual(model.tasks.map((task) => task.title), ['Ready', 'Both'])
  assert.deepEqual([model.threadOf('writer-1').title, model.threadOf('coder-1').title], ['Two', 'Two'])
  assert.deepEqual([model.totals.total, model.totals.done, model.totals.working], [2, 1, 1])
})

test('two waits, one row: a task waits for the answers of all its owners that ask', async () => {
  const asks = (name, target, seq) => ({ status: 'needs_attention', rule: 'unanswered_question', state: 'waiting', run_state: 'running', reason: 'unanswered_question', waiting_on: [target], next_actor: target, evidence_seq: seq, last_post_seq: seq })
  const { pane } = await openOverview({
    plan: report(['writer-1', 'coder-1'], [{ title: 'Help', owner: 'coder-2' }]),
    members: [writer(asks('writer-1', 'coder-2', 1)), coder(asks('coder-1', 'coder-3', 2)), member('coder-2', { option_hint: 'code', ...works }), member('coder-3', { option_hint: 'code', ...works })],
    posts: [{ author: 'writer-1', text: '@coder-2 which month?' }, { author: 'coder-1', text: '@coder-3 which page?' }],
  })
  assert.equal(textOf(pane.querySelector('[data-running-wait]')), 'Waiting on @coder-2, @coder-3')
  assert.equal(pane.querySelectorAll('[data-running-wait-row]').length, 1)
})

test('the Graph counts a shared task once in the map and once in each job, also in Replay', async () => {
  const stage = mockGraphWidth(876, cleanups)
  const posts = [
    { author: 'coordinator', text: 'Start.', created_at: NOW - 100 },
    { author: 'writer-1', text: '[done] November is ready.', created_at: NOW - 80 },
    { author: 'coder-1', text: 'I stop here.', created_at: NOW - 60 },
    { author: 'coordinator', text: 'One left.', created_at: NOW - 4 },
  ]
  const { pane } = await openOverview({
    plan: report(['writer-1', 'coder-1']),
    members: [writer({ ...delivered, created_at: NOW - 200 }), coder({ ...retired, verdict: null, created_at: NOW - 200 })],
    posts,
    runs: [run('coder-1', { started_at: NOW - 90, ended_at: NOW - 50 })],
  })
  await click(button(pane, 'Graph'))
  await showRetired(pane)
  await stage.resize(876)
  const counts = async () => {
    const out = []
    for (const id of ['hub', 'job:Writer', 'job:Coder']) {
      await click(req(pane, `[data-colony-cell-btn="${id}"]`))
      out.push(textOf(req(pane, '[data-colony-card]')).match(/\d+ ?(?:of|\/) ?\d+/)?.[0])
      await click(req(pane, '[data-colony-card] button[aria-label]'))
    }
    return out
  }
  const live = await counts()
  assert.deepEqual(live, ['0 of 1', '0 of 1', '0 of 1'])
  await click(req(pane, '[data-replay-control="start"]'))
  await type(req(pane, '[data-replay-slider]'), '4')
  assert.deepEqual(await counts(), live, 'Replay at the last post')
})

test('the Graph counts a task whose owners have not joined, live and in Replay before one of them does', async () => {
  const stage = mockGraphWidth(876, cleanups)
  const posts = [
    { author: 'coordinator', text: 'Start.', created_at: NOW - 100 },
    { author: 'coordinator', text: 'Go on.', created_at: NOW - 4 },
  ]
  const hub = async (pane) => {
    await click(req(pane, '[data-colony-cell-btn="hub"]'))
    const count = textOf(req(pane, '[data-colony-card]')).match(/\d+ ?(?:of|\/) ?\d+/)?.[0]
    await click(req(pane, '[data-colony-card] button[aria-label]'))
    return count
  }
  for (const owner of [['ghost', 'later'], ['ghost', 'coder-1']]) {
    const { pane } = await openOverview({ plan: report(owner), members: [writer({ ...works, created_at: NOW - 200 }), coder({ ...works, created_at: NOW - 50 })], posts })
    await click(button(pane, 'Graph'))
    await stage.resize(876)
    const live = await hub(pane)
    await click(req(pane, '[data-replay-control="start"]'))
    await type(req(pane, '[data-replay-slider]'), '1')
    // The shared task, and a row of its own for each Member that owns nothing.
    const total = owner.includes('coder-1') ? '0 of 2' : '0 of 3'
    assert.deepEqual([live, await hub(pane)], [total, total])
    assert.equal(/no owner/i.test(textOf(pane)), false)
    await click(button(pane, 'Mentions'))
    assert.equal(/no owner/i.test(textOf(pane)), false)
    await cleanup()
  }
})
