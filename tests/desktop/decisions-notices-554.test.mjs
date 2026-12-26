// The notices above the list stay short, however many Decisions they are about: one line per kind
// of result. jsdom has no layout, so these count lines; the list's height is checked in a real browser.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, click, textOf } from './harness.mjs'
import { decision, openDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const answered = { status: 'answered', answer: { choice: 'B', followed_recommendation: false, note: null }, answer_seq: 1, answered_at: 1_800_000_500, lead_read: true }

test('closing a Swarm with 50 chosen Decisions says so in one line, and each one stays in Withdrawn', async () => {
  for (const [language, line] of [
    ['en', 'D1, D2, D3, D4 +46 were withdrawn, so your choices were not used.'],
    ['pt-BR', 'D1, D2, D3, D4 +46 foram retiradas, então suas escolhas não foram usadas.'],
  ]) {
    const { env, api, pane } = await openDecisions(range(50), { language })
    await click(bar(pane, 'all'))
    for (let n = 1; n <= 50; n += 1) api.withdraw(n, 'Swarm closed')
    env.backend.swarm('sw1').state = 'closed'
    await env.tick()
    assert.equal(status(pane), line)
    await click(pane.querySelector('[data-decisions-group="withdrawn"] button'))
    assert.equal(pane.querySelectorAll('[data-decisions-group="withdrawn"] [data-decision]').length, 50)
    await cleanup()
    env.unload()
  }
})

test('a Send of 50 whose items ended elsewhere gives one line per kind of result', async () => {
  for (const [language, lines] of [
    ['en', [
      '2 answers saved: D49, D50.',
      'D1, D2, D3, D4 +16 were withdrawn, so your choices were not used.',
      'D21, D22, D23, D24 +15 were already answered, so your choices were not used.',
      'D40, D41, D42, D43 +5 changed while you were choosing. Look at them again.',
    ]],
    ['pt-BR', [
      '2 respostas salvas: D49, D50.',
      'D1, D2, D3, D4 +16 foram retiradas, então suas escolhas não foram usadas.',
      'D21, D22, D23, D24 +15 já tinham resposta, então suas escolhas não foram usadas.',
      'D40, D41, D42, D43 +5 mudaram enquanto você escolhia. Veja de novo.',
    ]],
  ]) {
    const { env, api, pane } = await openDecisions(range(50), { language })
    await click(bar(pane, 'all'))
    api.onSend = () => {
      api.onSend = null
      for (let n = 1; n <= 48; n += 1) {
        if (n <= 20) api.withdraw(n)
        else api.patch(n, n < 40 ? answered : { rev: 2 })
      }
    }
    await click(bar(pane, 'send'))
    const said = status(pane)
    for (const line of lines) assert.equal(said.split(line).length, 2, `${language}: once: ${line}\n${said}`)
    assert.equal(said.match(/D\d+/g).length, 2 + 3 * 4, `${language}: no other id is listed`)
    await cleanup()
    env.unload()
  }
})

test('one Decision is still said in the singular, and results found by a poll and by a Send share a line', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  await click(bar(pane, 'all'))
  api.withdraw(3)
  await env.tick()
  assert.equal(status(pane), 'D3 was withdrawn, so your choice was not used.')
  api.withdraw(1)
  api.patch(2, answered)
  await env.tick()
  assert.equal(status(pane), 'D1, D3 were withdrawn, so your choices were not used. D2 was already answered, so your choice was not used.')
})
