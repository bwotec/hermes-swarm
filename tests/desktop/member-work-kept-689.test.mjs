// The work links of a Swarm that the pane kept from an earlier visit: they come back with it, never those of another
// Swarm or owner, and nothing is asked for them before the Swarm itself was read again. Never pass a DOM node to assert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, member, memberRow, settle } from './harness.mjs'
import { issue, linksOf, openWork, pull, shownOf, workCalls } from './member-work-backend.mjs'

afterEach(cleanup)

const PLAIN = '/swarms/sw1/work'
const GITHUB = '/swarms/sw1/work?github=1'
const MINUTE = 60_000
const swarm = { members: [member('coder-1'), member('coder-2')], posts: [{}] }
const OTHER = { id: 'sw2', title: 'Other', members: [member('coder-1')], posts: [{}] }
const plain = { 'coder-1': [issue(12)] }
const github = { 'coder-1': [issue(12, { state: 'open' }), pull(40, { state: 'merged' })] }
const statesOf = (pane, name) => linksOf(pane, name).map((link) => link.getAttribute('data-work-state'))
const SEEN = [['40', '12'], ['merged', 'open']]
const seen = (pane) => [shownOf(pane, 'coder-1'), statesOf(pane, 'coder-1')]

const toList = (pane) => click(pane.querySelector('[data-crumbs] button'))
const toMembers = (pane) => click(button(pane, 'Members'))
async function back(pane, title = /Ship/) {
  await click(button(pane, title))
  await toMembers(pane)
}
/** The Swarm `Ship` with its links read, and left for the list. */
async function visited(options = {}) {
  const opened = await openWork({ swarm, plain, github, more: [OTHER], ...options })
  await toList(opened.pane)
  opened.env.clearCalls()
  return opened
}
async function answer(held, at = 0) {
  await act(async () => held[at]())
  await settle()
}
/** Every read of Swarm `sw1` that `match` accepts fails with `status`, until the returned function runs. */
function breakReads(env, status, match = (path) => path.startsWith('/swarms/sw1')) {
  const { handle } = env.backend
  env.backend.handle = async (path, opts) => {
    if (match(path)) throw Object.assign(new Error(String(status)), { status })
    return handle(path, opts)
  }
  return () => (env.backend.handle = handle)
}

test('the links come back with the Swarm, and GitHub is asked again only for others or after five minutes', async () => {
  const { env, pane, backend } = await visited()
  const held = (backend.work.heldPlain = [])
  await back(pane)
  assert.deepEqual(seen(pane), SEEN, 'before any answer')
  assert.deepEqual(workCalls(env), [PLAIN])
  await answer(held)
  assert.deepEqual([seen(pane), workCalls(env)], [SEEN, [PLAIN]])
  backend.work.heldPlain = null
  await toList(pane)
  await env.advance(5 * MINUTE)
  env.clearCalls()
  backend.work.github = { 'coder-1': [issue(12, { state: 'closed' })] }
  await back(pane)
  assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
  assert.deepEqual(seen(pane), [['12'], ['closed']])
})

test('a reference that was named while the Swarm was away joins the kept ones', async () => {
  const { env, pane, backend } = await visited()
  backend.work.plain = { 'coder-1': [issue(12), issue(77)] }
  backend.addPost('sw1', { author: 'coder-1' })
  backend.hold()
  await back(pane)
  assert.deepEqual(seen(pane), [['40', '77', '12'], ['merged', '', 'open']])
  assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
})

test('GitHub is asked again when the visit before ended without its answer', async () => {
  const { env, pane, backend } = await openWork({ swarm, plain, github, more: [OTHER], isHeld: true })
  const late = backend.work.held
  await toList(pane)
  backend.work.held = null
  await answer(late)
  env.clearCalls()
  await back(pane)
  assert.deepEqual([workCalls(env), seen(pane)], [[PLAIN, GITHUB], SEEN])
})

test('each Swarm has its own links, also when both are kept', async () => {
  const { pane, backend } = await visited()
  backend.work.plain = { 'coder-1': [issue(55)] }
  backend.work.github = null
  backend.work.heldPlain = []
  await back(pane, /Other/)
  assert.deepEqual(shownOf(pane, 'coder-1'), [], 'nothing of the Swarm before')
  await answer(backend.work.heldPlain)
  assert.deepEqual(shownOf(pane, 'coder-1'), ['55'])
  backend.work.heldPlain = []
  await toList(pane)
  await back(pane)
  assert.deepEqual(seen(pane), SEEN)
  await toList(pane)
  await back(pane, /Other/)
  assert.deepEqual(shownOf(pane, 'coder-1'), ['55'])
})

for (const [what, status] of [['does not answer', 503], ['is out of reach', 502]]) {
  test(`nothing is asked for the links while the backend ${what} (${status}), and the kept ones stay`, async () => {
    const { env, pane } = await visited()
    const restore = breakReads(env, status, (path) => path.startsWith('/swarms'))
    await back(pane)
    for (let i = 0; i < 3; i += 1) {
      await env.advance(2 * MINUTE)
      await env.tick()
    }
    assert.deepEqual([workCalls(env), seen(pane)], [[], SEEN])
    restore()
    await env.tick()
    await env.tick()
    assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
  })
}

