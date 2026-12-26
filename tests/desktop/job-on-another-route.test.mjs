// A Member that ran on another route keeps the job it was enlisted for, with that route beside it.
// Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, memberRow, run, textOf } from './harness.mjs'
import { antsIn, mockGraphWidth, req } from './colony-port.mjs'
import { modelsHealth, openRouteMembers } from './members-route.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

// name, role, the job of the enlist, the route that ran
const SENT = [
  ['adversary-1', 'scout', 'adversary', 'deep'],
  ['adversary-2', 'verifier', 'adversary', 'review'],
  ['coder-1', 'worker', 'code', 'review'],
  ['plain-1', 'worker', null, 'deep'],
  ['plain-2', 'worker', 'fast', 'review'],
]
const roster = () => ({
  members: [
    member('coordinator', { role: 'coordinator', status: 'idle' }),
    ...SENT.map(([name, role, job, route], i) =>
      member(name, { role, option_hint: job, option: route, created_at: i + 1, subagent_id: `sa-${name}`, dispatch_recorded: true, dispatch_option: route }),
    ),
  ],
  runs: SENT.map(([name, , , route]) => run(name, { subagent_id: `sa-${name}`, requested_option: route, route_settled: true })),
})

for (const [language, route, graph] of [['en', 'Route', 'Graph'], ['pt-BR', 'Rota', 'Grafo']]) {
  const open = async () => {
    const stage = mockGraphWidth(876, cleanups)
    const health = modelsHealth('routes', { default_route: 'deep', model_routes: true })
    const { env, pane } = await openRouteMembers({ language, health, swarm: roster() })
    cleanups.push(() => env.unload())
    return { pane, stage }
  }

  test(`the Members row says the job of the enlist and the route that ran (${language})`, async () => {
    const { pane } = await open()
    const got = SENT.map(([name]) => {
      const row = memberRow(pane, name)
      return [name, textOf(req(row, '[data-member-job]')), textOf(req(row, '[data-member-route]'))]
    })
    assert.deepEqual(got, [
      ['adversary-1', 'Adversary 1', `${route}: deep`],
      ['adversary-2', 'Adversary 2', `${route}: review`],
      ['coder-1', 'Coder', `${route}: review`],
      ['plain-1', 'deep', `${route}: deep`],
      ['plain-2', 'Reviewer', `${route}: review`],
    ])
  })

  test(`the Colony puts them in the cell of their job (${language})`, async () => {
    const { pane, stage } = await open()
    await click(button(pane, graph))
    await stage.resize(876)
    assert.deepEqual(antsIn(pane, 'job:Adversary').sort(), ['adversary-1', 'adversary-2'])
    assert.deepEqual(antsIn(pane, 'job:Coder'), ['coder-1'])
    assert.deepEqual(antsIn(pane, 'job:Reviewer'), ['plain-2'])
  })
}
