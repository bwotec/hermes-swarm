// The stage of the Plan, right under the goal in the Overview.
// Never pass a DOM node (or a container holding one) to any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const LINE = '[data-overview-stage]'
const goal = { title: 'Order cakes on the site', summary: 'The customer pays and gets a receipt.' }

async function openOverview(plan, language = 'en') {
  const env = await setup({
    swarms: [
      {
        id: 'sw1',
        title: 'Cakes',
        plan,
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { last_post_seq: 1 })],
        posts: [{ author: 'impl-1', text: 'Working on it' }],
      },
    ],
    language,
  })
  const pane = await openPane(env)
  await click(button(pane, /Cakes/))
  await env.tick()
  return { env, pane }
}

for (const [language, words] of [
  ['en', 'Review, stage 3 of 3'],
  ['pt-BR', 'Review, etapa 3 de 3'],
]) {
  test(`the stage stands right under the goal, and leaves with the Plan field (${language})`, async () => {
    const { env, pane } = await openOverview({ goal, stage: { name: 'Review', position: 3, total: 3 } }, language)
    const line = pane.querySelector(LINE)
    assert.equal(textOf(line), words)
    assert.equal(line.closest('[data-overview-section]').getAttribute('data-overview-section'), 'goal')
    const under = pane.querySelector('[data-overview-goal-summary]')
    assert.equal(under.nextElementSibling.contains(line), true)

    env.backend.setPlan('sw1', { goal })
    await env.tick()
    assert.equal(absent(pane, LINE), true)
    assert.equal(under.nextElementSibling.textContent, language === 'en' ? 'Copy to composer' : 'Copiar para o composer')
  })
}

test('a long name is cut before the number, with its whole text in the page and in the tip', async () => {
  const name = 'Check every screen with the people who answer the phone in the shop'
  const { pane } = await openOverview({ goal, stage: { name, position: 2, total: 12 } })
  const line = pane.querySelector(LINE)
  assert.equal(textOf(line), `${name}, stage 2 of 12`)
  assert.equal(line.closest('[data-tip]').getAttribute('data-tip'), `${name}, stage 2 of 12`)
  const [cut, number] = line.children
  assert.deepEqual([cut.style.textOverflow, cut.style.overflow, cut.style.minWidth], ['ellipsis', 'hidden', '0px'])
  assert.equal(number.style.flex, '0 0 auto')
})

test('a stored Plan with another stage field opens and shows no stage', async () => {
  const others = [
    'beta',
    3,
    null,
    ['Review', 3, 3],
    {},
    { name: 'Review' },
    { name: ' ', position: 1, total: 3 },
    { name: 'Review', position: 4, total: 3 },
    { name: 'Review', position: 0, total: 3 },
    { name: 'Review', position: '3', total: 3 },
    { name: 'Review', position: 1.5, total: 3 },
  ]
  const { env, pane } = await openOverview({ goal })
  for (const stage of others) {
    env.backend.setPlan('sw1', { goal, stage })
    await env.tick()
    assert.equal(textOf(pane.querySelector('[data-overview-goal]')), goal.title)
    assert.equal(absent(pane, LINE), true, JSON.stringify(stage))
  }
})
