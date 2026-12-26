// The Board opens on the newest post, follows new posts while the viewer is at the bottom, and
// never moves a viewer who scrolled up, jumped to a #seq or loaded earlier posts.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, fakeFeedLayout, hasButton, member, openPane, scrollFeed, setup } from './harness.mjs'

afterEach(cleanup)

const POST = 100
const VIEW = 300

async function board(count) {
  fakeFeedLayout({ clientHeight: VIEW, postHeight: POST })
  const posts = Array.from({ length: count }, (_, i) => ({ author: 'impl-1', text: i === count - 1 ? 'see #2' : `post ${i + 1}` }))
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')], posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship the parser/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane, feed: () => pane.querySelector('[data-board-feed]') }
}

const bottom = (feed) => feed.scrollHeight - feed.clientHeight
const offsetInFeed = (pane, seq) => {
  const post = pane.querySelector(`[data-seq="${seq}"]`)
  if (!post) throw new Error(`missing [data-seq="${seq}"]`)
  return post.getBoundingClientRect().top - pane.querySelector('[data-board-feed]').getBoundingClientRect().top
}

test('the Board opens scrolled to the newest post at the top', async () => {
  const { feed } = await board(10)
  assert.ok(feed(), 'the feed is its own scroll container')
  assert.ok(bottom(feed()) > 0, 'the feed overflows its viewport')
  assert.equal(feed().scrollTop, 0)
})

test('while the viewer is at the top, new posts keep the view at the newest post', async () => {
  const { env, feed } = await board(10)
  for (let i = 0; i < 3; i += 1) env.backend.addPost('sw1', { author: 'impl-1', text: `live ${i}` })
  await env.tick()
  assert.equal(feed().scrollTop, 0)
})

test('a viewer who scrolled down keeps their post in place on new posts, and can jump to the latest', async () => {
  const { env, pane, feed } = await board(10)
  await scrollFeed(pane, 200)
  assert.equal(offsetInFeed(pane, 8), 0, 'reading #8 at the top of the viewport')
  env.backend.addPost('sw1', { author: 'impl-1', text: 'live' })
  await env.tick()
  assert.equal(offsetInFeed(pane, 8), 0, 'the reading post is not moved by new posts above')
  assert.equal(feed().scrollTop, 300, 'scrollTop moved by the new post above')
  await click(button(pane, /^Latest/))
  assert.equal(feed().scrollTop, 0)
  assert.equal(hasButton(pane, /^Latest/), false, 'the control leaves once at the newest edge')
})

test('a #seq jump is not undone by posts that arrive after it', async () => {
  const { env, pane, feed } = await board(10)
  await click(button(pane.querySelector('[data-seq="10"]'), '#2'))
  const jumped = feed().scrollTop
  assert.ok(jumped > 0, 'the jump moved the view away from the newest edge')
  const offset = offsetInFeed(pane, 2)
  env.backend.addPost('sw1', { author: 'impl-1', text: 'live' })
  await env.tick()
  assert.equal(offsetInFeed(pane, 2), offset, 'the jumped-to post stays at its offset')
  assert.equal(feed().scrollTop, jumped + POST, 'scrollTop moved by the new post above')
})

test('"Load earlier" keeps the post the viewer was reading in place', async () => {
  const { env, pane, feed } = await board(250)
  await scrollFeed(pane, bottom(feed()))
  const feedEl = feed()
  const readerNode = [...pane.querySelectorAll('[data-seq]')].find(
    (node) => node.getBoundingClientRect().bottom > feedEl.getBoundingClientRect().top,
  )
  if (!readerNode) throw new Error('missing reading post')
  const reader = readerNode.getAttribute('data-seq')
  const firstBefore = pane.querySelector('[data-seq]').getAttribute('data-seq')
  const offsetBefore = offsetInFeed(pane, reader)
  await click(button(pane, 'Load earlier'))
  const firstAfter = Number(pane.querySelector('[data-seq]').getAttribute('data-seq'))
  assert.ok(firstAfter < Number(firstBefore), 'the window moved to older posts')
  assert.equal(offsetInFeed(pane, reader), offsetBefore, `post #${reader} stays where it was`)
  env.backend.addPost('sw1', { author: 'impl-1', text: 'live' })
  await env.tick()
  assert.equal(offsetInFeed(pane, reader), offsetBefore, 'and a new post does not pull the view')
})
