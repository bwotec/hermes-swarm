// Mentions Retry and Load more keep keyboard focus inside the Mentions view while and after history loads.
// Focused-button activation in jsdom (focus, then click), not a physical keyboard or screen reader.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { req as requireEl } from './colony-port.mjs'
import { button, cleanup, click, member, openPane, settle, setup } from './harness.mjs'

afterEach(cleanup)

const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('rev-1', { role: 'verifier' })]
const makePosts = (total, overrides = {}) =>
  Array.from({ length: total }, (_, i) => overrides[i + 1] ?? { author: 'impl-1', text: `step ${i + 1}`, mentions: [], mention_all: false })

function holdMessages(env) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.includes('/messages')) {
      const answer = orig(requestPath, opts)
      return new Promise((resolve) => held.push(() => resolve(answer)))
    }
    return orig(requestPath, opts)
  }
  return {
    count: () => held.length,
    restore() { env.backend.handle = orig },
    async releaseAll() { for (const go of held.splice(0)) go(); await settle() },
  }
}

/** Where focus sits, as plain values: inside the Graph tab, and which Mentions part holds it. */
function focusPlace(pane) {
  const active = pane.ownerDocument.activeElement
  const tab = requireEl(pane, '[data-graph-tab]')
  const inView = Boolean(active && active !== pane.ownerDocument.body && tab.contains(active))
  const part = !inView ? 'outside'
    : active.hasAttribute('data-mentions-status') ? 'status'
      : active.hasAttribute('data-mentions-graph') ? 'graph'
        : active.tagName === 'BUTTON' ? `button:${active.textContent.trim()}`
          : active.tagName
  return { inView, part }
}

async function openMentions(env) {
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick()
  await click(button(pane, 'Graph')); await click(requireEl(pane, '[data-graph-view="mentions"]'))
  return pane
}

function capPages(env) {
  const orig = env.backend.handle
  const state = { onePerPage: true }
  env.backend.handle = (requestPath, opts) => {
    if (state.onePerPage && requestPath.includes('/messages')) {
      const before = Number(new URL(requestPath, 'http://plugin.invalid').searchParams.get('before_seq'))
      const swarm = env.backend.swarm('sw1')
      const post = swarm.posts.find((p) => p.seq === before - 1)
      return {
        id: swarm.id, rev: swarm.rev, head_seq: swarm.posts.length, before_seq: before, limit: 1,
        messages: post ? [post] : [], has_more: before - 1 > 1, next_before_seq: before - 1 > 1 ? before - 1 : null,
      }
    }
    return orig(requestPath, opts)
  }
  return state
}

test('198: pressing Load more keeps focus in the Mentions view during and after the load', async () => {
  const posts = makePosts(260, { 5: { author: 'coordinator', text: '@impl-1 beyond cap' }, 260: { author: 'impl-1', text: '@coordinator tail' } })
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pages = capPages(env)
  const pane = await openMentions(env)
  const loadMore = button(requireEl(pane, '[data-mentions-status]'), /Load more/i)

  pages.onePerPage = false
  const held = holdMessages(env)
  loadMore.focus()
  assert.deepEqual(focusPlace(pane), { inView: true, part: 'button:Load more' })
  await click(loadMore)
  assert.equal(held.count() > 0, true, 'the load is in flight')
  assert.deepEqual(focusPlace(pane), { inView: true, part: 'status' })

  held.restore(); await held.releaseAll()
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
  assert.deepEqual(focusPlace(pane), { inView: true, part: 'graph' })
})

test('198: pressing Retry keeps focus in the Mentions view during and after the load', async () => {
  const posts = makePosts(250, { 10: { author: 'coordinator', text: '@impl-1 ancient' }, 250: { author: 'impl-1', text: '@coordinator tail' } })
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const orig = env.backend.handle
  let fail = true
  env.backend.handle = (requestPath, opts) => { if (fail && requestPath.includes('/messages')) throw new Error('temporary failure'); return orig(requestPath, opts) }
  const pane = await openMentions(env)
  const retry = button(requireEl(pane, '[data-mentions-status]'), /Retry/i)

  fail = false
  const held = holdMessages(env)
  retry.focus()
  await click(retry)
  assert.equal(held.count() > 0, true, 'the load is in flight')
  assert.deepEqual(focusPlace(pane), { inView: true, part: 'status' })

  held.restore(); await held.releaseAll()
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
  assert.deepEqual(focusPlace(pane), { inView: true, part: 'graph' })
})

test('198: a Retry that fails again lands focus on the new Retry button', async () => {
  const posts = makePosts(250, { 10: { author: 'coordinator', text: '@impl-1 ancient' } })
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const orig = env.backend.handle
  env.backend.handle = (requestPath, opts) => { if (requestPath.includes('/messages')) throw new Error('still failing'); return orig(requestPath, opts) }
  const pane = await openMentions(env)
  const retry = button(requireEl(pane, '[data-mentions-status]'), /Retry/i)
  retry.focus()
  await click(retry)
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), 'true')
  assert.deepEqual(focusPlace(pane), { inView: true, part: 'button:Retry' })
})

test('198: focus the user moves elsewhere while history loads stays where the user put it', async () => {
  const posts = makePosts(250, { 10: { author: 'coordinator', text: '@impl-1 ancient' } })
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const orig = env.backend.handle
  let fail = true
  env.backend.handle = (requestPath, opts) => { if (fail && requestPath.includes('/messages')) throw new Error('temporary failure'); return orig(requestPath, opts) }
  const pane = await openMentions(env)
  const retry = button(requireEl(pane, '[data-mentions-status]'), /Retry/i)

  fail = false
  const held = holdMessages(env)
  retry.focus()
  await click(retry)
  const hideSwitch = requireEl(pane, '[data-mentions-toggle="hide-retired"]')
  hideSwitch.focus()
  held.restore(); await held.releaseAll()
  assert.equal(pane.ownerDocument.activeElement === hideSwitch, true, 'focus stays on the switch the user chose')
})
