// A Swarm the backend no longer serves (another profile, pruned, any error) must leave the pane.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, fakeBackend, hasButton, member, mount, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const SECRET = 'alpha-only secret post'

/** Swarm A open on the Board with posts, its raw export already loaded once. */
async function openSwarmA() {
  const env = await setup({
    swarms: [
      {
        id: 'sw-a',
        title: 'Alpha',
        goal: 'alpha goal',
        members: [member('impl-1')],
        posts: [{ author: 'impl-1', text: SECRET }],
        audit: [{ id: 1, swarm_id: 'sw-a', at: 1, actor: 'lead', action: 'swarm_created', detail: {} }],
      },
    ],
  })
  const pane = await openPane(env)
  await click(button(pane, /Alpha/))
  await env.tick()
  await click(button(pane, 'Raw'))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.match(textOf(pane), new RegExp(SECRET))
  return { env, pane }
}

/** Nothing of Swarm A is on screen, the `notice` is (by default the not-found one), and no copy helper can leak A. */
async function assertGone(env, pane, notice = /was not found/) {
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.match(textOf(pane), notice)
  for (const tab of ['Overview', 'Board', 'Raw']) {
    if (!hasButton(pane, tab)) continue
    await click(button(pane, tab))
    assert.doesNotMatch(textOf(pane), /alpha goal|alpha-only|swarm_created/)
    for (const label of ['Copy to composer', 'Copy JSON (private)', 'Copy diagnostics']) if (hasButton(pane, label)) await click(button(pane, label))
  }
  const copied = [...env.fake.composerInserts.map((c) => c.text), ...env.fake.clipboard].join('\n')
  assert.doesNotMatch(copied, /alpha goal|alpha-only|swarm_created|Alpha/)
}

test('after a switch to a profile with other Swarms, Swarm A leaves the pane', async () => {
  const { env, pane } = await openSwarmA()
  const other = fakeBackend({ swarms: [{ id: 'sw-b', title: 'Beta', members: [member('impl-9')] }] })
  env.backend.handle = other.handle
  await env.tick()
  await assertGone(env, pane)
})

test('after a switch to an empty profile, Swarm A leaves the pane', async () => {
  const { env, pane } = await openSwarmA()
  env.backend.handle = fakeBackend().handle
  await env.tick()
  await assertGone(env, pane)
})

test('a Swarm pruned while open shows the not-found notice', async () => {
  const { env, pane } = await openSwarmA()
  env.backend.removeSwarm('sw-a')
  await env.tick()
  await assertGone(env, pane)
})

test('an error on the delta request clears the Swarm even while the list still has it', async () => {
  const { env, pane } = await openSwarmA()
  const handle = env.backend.handle
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.startsWith('/swarms/sw-a?')) {
      throw Object.assign(new Error('404'), { body: { detail: { code: 'not_found', message: 'gone' } } })
    }
    return handle(requestPath, opts)
  }
  await env.tick()
  await assertGone(env, pane)
})

test('a host profile switch resets the pane at once and drops answers from the old profile', async () => {
  const { env, pane } = await openSwarmA()
  env.backend.handle = fakeBackend({ swarms: [{ id: 'sw-b', title: 'Beta', members: [member('impl-9')] }] }).handle
  await act(async () => env.fake.profile.set('work'))
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(hasButton(pane, 'Board'), false, 'back on the Swarm list')
  await env.tick()
  assert.ok(hasButton(pane, /Beta/))
  assert.doesNotMatch(textOf(pane), /Alpha/)
})

test('a host connection switch resets the pane too', async () => {
  const { env, pane } = await openSwarmA()
  await act(async () => env.fake.connectionId.set('remote-1'))
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
})

const dbBusy = () => Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
const timedOut = () => Object.assign(new Error('Timed out connecting to Hermes backend'), { name: 'TimeoutError' })

/** `handle` with every read of Swarm `id` (detail, delta, raw, messages) failing with `failure`. */
const failingReads = (handle, id, failure) => (requestPath, opts) => {
  if (requestPath.startsWith(`/swarms/${id}`)) throw failure
  return handle(requestPath, opts)
}

for (const [label, failure, notice] of [
  ['a 503', dbBusy, /database is busy or unavailable/],
  ['a timeout', timedOut, /Could not reach the Swarm Board backend/],
]) {
  test(`after an untold switch, ${label} on the read of Swarm A does not keep it on screen`, async () => {
    const { env, pane } = await openSwarmA()
    const other = fakeBackend({ swarms: [{ id: 'sw-b', title: 'Beta', members: [member('impl-9')] }] })
    env.backend.handle = failingReads(other.handle, 'sw-a', failure())
    await env.tick()
    await assertGone(env, pane, notice)
    for (let i = 0; i < 3; i += 1) await env.tick()
    await assertGone(env, pane, notice)
  })
}

test('a Swarm dropped from the list while its read fails with a 503 leaves the pane on that tick', async () => {
  const { env, pane } = await openSwarmA()
  const handle = env.backend.handle
  env.backend.removeSwarm('sw-a')
  env.backend.handle = failingReads(handle, 'sw-a', dbBusy())
  await env.tick()
  await assertGone(env, pane, /database is busy or unavailable/)
})

test('a Swarm the capped list does not hold shows the retry alert on a 503 of its ordinary poll and comes back on the next good read', async () => {
  const env = await setup({
    swarms: [
      { id: 'sw-old', title: 'Old', goal: 'old goal', members: [member('impl-1')], posts: [{ author: 'impl-1', text: 'old-swarm post' }] },
      { id: 'sw-b', title: 'Beta', members: [member('impl-9')] },
    ],
  })
  // The list leaves `sw-old` out (past LIST_LIMIT), the backend still serves it by id.
  const served = env.backend.handle
  const unlisted = (requestPath, opts) => {
    const res = served(requestPath, opts)
    return res?.swarms ? { ...res, swarms: res.swarms.filter((s) => s.id !== 'sw-old') } : res
  }
  env.backend.handle = unlisted
  const card = await mount(env.contribution('transcript.directives').data.render({ attrs: { id: 'sw-old' }, sessionId: 's1', streaming: false }))
  await click(button(card, '🐜 Open the Swarm UI'))
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  await click(button(pane, 'Board'))
  await env.tick()
  assert.match(textOf(pane), /old-swarm post/)
  env.backend.handle = failingReads(unlisted, 'sw-old', dbBusy())
  for (let i = 1; i <= 3; i += 1) {
    await env.tick()
    assert.doesNotMatch(textOf(pane), /old-swarm post|old goal|impl-1/, `no Swarm content on failure ${i}`)
    assert.match(textOf(pane.querySelector('[role="alert"]')), /database is busy or unavailable/, `alert on failure ${i}`)
  }
  env.backend.handle = unlisted
  env.backend.addPost('sw-old', { author: 'impl-1', text: 'fresh-old post' })
  await env.tick()
  assert.match(textOf(pane), /fresh-old post/)
})
