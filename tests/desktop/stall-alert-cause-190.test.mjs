// #190: the role=alert Stall banner still tells a screen reader the cause that an attention line shows.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const CAUSE = {
  en: "A Member's Run ended with unread Mentions.",
  'pt-BR': 'O Run de um Membro terminou com menções não lidas.',
}

async function openOverview(language) {
  const env = await setup({
    language,
    swarms: [
      {
        id: 'sw1',
        title: 'Ship',
        members: [
          member('impl-1', {
            status: 'needs_attention',
            run_state: 'stopped',
            reason: 'ended_with_unread',
            next_actor: 'coordinator',
          }),
        ],
        stall: {
          stalled: true,
          reason: 'ended_with_unread',
          idle_seconds: 900,
          threshold_seconds: 600,
          last_activity_at: 1,
          next_actor: 'coordinator',
        },
      },
    ],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return pane
}

test('the role=alert Stall text includes the localized cause of the attention line while the visible sentence stays hidden', async () => {
  for (const [language, cause] of Object.entries(CAUSE)) {
    const pane = await openOverview(language)
    const block = pane.querySelector('[data-overview-section="attention"][data-attention-block]')
    const banner = pane.querySelector('[data-stall-banner]')
    assert.equal(block !== null && banner !== null, true, `${language}: attention line and banner rendered`)
    assert.equal(block.querySelector('[data-attention-line][data-reason="ended_with_unread"]') !== null, true, `${language}: attention line shows the cause`)
    assert.equal(banner.getAttribute('role'), 'alert', `${language}: Stall banner is the live alert`)

    assert.equal(absent(banner, '[data-stall-reason]'), true, `${language}: visible duplicate sentence omitted`)
    const srCause = banner.querySelector('[data-stall-reason-sr]')
    assert.equal(srCause !== null, true, `${language}: hidden cause span rendered`)
    assert.equal(textOf(srCause), cause, `${language}: exact localized cause`)
    assert.equal(srCause.style.position, 'absolute', `${language}: cause is visually hidden`)
    assert.equal(srCause.style.width, '1px', `${language}: hidden width`)
    assert.equal(srCause.style.overflow, 'hidden', `${language}: hidden overflow`)
    assert.equal(textOf(banner).includes(cause), true, `${language}: alert text includes the localized cause`)
    await cleanup()
  }
})
