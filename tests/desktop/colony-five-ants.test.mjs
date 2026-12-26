// A Colony cell draws at most five ants, then `+N` for the Members it does not draw. Every size of a cell:
// colony-engine-591.test.mjs.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { cleanup, member, textOf } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

// Member `m-<i>`: every third one waits for the Lead, the next one works, the rest are done.
const stateOf = (i) => (i % 3 === 2 ? 'waiting' : i % 3 === 1 ? 'working' : 'done')
const crowdMember = (i) => {
  const state = stateOf(i)
  // Member `m-<i>` enlists at second <i>, so a higher index is a newer ant.
  const at = { created_at: 1_800_000_000 + i }
  if (state === 'waiting') return member(`m-${i}`, { status: 'review', waiting_on: ['coordinator'], ...at })
  if (state === 'working') return member(`m-${i}`, { status: 'working', ...at })
  return member(`m-${i}`, { status: 'done', run_state: 'stopped', ...at })
}
const crowdSwarm = (n) => {
  const members = Array.from({ length: n }, (_, i) => crowdMember(i))
  return {
    members: [member('coordinator', { role: 'coordinator' }), ...members],
    plan: { goal: 'Crowd', threads: [{ title: 'Crowd', tasks: members.map((m) => ({ title: `Task ${m.name}`, owner: m.name })) }] },
  }
}

for (const [width, radius, names] of [[460, 108, true], [150, 67.5, false]]) test(`a cell of radius ${radius} draws every ant up to five, then five ants and +N, newest first`, async () => {
  // Slot order: newest enlist first; the oldest go into +N.
  const cases = [
    [1, ['m-0'], null],
    [5, ['m-4', 'm-3', 'm-2', 'm-1', 'm-0'], null],
    [6, ['m-5', 'm-4', 'm-3', 'm-2', 'm-1'], '+1'],
    [12, ['m-11', 'm-10', 'm-9', 'm-8', 'm-7'], '+7'],
  ]
  for (const [n, wantAnts, wantMore] of cases) {
    const { pane } = await openGraph(crowdSwarm(n), cleanups, { width })
    const map = req(pane, '[data-colony-map]')
    assert.equal(Number(map.getAttribute('data-colony-radius')), radius, `n=${n} radius`)
    const ants = [...pane.querySelectorAll('[data-colony-ant-cell="job:Worker"]')].map((el) => el.getAttribute('data-colony-ant'))
    assert.deepEqual(ants, wantAnts, `n=${n} ants`)
    const more = req(pane, '[data-colony-label="job:Worker"]').querySelector('[data-colony-overflow]')
    assert.equal(more ? textOf(more) : null, wantMore, `n=${n} +N`)
    assert.equal(pane.querySelectorAll('[data-colony-ant-cell="job:Worker"] [data-colony-handle]').length, names ? wantAnts.length : 0, `n=${n} names`)
    await cleanup()
  }
})
