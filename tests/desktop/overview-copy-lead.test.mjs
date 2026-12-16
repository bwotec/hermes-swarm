import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, openPane, setup } from './harness.mjs'

const envs = []
afterEach(cleanup)
afterEach(() => {
  for (const env of envs.splice(0)) env.unload()
})

const closedLead = member('coordinator', { role: 'coordinator', run_state: 'running', status: 'idle', rule: 'swarm_closed' })
const doneImpl = member('impl-1', { run_state: 'stopped', status: 'done', rule: 'latest_post_done' })
const doneVerifier = member('verifier', { role: 'verifier', run_state: 'stopped', status: 'done', rule: 'latest_post_done' })
const stoppedImpl = member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended' })

async function openSwarm({ id, title, state, leadSessionId, members, language }) {
  const env = await setup({
    language,
    swarms: [{ id, title, state, lead_session_id: leadSessionId, members }],
  })
  envs.push(env)
  const pane = await openPane(env)
  await click(button(pane, new RegExp(title)))
  await env.tick()
  return { env, pane }
}

const CASES = [
  {
    label: 'a closed Swarm with all workers done',
    id: 'sw-closed',
    title: 'Release checklist',
    state: 'closed',
    leadSessionId: 'lead-closed',
    members: [closedLead, doneImpl, doneVerifier],
    expected: {
      en: [
        'Swarm Board status for "Release checklist" (sw-closed): 0 working, 0 in review, 0 need attention, 2 done, 0 stopped, 0 queued.',
        'Please read the Board and decide the next step.',
      ],
      'pt-BR': [
        'Status do Swarm Board para "Release checklist" (sw-closed): 0 trabalhando, 0 em revisão, 0 precisam de atenção, 2 concluídos, 0 parados, 0 na fila.',
        'Leia o Board e decida o próximo passo.',
      ],
    },
  },
  {
    label: 'a closed Swarm with a stopped worker alongside the Lead',
    id: 'sw-closed-stopped',
    title: 'Release checklist',
    state: 'closed',
    leadSessionId: 'lead-closed-stopped',
    members: [closedLead, stoppedImpl, doneVerifier],
    expected: {
      en: [
        'Swarm Board status for "Release checklist" (sw-closed-stopped): 0 working, 0 in review, 0 need attention, 1 done, 1 stopped, 0 queued.',
        '@impl-1: Stopped (rule: run_ended)',
        'Please read the Board and decide the next step.',
      ],
      'pt-BR': [
        'Status do Swarm Board para "Release checklist" (sw-closed-stopped): 0 trabalhando, 0 em revisão, 0 precisam de atenção, 1 concluído, 1 parado, 0 na fila.',
        '@impl-1: Parado (regra: run_ended)',
        'Leia o Board e decida o próximo passo.',
      ],
    },
  },
  {
    label: 'an abandoned Swarm',
    id: 'sw-abandoned',
    title: 'Billing retries',
    state: 'abandoned',
    leadSessionId: 'lead-abandoned',
    members: [closedLead, doneImpl, doneVerifier],
    expected: {
      en: [
        'Swarm Board status for "Billing retries" (sw-abandoned): 0 working, 0 in review, 0 need attention, 2 done, 0 stopped, 0 queued.',
        'Please read the Board and decide the next step.',
      ],
      'pt-BR': [
        'Status do Swarm Board para "Billing retries" (sw-abandoned): 0 trabalhando, 0 em revisão, 0 precisam de atenção, 2 concluídos, 0 parados, 0 na fila.',
        'Leia o Board e decida o próximo passo.',
      ],
    },
  },
]

for (const [language, copyLabel] of [
  ['en', 'Copy to composer'],
  ['pt-BR', 'Copiar para o composer'],
]) {
  for (const spec of CASES) {
    test(`${language}: Copy to composer omits @coordinator on ${spec.label}`, async () => {
      const { env, pane } = await openSwarm({ ...spec, language })
      await click(button(pane, copyLabel))
      assert.equal(env.fake.composerInserts.length, 1)
      assert.equal(env.fake.submits.length, 0)
      assert.equal(env.fake.composerInserts[0].sessionId, spec.leadSessionId)
      const text = env.fake.composerInserts[0].text
      const lines = text.split('\n')
      assert.equal(lines.some((line) => line.startsWith('@coordinator:')), false, `unexpected @coordinator line:\n${text}`)
      assert.deepEqual(lines, spec.expected[language])
    })
  }
}
