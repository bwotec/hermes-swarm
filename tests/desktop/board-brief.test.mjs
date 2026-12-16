import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const BRIEF = 'Own parser.py; hand off to @verifier when tests pass.'
const MEMBERS = [member('coordinator', { role: 'coordinator' }), member('impl-1', { brief_seq: 1 }), member('verifier', { role: 'verifier' })]
const POSTS = [{ author: 'coordinator', kind: 'brief', text: BRIEF, mentions: ['impl-1', 'verifier'], mention_all: false, refs: [] }]

for (const [language, kindLabel] of [['en', 'brief'], ['pt-BR', 'briefing']]) {
  test(`Board renders a public brief post in ${language}`, async () => {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship briefs', members: MEMBERS, posts: POSTS }] })
    const pane = await openPane(env)
    await click(button(pane, /Ship briefs/))
    await env.tick()
    await click(button(pane, 'Board'))
    const post = pane.querySelector('[data-seq="1"]')
    assert.equal(textOf(post.querySelector('[data-post-kind]')), kindLabel)
    assert.match(textOf(post.querySelector('[data-post-routing]')), /@impl-1.*@verifier/)
    assert.equal(textOf(post.querySelector('[data-post-body]')), BRIEF)
  })
}
