// Keyboard focus stays inside [data-board-feed] when a focused row leaves the window.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  absent,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  member,
  openPane,
  scrollFeed,
  setup,
  type,
} from './harness.mjs'

afterEach(cleanup)

const roster = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))

function makePosts(count, special = null) {
  return Array.from({ length: count }, (_, i) => {
    const seq = i + 1
    return special?.(seq) ?? { author: seq % 2 === 1 ? 'coordinator' : 'impl-1', text: `post ${seq}` }
  })
}

async function openBoard(posts, layout = { clientHeight: 300, postHeight: 100, fast: true }) {
  fakeFeedLayout(layout)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane, feed: el(pane, '[data-board-feed]') }
}

function assertFocusInFeed(feed, context) {
  const active = document.activeElement
  const tag = active?.tagName ?? ''
  assert.equal(active !== null && active !== document.body && tag !== 'BODY', true, `${context}: focus fell to ${tag || 'null'}`)
  assert.equal(feed.contains(active), true, `${context}: active element must be inside [data-board-feed]`)
}

test('arrival sliding past focused post #2 keeps focus inside [data-board-feed]', async () => {
  const posts = makePosts(201, (seq) => (seq === 2 ? { author: 'impl-1', text: 'see #10' } : null))
  const { env, pane, feed } = await openBoard(posts)
  assert.equal(shownSeqs(pane)[0], 2)

  const post2 = el(pane, '[data-seq="2"]')
  post2.focus()
  assert.equal(document.activeElement === post2, true, 'precondition: post #2 is focused')

  env.backend.addPost('sw1', { author: 'verifier', text: 'arrival 202' })
  await env.tick()
  assert.equal(absent(pane, '[data-seq="2"]'), true, 'arrival slid window past #2')
  assertFocusInFeed(feed, 'post #2 evicted by arrival')
})

test('arrival sliding past a focused chip inside post #2 keeps focus inside [data-board-feed]', async () => {
  const posts = makePosts(201, (seq) => (seq === 2 ? { author: 'impl-1', text: 'see #10' } : null))
  const { env, pane, feed } = await openBoard(posts)
  assert.equal(shownSeqs(pane)[0], 2)

  const chip = button(el(pane, '[data-seq="2"]'), '#10')
  chip.focus()
  assert.equal(document.activeElement === chip, true, 'precondition: #10 chip inside #2 is focused')

  env.backend.addPost('sw1', { author: 'verifier', text: 'arrival 202' })
  await env.tick()
  assert.equal(absent(pane, '[data-seq="2"]'), true, 'arrival slid window past #2')
  assertFocusInFeed(feed, 'chip inside #2 evicted by arrival')
})

test('on 400 loaded posts, jumping to #143 and scrolling until #143 leaves keeps focus inside [data-board-feed]', async () => {
  const posts = makePosts(400, (seq) => (seq === 400 ? { author: 'coordinator', text: 'see #143' } : null))
  const { pane, feed } = await openBoard(posts)

  // Load all 400 posts via search (works before and after panel-open load removal), then clear search.
  const search = el(pane, '[data-board-search]')
  await type(search, 'see #143')
  await type(search, '')
  assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [201, 400])

  const jumpBtn = button(el(pane, '[data-seq="400"]'), '#143')
  jumpBtn.focus()
  assert.equal(document.activeElement === jumpBtn, true, 'precondition: #143 chip in #400 is focused')
  await click(jumpBtn)
  assert.equal(el(pane, '[data-seq="143"]').contains(document.activeElement), true, 'precondition: focus moved to #143')

  for (let i = 0; i < 5 && !absent(pane, '[data-seq="143"]'); i += 1) {
    await scrollFeed(pane, feed.scrollHeight - feed.clientHeight)
  }
  assert.equal(absent(pane, '[data-seq="143"]'), true, 'scrolling to end slid window past #143')
  assertFocusInFeed(feed, '#143 evicted by scrolling forward')
})
