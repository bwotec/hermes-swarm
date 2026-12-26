// #191: a Stall whose cause is unknown still gives the operator a next step in the Overview.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const COPY = {
  en: {
    reason: 'The cause is unknown.',
    nextStep: "Next step: cause not proven; read the Board and each Member's delegate_task result.",
  },
  'pt-BR': {
    reason: 'A causa é desconhecida.',
    nextStep: 'Próximo passo: causa não comprovada; leia o Board e o resultado de delegate_task de cada Membro.',
  },
}

async function openOverview(language, stallReason) {
  const env = await setup({
    language,
    swarms: [
      {
        id: 'sw1',
        title: 'Ship',
        // The ordinary unknown case: the only unfinished Member ran, stopped without [done],
        // and has no unread Mention; projection reports reason unknown and needs_you false.
        members: [member('impl-1', { status: 'idle', run_state: 'stopped', rule: 'run_ended' })],
        stall: {
          stalled: true,
          reason: stallReason,
          idle_seconds: 900,
          threshold_seconds: 600,
          last_activity_at: 1,
          next_actor: 'coordinator',
          needs_you: false,
        },
      },
    ],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

test('an unknown-cause Stall gives the Lead summary next step in the Overview in EN and pt-BR', async () => {
  for (const [language, copy] of Object.entries(COPY)) {
    const { env, pane } = await openOverview(language, 'unknown')
    const banner = pane.querySelector('[data-stall-banner]')
    assert.equal(banner !== null, true, `${language}: Stall banner rendered`)
    assert.equal(textOf(banner.querySelector('[data-stall-reason]')), copy.reason, `${language}: unknown reason sentence`)
    const nextStep = banner.querySelector('[data-stall-next-step]')
    assert.equal(nextStep !== null, true, `${language}: next step rendered`)
    assert.equal(textOf(nextStep), copy.nextStep, `${language}: exact next step`)
    assert.equal(textOf(banner).includes(copy.nextStep), true, `${language}: banner text includes the next step`)

    env.backend.setStall('sw1', { reason: 'ended_with_unread', next_actor: 'coordinator' })
    await env.tick()
    assert.equal(absent(banner, '[data-stall-next-step]'), true, `${language}: known cause does not get the unknown-cause next step`)
    await cleanup()
  }
})
