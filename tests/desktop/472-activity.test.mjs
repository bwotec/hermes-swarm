import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, member, memberRow, run, WALL_START_SECONDS } from './harness.mjs'
import { openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

for (const [language, expected] of [['en', 'Last active 3 min ago'], ['pt-BR', 'Última atividade há 3 min']]) {
  test(`Member row shows only recorded activity for the current Run in ${language}`, async () => {
    const { pane } = await openRouteMembers({ language, swarm: {
      members: [member('coordinator', { role: 'coordinator' }), member('coder'), member('scout')],
      runs: [
        run('coder', { last_activity_at: WALL_START_SECONDS - 180 }),
        run('scout', { last_activity_at: WALL_START_SECONDS - 120, ended_at: WALL_START_SECONDS - 60 }),
        run('scout', { last_activity_at: null }),
      ],
    } })
    const activity = (name) => memberRow(pane, name).querySelector('[data-member-activity]')?.textContent
    assert.equal(activity('coder'), expected)
    assert.equal(activity('scout'), undefined)
  })
}
