// Per-Member Route text before and after dispatch, resume inheritance, no-route forms,
// Lead omission, Retired rows, and removal of free-text option_hint.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, memberRow, run, textOf } from './harness.mjs'
import { modelsHealth, openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

const routeText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-route]'))
const stampText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-stamp]'))

const dispatchRoster = [
  member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
  member('planned', { option_hint: 'code', option: 'deep', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  member('sent', { option_hint: 'code', option: 'other', subagent_id: 'sa-sent' }),
  member('sent-null', {
    option_hint: 'code',
    option: 'deep',
    subagent_id: 'sa-null',
    dispatch_recorded: true,
    dispatch_option: null,
  }),
  member('resumed', { option_hint: 'code', option: 'other', subagent_id: 'sa-res' }),
  member('new-sa', { option_hint: 'code', option: 'other', subagent_id: 'sa-2' }),
  member('null-sa', { option_hint: 'code', option: 'other' }),
  member('retired', { option_hint: 'code', run_state: 'killed', status: 'done', subagent_id: 'sa-ret' }),
]

const dispatchRuns = [
  run('sent', { subagent_id: 'sa-sent', requested_option: 'deep' }),
  run('sent-null', { subagent_id: 'sa-null', requested_option: null }),
  run('resumed', { subagent_id: 'sa-res', requested_option: 'deep', ended_at: 1_800_000_050, end_status: 'completed' }),
  run('resumed', { subagent_id: 'sa-res', requested_option: null }),
  run('new-sa', { subagent_id: 'sa-1', requested_option: 'fast', ended_at: 1_800_000_050, end_status: 'completed' }),
  run('new-sa', { subagent_id: 'sa-2', requested_option: null }),
  run('null-sa', { subagent_id: null, requested_option: 'fast', ended_at: 1_800_000_050, end_status: 'completed' }),
  run('null-sa', { subagent_id: null, requested_option: null }),
  run('retired', { subagent_id: 'sa-ret', requested_option: 'fast-high', ended_at: 1_800_000_060, end_status: 'completed' }),
]

for (const [language, prefix, plannedPrefix, noRoute, notRecorded] of [
  ['en', 'Route:', 'Planned route:', 'Route: default (general)', 'Route: not recorded yet'],
  ['pt-BR', 'Rota:', 'Rota prevista:', 'Rota: padrão (general)', 'Rota: ainda não registrada'],
]) {
  test(`${language}: Route uses recorded Run (with resume) over planned option, omits Lead, covers Retired, and hides option_hint`, async () => {
    const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
    const { env, pane } = await openRouteMembers({
      language,
      health,
      swarm: { members: dispatchRoster, runs: dispatchRuns },
    })
    try {
      // Lead row never shows a Route item; hint 'code' appears nowhere in the pane.
      assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-route]'), true, 'Lead omits [data-member-route]')
      assert.equal(textOf(pane).includes('code'), false, 'option_hint code appears nowhere in pane')

      // Planned before dispatch carries the planned prefix; sent after dispatch reads `Route: deep`.
      assert.equal(routeText(pane, 'planned'), `${plannedPrefix} deep`)
      assert.equal(
        stampText(pane, 'planned').startsWith(`${plannedPrefix} deep · 0 Runs`),
        true,
        `planned stamp: ${stampText(pane, 'planned')}`,
      )
      assert.equal(routeText(pane, 'sent'), `${prefix} deep`)
      assert.equal(stampText(pane, 'sent').startsWith(`${prefix} deep · 1 Run`), true, `sent stamp: ${stampText(pane, 'sent')}`)

      // Recorded dispatch carrying no route wins over planned option 'deep' and keeps the no-route form.
      assert.equal(routeText(pane, 'sent-null'), noRoute)

      // Resumed subagent keeps the route of its earlier Run; an unrecorded new or null subagent_id reads not recorded yet.
      assert.equal(routeText(pane, 'resumed'), `${prefix} deep`)
      assert.equal(routeText(pane, 'new-sa'), notRecorded)
      assert.equal(routeText(pane, 'null-sa'), notRecorded)

      // Retired row shows its Route item without trimming suffixes like `-high`.
      const toggle = pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
      assert.equal(toggle !== null, true, 'retired disclosure button exists')
      await click(toggle)
      assert.equal(routeText(pane, 'retired'), `${prefix} fast-high`)
    } finally {
      await cleanup()
      env.unload()
    }
  })
}

const noRouteCases = [
  [
    'named default route',
    modelsHealth('routes', { default_route: 'general', model_routes: true }),
    'Route: default (general)',
    'Planned route: default (general)',
    'Rota: padrão (general)',
    'Rota prevista: padrão (general)',
  ],
  [
    'model routes on with no default',
    modelsHealth('routes', { default_route: null, model_routes: true }),
    "Route: Lead's model",
    "Planned route: Lead's model",
    'Rota: modelo do Lead',
    'Rota prevista: modelo do Lead',
  ],
  [
    'model routes off',
    modelsHealth('subagents', { default_route: null, model_routes: false }),
    'Route: subagent model',
    'Planned route: subagent model',
    'Rota: modelo dos subagentes',
    'Rota prevista: modelo dos subagentes',
  ],
  [
    'unknown health fields',
    {},
    'Route: default',
    'Planned route: default',
    'Rota: padrão',
    'Rota prevista: padrão',
  ],
]

test('a task sent with no route (and an unplanned Member) renders all four no-route forms in en and pt-BR', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('unplanned', { option_hint: 'code', option: null, run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
    member('sent-none', {
      option_hint: 'code',
      option: 'deep',
      subagent_id: 'sa-none',
      dispatch_recorded: true,
      dispatch_option: null,
    }),
  ]
  const runs = [run('sent-none', { subagent_id: 'sa-none', requested_option: null })]

  for (const [label, health, enSent, enPlanned, ptSent, ptPlanned] of noRouteCases) {
    for (const [language, expectedSent, expectedPlanned] of [
      ['en', enSent, enPlanned],
      ['pt-BR', ptSent, ptPlanned],
    ]) {
      const { env, pane } = await openRouteMembers({ language, health, swarm: { members, runs } })
      try {
        assert.equal(routeText(pane, 'unplanned'), expectedPlanned, `${label} (${language}) before dispatch`)
        assert.equal(routeText(pane, 'sent-none'), expectedSent, `${label} (${language}) after dispatch`)
        assert.equal(textOf(pane).includes('code'), false, `${label} (${language}) hides option_hint`)
      } finally {
        await cleanup()
        env.unload()
      }
    }
  }
})
