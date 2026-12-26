// A job cell's hover agrees in number with its task total: one task reads singular in pt-BR
// (`0/1 concluída`), two read plural, English stays `done`, and a job without tasks keeps its
// Member count. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, member, textOf } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const hoverOf = (pane, id) => textOf(req(req(pane, `[data-colony-cell="${id}"]`), 'title'))

const swarm = () => ({
  members: [
    member('coordinator', { role: 'coordinator' }),
    member('coder-1', { option_hint: 'code', created_at: 1_800_000_010 }),
    member('rev-1', { option_hint: 'review', created_at: 1_800_000_020 }),
    member('qa-1', { option_hint: 'qa', created_at: 1_800_000_030 }),
  ],
  plan: {
    goal: 'Ship',
    threads: [
      {
        title: 'T',
        tasks: [
          { title: 'Build', owner: 'coder-1' },
          { title: 'Review A', owner: 'rev-1' },
          { title: 'Review B', owner: 'rev-1' },
        ],
      },
    ],
  },
})

const expected = {
  en: {
    'job:Coder': 'Coder · 0/1 done · Coder @coder-1',
    'job:Reviewer': 'Reviewer · 0/2 done · Reviewer @rev-1',
    'job:QA': 'QA · 1/1 live · QA @qa-1',
  },
  'pt-BR': {
    'job:Coder': 'Coder · 0/1 concluída · Coder @coder-1',
    'job:Reviewer': 'Reviewer · 0/2 concluídas · Reviewer @rev-1',
    'job:QA': 'QA · 1/1 ativos · QA @qa-1',
  },
}

for (const language of ['en', 'pt-BR']) {
  test(`a one-task job's hover agrees in number, two tasks stay plural, a job without tasks counts Members (${language})`, async () => {
    const { pane } = await openGraph(swarm(), cleanups, { language, width: 876 })
    for (const [id, text] of Object.entries(expected[language])) assert.equal(hoverOf(pane, id), text, id)
  })
}
