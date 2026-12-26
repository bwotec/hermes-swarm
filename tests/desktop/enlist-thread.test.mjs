// Members enlisted into a Plan thread sit in their job's Colony cell; the enlist thread does not move them.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, member } from './harness.mjs'
import { openGraph } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

// The Plan the server stores after enlist([{qa-1, thread "Review before PR", task "Race check"},
// {qa-2, thread "Review before PR"}]) on the Build/Docs Plan (tests/hermes/test_enlist_thread.py).
const BEFORE = {
  goal: 'Ship it',
  threads: [
    { title: 'Build', tasks: [{ title: 'Parser', owner: 'impl-1' }] },
    { title: 'Docs', goal: 'Keep README true' },
  ],
}
const AFTER = {
  ...BEFORE,
  threads: [
    ...BEFORE.threads,
    { title: 'Review before PR', tasks: [{ title: 'Race check', owner: 'qa-1' }, { title: 'qa-2', owner: 'qa-2' }] },
  ],
}
const MEMBERS = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1', { status: 'working' }),
  member('qa-1', { status: 'working', option_hint: 'qa' }),
  member('qa-2', { role: 'verifier', status: 'queued', run_state: 'planned', option_hint: 'qa' }),
  member('ban', { status: 'working' }),
]

const inCell = (pane, cell, name) => !absent(pane, `[data-colony-ant-cell="${cell}"] [data-colony-handle="${name}"]`)
const cellButtons = (pane) => [...pane.querySelectorAll('[data-colony-cell-btn]')].map((el) => el.getAttribute('data-colony-cell-btn'))

test('enlisted Members sit in their job cell: QA for qa-1 and qa-2, Worker for impl-1 and ban', async () => {
  const { pane } = await openGraph({ members: MEMBERS, plan: AFTER }, cleanups, { width: 590 })
  assert.deepEqual(cellButtons(pane), ['hub', 'job:QA', 'job:Worker'])
  for (const name of ['qa-1', 'qa-2']) assert.equal(inCell(pane, 'job:QA', name), true, `${name} sits in the QA cell`)
  for (const name of ['impl-1', 'ban']) assert.equal(inCell(pane, 'job:Worker', name), true, `${name} sits in the Worker cell`)
  assert.equal(absent(pane, '[data-colony-cell="thread-2"]'), true, 'the new thread has no Colony cell')
})

test('without the enlist thread the same Members keep the same cells', async () => {
  const { pane } = await openGraph({ members: MEMBERS, plan: BEFORE }, cleanups, { width: 590 })
  assert.deepEqual(cellButtons(pane), ['hub', 'job:QA', 'job:Worker'])
  for (const name of ['qa-1', 'qa-2']) assert.equal(inCell(pane, 'job:QA', name), true, `${name} sits in the QA cell`)
  assert.equal(inCell(pane, 'job:Worker', 'ban'), true, 'ban sits in the Worker cell')
})

test('a verifier on the qa route sits in the QA cell, not in a Verifier cell', async () => {
  const { pane } = await openGraph({ members: MEMBERS, plan: AFTER }, cleanups, { width: 590 })
  assert.equal(inCell(pane, 'job:QA', 'qa-2'), true, 'qa-2 sits in the QA cell')
  assert.equal(absent(pane, '[data-colony-cell="job:Verifier"]'), true, 'no Verifier cell when every verifier has a review-family route')
})
