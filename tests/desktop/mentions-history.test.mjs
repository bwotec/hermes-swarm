// Mentions full-history loading, cap/error recovery, live deltas, and Swarm isolation.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, hasButton, member, openPane, settle, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('rev-1', { role: 'verifier' })]
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const requireEl = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const makePosts = (total, overrides = {}) =>
  Array.from({ length: total }, (_, i) => overrides[i + 1] ?? { author: 'impl-1', text: `step ${i + 1}`, mentions: [], mention_all: false })

function holdMessages(env, filter = () => true) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.includes('/messages') && filter(requestPath)) {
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

async function openSwarm(swarms, title = /Ship/) {
  const env = await setup({ swarms })
  const pane = await openPane(env)
  await click(button(pane, title)); await env.tick()
  return { env, pane }
}

test('A7: loading shows status without graph; complete history shares 0 extra requests across view switches and live deltas', async () => {
  const posts = makePosts(250, { 10: { author: 'coordinator', text: '@impl-1 ancient' }, 250: { author: 'impl-1', text: '@coordinator latest' } })
  const { env, pane } = await openSwarm([{ id: 'sw1', title: 'Ship', members, posts }])
  const held = holdMessages(env)

  await click(button(pane, 'Graph')); await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual([held.count(), absent(pane, '[data-mentions-status]'), absent(pane, '[data-mentions-graph]')], [1, false, true])

  held.restore(); await held.releaseAll()
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
  assert.deepEqual([absent(pane, '[data-mentions-status]'), absent(pane, '[data-mentions-edge="coordinator->impl-1"]')], [true, false])

  env.clearCalls()
  await click(requireEl(pane, '[data-graph-view="colony"]')); await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.equal(messagesCalls(env).length, 0)

  env.backend.addPost('sw1', { author: 'coordinator', text: '@impl-1 live delta' })
  await env.tick()
  assert.equal(messagesCalls(env).length, 0)
  const countEl = pane.querySelector('[data-mentions-count="coordinator->impl-1"]')
  assert.match(countEl ? textOf(countEl) : textOf(requireEl(pane, '[data-mentions-alt]')), /\b2\b/)

  await click(button(pane, 'Overview'))
  assert.equal(absent(pane, '[data-mentions-graph]'), true, 'Mentions renders only while Graph tab is in front')
})

test('B3: hitting the history page cap renders partial graph with Load more, and Load more completes it', async () => {
  const posts = makePosts(260, { 5: { author: 'coordinator', text: '@impl-1 beyond cap' }, 260: { author: 'impl-1', text: '@coordinator tail' } })
  const { env, pane } = await openSwarm([{ id: 'sw1', title: 'Ship', members, posts }])
  const orig = env.backend.handle
  let onePerPage = true
  env.backend.handle = (requestPath, opts) => {
    if (onePerPage && requestPath.includes('/messages')) {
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

  await click(button(pane, 'Graph')); await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), 'true')
  const status = requireEl(pane, '[data-mentions-status]')
  assert.deepEqual([hasButton(status, /Load more/i), absent(pane, '[data-mentions-edge="coordinator->impl-1"]'), absent(pane, '[data-mentions-edge="impl-1->coordinator"]')], [true, true, false])

  onePerPage = false
  await click(button(status, /Load more/i))
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
  assert.deepEqual([absent(pane, '[data-mentions-status]'), absent(pane, '[data-mentions-edge="coordinator->impl-1"]')], [true, false])
})

test('B3: a /messages error renders partial graph with Retry, and Retry completes history', async () => {
  const posts = makePosts(250, { 10: { author: 'coordinator', text: '@impl-1 ancient' }, 250: { author: 'impl-1', text: '@coordinator tail' } })
  const { env, pane } = await openSwarm([{ id: 'sw1', title: 'Ship', members, posts }])
  const orig = env.backend.handle
  let fail = true
  env.backend.handle = (requestPath, opts) => { if (fail && requestPath.includes('/messages')) throw new Error('temporary failure'); return orig(requestPath, opts) }

  await click(button(pane, 'Graph')); await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), 'true')
  const status = requireEl(pane, '[data-mentions-status]')
  assert.equal(hasButton(status, /Retry/i), true)

  fail = false
  await click(button(status, /Retry/i))
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
  assert.deepEqual([absent(pane, '[data-mentions-status]'), absent(pane, '[data-mentions-edge="coordinator->impl-1"]')], [true, false])
})

test('B3: a held in-flight /messages answer from the previous Swarm never leaks into the next Swarm Mentions graph', async () => {
  const { env, pane } = await openSwarm(
    [
      { id: 'sw-a', title: 'Alpha', members: [member('coordinator', { role: 'coordinator' }), member('alpha-1')], posts: makePosts(250, { 5: { author: 'coordinator', text: '@alpha-1 secret' } }) },
      { id: 'sw-b', title: 'Beta', members: [member('coordinator', { role: 'coordinator' }), member('beta-1')], posts: [{ author: 'beta-1', text: '@coordinator hello' }] },
    ],
    /Alpha/,
  )
  const heldA = holdMessages(env, (p) => p.includes('/swarms/sw-a/messages'))
  await click(button(pane, 'Graph')); await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual([heldA.count(), absent(pane, '[data-mentions-status]')], [1, false])

  await click(button(pane, 'Swarms')); await click(button(pane, /Beta/)); await env.tick()
  await click(button(pane, 'Graph')); await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual([absent(pane, '[data-mentions-node="beta-1"]'), absent(pane, '[data-mentions-edge="beta-1->coordinator"]')], [false, false])

  await heldA.releaseAll()
  assert.deepEqual(
    [absent(pane, '[data-mentions-node="alpha-1"]'), absent(pane, '[data-mentions-edge="coordinator->alpha-1"]'), absent(pane, '[data-mentions-edge="beta-1->coordinator"]')],
    [true, true, false],
  )
})

test('B3: backfilling a middle history gap refolds Mentions instead of dropping gap posts', async () => {
  const { env, pane } = await openSwarm([{ id: 'sw1', title: 'Ship', members, posts: makePosts(100) }])
  await click(button(pane, 'Graph'))
  assert.equal(messagesCalls(env).length, 0)

  const orig = env.backend.handle
  let failDetail = true
  env.backend.handle = (p, opts) => {
    if (failDetail && p.startsWith('/swarms/sw1?')) { failDetail = false; throw new Error('transient') }
    return orig(p, opts)
  }
  await env.tick()
  env.backend.handle = orig

  for (let seq = 101; seq <= 350; seq += 1) {
    env.backend.addPost('sw1', seq === 120 ? { author: 'impl-1', text: '@rev-1 gap mention' } : { author: 'impl-1', text: `step ${seq}`, mentions: [], mention_all: false })
  }
  const held = holdMessages(env)
  await env.tick()
  await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual([held.count(), absent(pane, '[data-mentions-status]'), absent(pane, '[data-mentions-graph]')], [1, false, true])

  held.restore(); await held.releaseAll()
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
  assert.equal(absent(pane, '[data-mentions-edge="impl-1->rev-1"]'), false, 'middle-gap post #120 must fold into Mentions')
})
