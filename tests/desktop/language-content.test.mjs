// Swarm content (Board posts, Plan thread titles, Member handles) never translates when the UI language changes.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, memberRow, openPane, setup } from './harness.mjs'

afterEach(cleanup)

const MEMBER_NAME = 'Board-Members'
const THREAD_TITLE = 'Board and Members'
const POST_TEXT = 'Board Members stay untouched'

const fixtureSwarm = () => ({
  id: 'sw1',
  title: 'Content fixture',
  goal: 'Keep Swarm content untranslated',
  plan: {
    goal: 'Keep Swarm content untranslated',
    threads: [{ title: THREAD_TITLE, tasks: [{ title: 'Check Board', owner: MEMBER_NAME }] }],
  },
  members: [member(MEMBER_NAME, { last_post_seq: 1 })],
  posts: [{ author: MEMBER_NAME, text: POST_TEXT }],
})

async function renderSnapshot(language) {
  const env = await setup({ language, swarms: [fixtureSwarm()] })
  try {
    const pane = await openPane(env)
    await click(button(pane, /Content fixture/))
    await env.tick()
    const membersTab = pane.querySelector('[data-tab="members"] [data-tab-label]')?.textContent ?? ''
    const graphTab = pane.querySelector('[data-tab="graph"] [data-tab-label]')?.textContent ?? ''
    const threadTitle = pane.querySelector('[data-thread-card="thread-0"] [title]')?.textContent ?? ''
    await click(pane.querySelector('[data-tab="board"]'))
    const postText = pane.querySelector('[data-seq="1"] [data-post-body]')?.textContent ?? ''
    await click(pane.querySelector('[data-tab="members"]'))
    const memberHandle = memberRow(pane, MEMBER_NAME)?.querySelector('[data-member-head] > [data-member-handle]')?.textContent ?? ''
    return { membersTab, graphTab, threadTitle, postText, memberHandle }
  } finally {
    await cleanup()
    env.unload()
  }
}

test('Board post text, Plan thread title, and Member handle built from catalog words stay byte-identical in en and pt-BR', async () => {
  const en = await renderSnapshot('en')
  const pt = await renderSnapshot('pt-BR')

  assert.equal(en.postText, POST_TEXT)
  assert.equal(pt.postText, en.postText)
  assert.equal(en.threadTitle, THREAD_TITLE)
  assert.equal(pt.threadTitle, en.threadTitle)
  assert.equal(en.memberHandle, `@${MEMBER_NAME}`)
  assert.equal(pt.memberHandle, en.memberHandle)

  assert.equal(en.membersTab, 'Members')
  assert.equal(pt.membersTab, 'Membros')
  assert.notEqual(pt.membersTab, en.membersTab)
  assert.equal(en.graphTab, 'Graph')
  assert.equal(pt.graphTab, 'Grafo')
  assert.notEqual(pt.graphTab, en.graphTab)
})
