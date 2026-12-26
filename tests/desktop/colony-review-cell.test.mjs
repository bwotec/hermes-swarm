// Colony verifiers: the Colony groups Members by job, so every verifier (threaded or not) shares the
// Verifier cell after the worker jobs, and there is no separate Review or No thread cell.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, cleanup, click, member, textOf } from './harness.mjs'
import { antsIn, byThread, openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const lead = () => member('coordinator', { role: 'coordinator', status: 'idle' })
const verifier = (name, overrides = {}) => member(name, { role: 'verifier', ...overrides })
const done = { status: 'done', run_state: 'stopped' }

/** One Plan thread (a worker and a verifier who owns a task), five unthreaded verifiers, one unthreaded worker. */
function reviewSwarm() {
  return {
    members: [
      lead(),
      member('impl-1'),
      verifier('rev-in-thread'),
      verifier('rev-1', done),
      verifier('rev-2', done),
      verifier('rev-3'),
      verifier('rev-4'),
      verifier('rev-5'),
      member('scout'),
    ],
    plan: {
      goal: 'Ship it',
      threads: [
        { title: 'Build', tasks: [{ title: 'Write parser', owner: 'impl-1' }, { title: 'Check parser', owner: 'rev-in-thread' }] },
      ],
    },
  }
}

const cellButtons = (pane) => [...pane.querySelectorAll('[data-colony-cell-btn]')].map((el) => el.getAttribute('data-colony-cell-btn'))
const cellButtonText = (pane, id) => textOf(req(pane, `[data-colony-cell-btn="${id}"]`))

test('every verifier, threaded or not, sits in the Verifier cell after the worker job; no Review or No thread cell', async () => {
  const { pane } = await openGraph(reviewSwarm(), cleanups, { width: 590 })

  assert.deepEqual(cellButtons(pane), ['hub', 'job:Worker', 'job:Verifier'], 'Verifier sits after the Worker job')
  assert.deepEqual(antsIn(pane, 'job:Worker'), ['impl-1', 'scout'])
  assert.equal(antsIn(pane, 'job:Verifier').length, 5, 'five of the six verifiers are drawn, one in +N')
  assert.equal(textOf(req(req(pane, '[data-colony-label="job:Verifier"]'), '[data-colony-overflow]')), '+1')
  for (const gone of ['review', 'other', 'thread-0']) assert.equal(absent(pane, `[data-colony-cell="${gone}"]`), true, gone)

  assert.equal(cellButtonText(pane, 'job:Verifier'), 'Verifier (0/1) · Working', 'Verifier counts its Members\' Plan tasks')
  assert.equal(cellButtonText(pane, 'job:Worker'), 'Worker (0/1) · Working')
})

test('the Verifier cell opens its card like any other cell, by click and in pt-BR', async () => {
  const { pane } = await openGraph(reviewSwarm(), cleanups, { width: 590 })
  await click(req(pane, '[data-colony-cell-btn="job:Verifier"]'))
  assert.equal(req(pane, '[data-colony-cell-btn="job:Verifier"]').getAttribute('aria-pressed'), 'true')
  const card = textOf(req(pane, '[data-colony-card="job:Verifier"]'))
  assert.match(card, /Verifier/)
  for (const name of ['rev-in-thread', 'rev-1', 'rev-2', 'rev-3', 'rev-4', 'rev-5']) assert.match(card, new RegExp(`@${name}\\b`))
  assert.doesNotMatch(card, /@scout\b/)
  await cleanup()

  // Job words stay English in pt-BR.
  const { pane: ptPane } = await openGraph(reviewSwarm(), cleanups, { language: 'pt-BR', width: 590 })
  assert.equal(cellButtonText(ptPane, 'job:Verifier'), 'Verifier (0/1) · Trabalhando')
  assert.equal(cellButtonText(ptPane, 'job:Worker'), 'Worker (0/1) · Trabalhando')
})

test('a Swarm with no verifier shows no Verifier cell', async () => {
  const { pane } = await openGraph(
    {
      members: [lead(), member('impl-1'), member('scout')],
      plan: { goal: 'Ship it', threads: [{ title: 'Build', tasks: [{ title: 'Write', owner: 'impl-1' }] }] },
    },
    cleanups,
    { width: 590 },
  )
  assert.deepEqual(cellButtons(pane), ['hub', 'job:Worker'])
  assert.equal(absent(pane, '[data-colony-cell="job:Verifier"]'), true)
  assert.deepEqual(antsIn(pane, 'job:Worker'), ['impl-1', 'scout'])
})

/** `jobCount` workers on their own thread-titled routes, plus a verifier and a worker with no task. */
function manyJobSwarm(jobCount) {
  return byThread({
    members: [lead(), ...Array.from({ length: jobCount }, (_, i) => member(`w-${i}`)), verifier('rev-1'), member('scout')],
    plan: {
      goal: 'Many',
      threads: Array.from({ length: jobCount }, (_, i) => ({ title: `T${i}`, tasks: [{ title: `Task ${i}`, owner: `w-${i}` }] })),
    },
  })
}

test('Worker and Verifier follow 16 route jobs; past 18 jobs they share the last slot', async () => {
  const { pane } = await openGraph(manyJobSwarm(16), cleanups, { width: 590 })
  assert.deepEqual(cellButtons(pane).slice(-3), ['job:T15', 'job:Worker', 'job:Verifier'])
  assert.deepEqual(antsIn(pane, 'job:Verifier'), ['rev-1'])
  await cleanup()

  const { pane: fullPane } = await openGraph(manyJobSwarm(18), cleanups, { width: 590 })
  assert.deepEqual(cellButtons(fullPane).slice(-2), ['job:T17', 'other'])
  assert.equal(absent(fullPane, '[data-colony-cell="job:Verifier"]'), true)
  await click(req(fullPane, '[data-colony-cell-btn="other"]'))
  const card = textOf(req(fullPane, '[data-colony-card="other"]'))
  assert.match(card, /@rev-1\b/)
  assert.match(card, /@scout\b/)
})

test('a Verifier cell with no Plan task counts its live and total Members', async () => {
  const { pane } = await openGraph(
    {
      members: [lead(), member('impl-1'), verifier('rev-1'), verifier('rev-2', { run_state: 'killed', status: 'done', killed_at: 1_800_000_900 })],
      plan: { goal: 'Ship it', threads: [{ title: 'Build', tasks: [{ title: 'Write', owner: 'impl-1' }] }] },
    },
    cleanups,
    { width: 590 },
  )
  assert.deepEqual(cellButtons(pane), ['hub', 'job:Worker', 'job:Verifier'])
  assert.equal(absent(pane, '[data-colony-cell="other"]'), true)
  assert.equal(cellButtonText(pane, 'job:Verifier'), 'Verifier (1/2 live) · Working')
})