test('nor is anything asked when the tab is opened again after the reads of an open Swarm began to fail', async () => {
  const { env, pane } = await openWork({ swarm, plain, github })
  breakReads(env, 503, (path) => path.startsWith('/swarms'))
  await env.tick()
  env.clearCalls()
  await click(button(pane, 'Overview'))
  await toMembers(pane)
  assert.deepEqual([workCalls(env), seen(pane)], [[], SEEN])
})

test('nothing is asked for the links before the read of the opened Swarm, and then at once', async () => {
  const { env, pane } = await visited()
  const { handle } = env.backend
  const held = []
  env.backend.handle = async (path, opts) => {
    if (/^\/swarms\/sw1(\?|$)/.test(path)) await new Promise((go) => held.push(go))
    return handle(path, opts)
  }
  await back(pane)
  assert.deepEqual([held.length, workCalls(env), seen(pane)], [1, [], SEEN])
  await answer(held)
  assert.deepEqual(workCalls(env), [PLAIN], 'without waiting for the next poll')
})

for (const [what, move] of [
  ['profile', (fake) => fake.profile.set('work')],
  ['connection', (fake) => fake.connectionId.set('remote')],
  ['owner of the chat', (fake) => fake.focusedSessionOwner.set({ connectionId: 'remote', profile: 'default' })],
]) {
  test(`another ${what}, and back: no link of the earlier visit is shown`, async () => {
    const { env, pane, backend } = await visited()
    const { fake } = env
    const before = [fake.profile.get(), fake.connectionId.get(), fake.focusedSessionOwner.get()]
    backend.work.heldPlain = []
    await act(async () => move(fake))
    await env.tick()
    await back(pane)
    assert.equal(memberRow(pane, 'coder-1') !== null && absent(pane, '[data-member-work]'), true)
    await act(async () => {
      fake.profile.set(before[0])
      fake.connectionId.set(before[1])
      fake.focusedSessionOwner.set(before[2])
    })
    await env.tick()
    await back(pane)
    assert.equal(memberRow(pane, 'coder-1') !== null && absent(pane, '[data-member-work]'), true, 'back again')
  })
}

test('the kept links go when the list says closed before this visit read them, those that it read stay', async () => {
  for (const isRead of [false, true]) {
    const { env, pane, backend } = await visited()
    if (!isRead) backend.work.heldPlain = []
    await back(pane)
    assert.deepEqual(seen(pane), SEEN)
    backend.work.heldPlain = []
    backend.setState('sw1', 'closed')
    await env.tick()
    assert.deepEqual(shownOf(pane, 'coder-1'), isRead ? ['40', '12'] : [])
    await cleanup()
    env.unload()
  }
})

test('the kept links go with the kept Swarm when the list says closed before its read', async () => {
  const { env, pane, backend } = await visited()
  const { handle } = env.backend
  let isHeld = true
  env.backend.handle = (path, opts) => (isHeld && /^\/swarms\/sw1\?/.test(path) ? new Promise(() => {}) : handle(path, opts))
  await back(pane)
  assert.deepEqual(seen(pane), SEEN)
  isHeld = false
  backend.work.heldPlain = []
  backend.setState('sw1', 'closed')
  await env.tick()
  await env.tick()
  assert.equal(memberRow(pane, 'coder-1') !== null && absent(pane, '[data-member-work]'), true)
})

for (const status of [401, 403]) {
  test(`a ${status} for the links of an earlier visit takes away what is kept of the Swarm`, async () => {
    const { env, pane, backend } = await openWork({ swarm, plain, github, more: [OTHER] })
    const held = (backend.work.heldPlain = [])
    backend.addPost('sw1', { author: 'coder-1' })
    const { handle } = backend
    backend.handle = async (path, opts) => {
      const res = await handle(path, opts)
      if (path === PLAIN) throw Object.assign(new Error(String(status)), { status })
      return res
    }
    await env.tick()
    assert.equal(held.length, 1)
    await toList(pane)
    await answer(held)
    env.clearCalls()
    await back(pane)
    assert.equal(env.paths().includes('/swarms/sw1'), true, 'the Swarm is read in full')
    assert.equal(absent(pane, '[data-member-work]'), true)
  })
}

for (const status of [401, 403]) {
  test(`a ${status} that comes after its read was given up leaves the kept links`, async () => {
    const { env, pane, backend } = await visited()
    const held = (backend.work.heldPlain = [])
    backend.work.fails = Object.assign(new Error(String(status)), { status })
    await back(pane)
    assert.deepEqual([held.length, seen(pane)], [1, SEEN])
    backend.work.fails = null
    await env.advance(MINUTE / 2)
    await answer(held)
    assert.deepEqual(seen(pane), SEEN)
  })
}

test('the setting turned off while the Swarm was away takes the kept links away, without a request to GitHub', async () => {
  const { env, pane, backend } = await visited()
  backend.work.enabled = false
  await env.advance(6 * MINUTE)
  env.clearCalls()
  await back(pane)
  assert.deepEqual([workCalls(env), absent(pane, '[data-member-work]')], [[PLAIN], true])
  await toList(pane)
  backend.work.enabled = true
  await back(pane)
  assert.deepEqual(seen(pane), SEEN, 'and on again counts with the next visit')
})
