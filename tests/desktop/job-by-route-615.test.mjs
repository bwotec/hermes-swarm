// A verifier or a scout shows the job of its route: it shares the cell of the workers of that job, and
// its Members row and its card row say its role. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, memberRow, openMembers, textOf, type } from './harness.mjs'
import { antsIn, openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const onRoute = (name, role, route, at, extra = {}) => member(name, { role, option_hint: route, created_at: at, ...extra })
const roster = () => [
  member('coordinator', { role: 'coordinator', status: 'idle' }),
  onRoute('auditor-1', 'worker', 'audit', 1),
  onRoute('auditor-2', 'verifier', 'audit', 2),
  onRoute('auditor-3', 'scout', 'audit', 3),
  onRoute('analyst-1', 'verifier', 'data', 4),
  onRoute('reviewer-1', 'verifier', 'review', 5),
  onRoute('gardening-1', 'verifier', 'gardening', 6),
  member('verifier-1', { role: 'verifier', created_at: 7 }),
  member('scout-1', { role: 'scout', created_at: 8 }),
]
const cells = (pane) => [...pane.querySelectorAll('[data-colony-cell-btn]')].map((el) => el.getAttribute('data-colony-cell-btn'))
const roleIn = (row, attribute) => (absent(row, `[${attribute}]`) ? null : textOf(req(row, `[${attribute}]`)))

const ROLES = { en: ['Verifier', 'Scout'], 'pt-BR': ['Verificador', 'Explorador'] }

for (const [language, [verifier, scout]] of Object.entries(ROLES)) {
  const want = {
    'auditor-1': ['Auditor 1', null],
    'auditor-2': ['Auditor 2', verifier],
    'auditor-3': ['Auditor 3', scout],
    'analyst-1': ['Analyst', verifier],
    'reviewer-1': ['Reviewer', verifier],
    'gardening-1': ['gardening', verifier],
    // Without a route the job is the role: it is said once.
    'verifier-1': ['Verifier', null],
    'scout-1': ['Scout', null],
  }

  test(`the Members row says the job and who verifies (${language})`, async () => {
    const { env, pane } = await openMembers({ language, swarm: { members: roster() } })
    cleanups.push(() => env.unload())
    const got = Object.keys(want).map((name) => {
      const row = memberRow(pane, name)
      return [name, [textOf(req(row, '[data-member-job]')), roleIn(row, 'data-member-role')]]
    })
    assert.deepEqual(Object.fromEntries(got), want)
    assert.equal(roleIn(memberRow(pane, 'coordinator'), 'data-member-role'), null)
  })

  test(`a worker, a verifier and a scout of one job share its cell, and its card says who verifies (${language})`, async () => {
    const { pane } = await openGraph({ members: roster() }, cleanups, { language, width: 876 })
    assert.deepEqual(cells(pane), ['hub', 'job:Reviewer', 'job:Auditor', 'job:Analyst', 'job:gardening', 'job:Verifier', 'job:Scout'])
    assert.deepEqual(antsIn(pane, 'job:Auditor').sort(), ['auditor-1', 'auditor-2', 'auditor-3'])
    const got = []
    for (const cell of cells(pane).slice(1)) {
      await click(req(pane, `[data-colony-cell-btn="${cell}"]`))
      for (const row of pane.querySelectorAll('[data-colony-card-row]')) {
        got.push([row.getAttribute('data-colony-card-row'), [textOf(req(row, '[data-colony-card-job]')), roleIn(row, 'data-colony-card-role')]])
      }
    }
    assert.deepEqual(Object.fromEntries(got), want)
  })
}

test('the search of Members still finds every verifier by role, whatever its job', async () => {
  const { env, pane } = await openMembers({ swarm: { members: roster() } })
  cleanups.push(() => env.unload())
  await type(req(pane, '[data-members-search] input'), 'verifier')
  const found = [...pane.querySelectorAll('[data-member-row]')].map((row) => row.getAttribute('data-member-row')).sort()
  assert.deepEqual(found, ['analyst-1', 'auditor-2', 'gardening-1', 'reviewer-1', 'verifier-1'])
})

for (const route of ['review', 'audit', 'code', null]) {
  test(`Replay reads the role, not the job: only the verifier judges, and its own [done] is final (${route})`, async () => {
    const done = { run_state: 'stopped', status: 'done', rule: 'latest_post_done' }
    const swarm = {
      members: [
        member('coordinator', { role: 'coordinator', status: 'idle' }),
        onRoute('maker-1', 'worker', route, 1, { ...done, state: 'accepted' }),
        onRoute('maker-2', 'worker', route, 2, { ...done, state: 'awaiting_verdict' }),
        onRoute('judge-1', 'verifier', route, 3, { ...done, state: 'done' }),
      ],
      posts: [
        { author: 'coordinator', kind: 'brief', text: 'Review @maker-1 with @judge-1' },
        { author: 'maker-1', text: '[done] built' },
        { author: 'maker-2', text: '[done] built' },
        { author: 'judge-1', text: '[done]\nACCEPT @maker-1' },
      ],
      verdicts: [{ seq: 4, by: 'judge-1', producer: 'maker-1', kind: 'accepted' }],
    }
    const { pane } = await openGraph(swarm, cleanups, { width: 876 })
    const stateOf = (name) => req(pane, `[data-colony-ant="${name}"]`).getAttribute('title').split(' · ').slice(2).join(' · ')
    await click(req(pane, '[data-replay-control="start"]'))
    await type(req(pane, '[data-replay-slider]'), '3')
    assert.equal(stateOf('maker-1'), 'Delivered · awaiting verdict from @judge-1')
    await type(req(pane, '[data-replay-slider]'), '4')
    assert.deepEqual(['maker-1', 'maker-2', 'judge-1'].map(stateOf), ['Accepted · #4', "Delivered · awaiting the Lead's verdict", 'Done'])
    await click(req(pane, `[data-colony-cell="${req(pane, '[data-colony-ant="judge-1"]').getAttribute('data-colony-ant-cell')}"]`))
    assert.equal(roleIn(req(pane, '[data-colony-card-row="judge-1"]'), 'data-colony-card-role'), route ? 'Verifier' : null)
  })
}
