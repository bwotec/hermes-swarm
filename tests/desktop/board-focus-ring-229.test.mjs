// The post that takes keyboard focus after its focused neighbour leaves the window draws the same
// focus ring a jumped-to post draws, from host theme variables only; pointer focus draws none.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, act, button, cleanup, click, fakeFeedLayout, member, openPane, setup } from './harness.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}
const focusOn = (node) => act(async () => node.focus())
const ringOf = (node) => ({ outline: node.style.outline, outlineOffset: node.style.outlineOffset })
const NO_RING = { outline: 'none', outlineOffset: '' }

function makePosts(count, special = null) {
  return Array.from({ length: count }, (_, i) => {
    const seq = i + 1
    return special?.(seq) ?? { author: seq % 2 === 1 ? 'coordinator' : 'impl-1', text: `post ${seq}` }
  })
}

async function openBoard(posts) {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100, fast: true })
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

/** Make every element report `:focus-visible`, as a browser does once the last focus move came from the keyboard. */
function keyboardModality() {
  const proto = window.Element.prototype
  const matches = proto.matches
  proto.matches = function (selector) {
    return selector === ':focus-visible' || matches.call(this, selector)
  }
  return () => {
    proto.matches = matches
  }
}

/** The ring a post draws today when a `#seq` jump lands on it. */
async function jumpRing() {
  const { pane } = await openBoard(makePosts(20, (seq) => (seq === 20 ? { author: 'coordinator', text: 'see #12' } : null)))
  await click(button(el(pane, '[data-seq="20"]'), '#12'))
  const target = el(pane, '[data-seq="12"]')
  assert.equal(target.getAttribute('data-focused'), 'true', 'precondition: the jump landed on #12')
  const ring = ringOf(target)
  await cleanup()
  return ring
}

test('the post focused after a keyboard-focused post is evicted draws the jump ring, and loses it on blur', async () => {
  const ref = await jumpRing()
  assert.match(ref.outline, /^2px solid var\(--[a-z-]+(, var\(--[a-z-]+\))?\)$/, 'the jump ring uses theme variables only')

  const restore = keyboardModality()
  try {
    const { env, pane } = await openBoard(makePosts(201))
    const post2 = el(pane, '[data-seq="2"]')
    await focusOn(post2)
    assert.equal(document.activeElement === post2, true, 'precondition: post #2 has keyboard focus')

    env.backend.addPost('sw1', { author: 'verifier', text: 'arrival 202' })
    await env.tick()
    assert.equal(absent(pane, '[data-seq="2"]'), true, 'precondition: the arrival slid the window past #2')
    const post3 = el(pane, '[data-seq="3"]')
    assert.equal(document.activeElement === post3, true, 'precondition: focus moved to the nearest post, #3')
    assert.deepEqual(ringOf(post3), ref, 'the post that took focus after the eviction draws the jump ring')
    assert.equal(post3.getAttribute('data-focused'), null, 'it is not marked as a jump target')

    await focusOn(el(pane, '[data-board-search]'))
    assert.deepEqual(ringOf(post3), NO_RING, 'the ring goes when focus leaves the post')
  } finally {
    restore()
  }
})

test('a post focused by the pointer draws no ring', async () => {
  const { pane } = await openBoard(makePosts(5))
  const post2 = el(pane, '[data-seq="2"]')
  await focusOn(post2)
  assert.equal(document.activeElement === post2, true, 'precondition: post #2 has focus')
  assert.deepEqual(ringOf(post2), NO_RING, 'pointer focus keeps the post without a ring')
})

test('a keyboard-focused post draws the jump ring, and leaves it to its own reference chip when that takes focus', async () => {
  const ref = await jumpRing()
  const restore = keyboardModality()
  try {
    const { pane } = await openBoard(makePosts(5, (seq) => (seq === 4 ? { author: 'impl-1', text: 'see #1' } : null)))
    const post4 = el(pane, '[data-seq="4"]')
    await focusOn(post4)
    assert.deepEqual(ringOf(post4), ref, 'a keyboard-focused post draws the jump ring')
    await focusOn(button(post4, '#1'))
    assert.deepEqual(ringOf(post4), NO_RING, 'the post drops its ring while its chip holds focus')
  } finally {
    restore()
  }
})
