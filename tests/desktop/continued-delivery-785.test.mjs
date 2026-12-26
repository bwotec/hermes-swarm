// A Member that delivered, was continued and ended without a new post. The row is the one that the engine
// sends for it. It is drawn as a delivery that waits for the Lead, and nothing says that a new `[done]` was posted.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, click, cleanup, member, memberRow, openMembers, run, textOf } from './harness.mjs'

afterEach(cleanup)

const T = 1_800_000_000
const post = (seq, author, text, at) => ({ seq, author, text, created_at: T + at })
const POSTS = [
  post(1, 'coordinator', 'The plan is ready.', 0),
  post(2, 'coder-1', '[done] The parser is ready.', 100),
  post(3, 'coordinator', 'ACCEPT @coder-1', 200),
]
// The stored flag stays: the ACCEPT was unread when the second Run ended.
const RUNS = [
  run('coder-1', { started_at: T, ended_at: T + 110, end_status: 'completed', ended_with_unread: false }),
  run('coder-1', { started_at: T + 202, ended_at: T + 800, end_status: 'completed', ended_with_unread: true }),
]
const swarm = () => ({
  plan: { threads: [{ title: 'Import', tasks: [{ title: 'Parser', owner: 'coder-1' }] }] },
  posts: POSTS,
  runs: RUNS,
  members: [
    member('coordinator', { role: 'coordinator', state: 'lead', last_post_seq: 3 }),
    member('coder-1', {
      run_state: 'stopped',
      status: 'done',
      rule: 'latest_post_done',
      state: 'awaiting_verdict',
      waiting_on: ['coordinator'],
      verdict: { kind: 'none', seq: null, by: [], pending: [] },
      last_post_seq: 2,
      last_post_preview: '[done] The parser is ready.',
    }),
  ],
})
const WORDS = {
  en: { state: "Delivered · awaiting the Lead's verdict", ask: '@coder-1 waits on @coordinator: The parser is ready.', overview: 'Overview', graph: 'Graph', hub: 'Waiting: 1 verdict' },
  'pt-BR': { state: 'Entregue · aguardando o veredito do Lead', ask: '@coder-1 aguarda @coordinator: The parser is ready.', overview: 'Visão geral', graph: 'Grafo', hub: 'Aguardando: 1 veredito' },
}

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: Members, Overview and Graph show a delivery that waits, and no alarm`, async () => {
    const { pane } = await openMembers({ language, swarm: swarm() })
    const row = memberRow(pane, 'coder-1')
    assert.equal(textOf(row.querySelector('[data-member-control="status"]')), words.state)
    assert.equal(absent(row, '[data-ended-unread]'), true, 'no line about unread Mentions')
    assert.equal(row.querySelector('[data-ant-mark]').getAttribute('data-ant-mark'), 'pending')

    await click(button(pane, words.overview))
    for (const alarm of ['[data-overview-section="attention"]', '[data-stall-banner]']) assert.equal(absent(pane, alarm), true, alarm)
    const ask = pane.querySelector('[data-thread-ask="delivery"]')
    assert.equal(ask.querySelector('[data-ask-seq]').getAttribute('data-ask-seq'), '2', 'the `[done]` that is there')
    assert.ok(textOf(ask).startsWith(words.ask), textOf(ask))

    await click(button(pane, words.graph))
    assert.equal(pane.querySelector('[data-colony-ant="coder-1"] [data-ant-mark]').getAttribute('data-ant-mark'), 'pending')
    assert.equal(textOf(pane.querySelector('[data-colony-hub-line]')), words.hub)
  })
}
