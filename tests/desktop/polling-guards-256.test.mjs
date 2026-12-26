import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, click, openPane, settle, setup, textOf } from './harness.mjs'
import { httpErr, makePosts, openSwarm, req, teardown } from './seq-jump.mjs'

afterEach(teardown)

const state = (env) => env.contribution('statusBar.right').render().props.value.store.get()
const live = (pane) => pane.querySelector('[data-live-state]')?.getAttribute('data-live-state')

// Capture the answer at request time. Release only after the host or the viewer has moved on.
function hold(env, route) {
  const handle = env.backend.handle
  let finish
  env.backend.handle = (path, opts) => {
    const answer = handle(path, opts)
    if (path.split('?')[0] !== route) return answer
    env.backend.handle = handle
    return new Promise((resolve, reject) => {
      finish = (error) => (error ? reject(error) : resolve(answer))
    })
  }
  return async (error) => {
    assert.equal(typeof finish, 'function', `${route} was in flight`)
    await act(async () => { finish(error) })
    await settle()
  }
}

test('returning to a Swarm does not reuse a full read completed after leaving it', async (t) => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', posts: makePosts(1) }] })
  t.after(() => env.unload())
  const pane = await openPane(env)
  const release = hold(env, '/swarms/sw1')
  await click(button(pane, /Ship/))
  await env.fireIntervals(1500)
  await click(button(pane, 'Swarms'))
  await release()
  const releaseSecond = hold(env, '/swarms/sw1')
  await click(button(pane, /Ship/))
  await click(button(pane, 'Board'))
  assert.doesNotMatch(textOf(pane), /post 1/)
  await releaseSecond()
  assert.match(textOf(pane), /post 1/)
})

for (const [route, outcome] of [['/swarms', 'success'], ['/swarms', 'failure'], ['/swarms/sw1', 'failure']]) {
  test(`${route} ${outcome} after unload cannot advance the list or failure count`, async () => {
    const { env } = await openSwarm()
    env.backend.addPost('sw1', { author: 'impl-1', text: 'after unload' })
    const release = hold(env, route)
    await env.tick()
    await act(async () => env.unload())
    const before = state(env)
    await release(outcome === 'failure' ? httpErr(503) : null)
    const after = state(env)
    assert.equal(after.listRev, before.listRev)
    assert.equal(after.failedPolls, before.failedPolls)
  })
}

test('a previous profile cannot mark the new one Live with a late detail answer', async () => {
  const { env, pane } = await openSwarm()
  const release = hold(env, '/swarms/sw1')
  await env.tick()
  await act(async () => env.fake.profile.set('work'))
  await release()
  assert.equal(live(pane), 'connecting')
  await env.tick()
  assert.equal(live(pane), 'live')
})

test('a list refusal from the old connection cannot raise an alert on the new one', async () => {
  const { env, pane } = await openSwarm()
  const release = hold(env, '/swarms')
  await env.tick()
  await act(async () => env.fake.connectionId.set('remote'))
  await release(httpErr(403))
  assert.equal(absent(pane, '[role="alert"]'), true)
  assert.equal(state(env).listError, null)
  await env.tick()
  assert.equal(live(pane), 'live')
})

test('a refusal on the list with nothing selected does not publish a phantom detail', async () => {
  const { env, pane } = await openSwarm()
  await click(button(pane, 'Swarms'))
  env.backend.failNext = httpErr(403)
  await env.tick()
  assert.match(textOf(pane), /refused access/)
  assert.equal(state(env).detail, null)
})

test('an unchanged revision still delivers a new Stall to the selected Overview', async () => {
  const { env, pane } = await openSwarm()
  assert.equal(absent(pane, '[data-stall-banner]'), true)
  env.backend.setStall('sw1', { stalled: true, reason: 'not_dispatched' })
  await env.tick()
  assert.equal(absent(pane, '[data-stall-banner]'), false)
})

test('a refused detail drops the cached Raw export and ignores an outstanding refresh', async () => {
  const { env, pane } = await openSwarm()
  await click(button(pane, 'Raw'))
  const release = hold(env, '/swarms/sw1/raw')
  await click(button(pane, 'Refresh'))
  const refuse = hold(env, '/swarms/sw1')
  await env.tick()
  await refuse(httpErr(403))
  assert.match(textOf(pane), /refused access/)
  await release()
  env.clearCalls()
  await env.tick()
  assert.equal(env.paths().includes('/swarms/sw1/raw'), true, 'recovery requires a fresh export')
})

test('a late Raw answer after leaving a Swarm does not populate its export cache', async () => {
  const { env, pane } = await openSwarm()
  const release = hold(env, '/swarms/sw1/raw')
  await click(button(pane, 'Raw'))
  await click(button(pane, 'Swarms'))
  await release()
  assert.equal(state(env).raw?.data ?? null, null)
})

test('a stale Raw success cannot turn into an alert on the same ID in another profile', async () => {
  const { env, pane } = await openSwarm()
  const release = hold(env, '/swarms/sw1/raw')
  await click(button(pane, 'Raw'))
  await act(async () => env.fake.profile.set('work'))
  await env.tick()
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Raw'))
  await release()
  assert.equal(absent(pane, '[role="alert"]'), true)
  assert.equal(absent(pane, '[data-raw-segment]'), false)
})

test('a late Raw refusal for another Swarm cannot cancel Load earlier on this Board', async () => {
  const swarms = [
    { id: 'sw1', title: 'Ship' },
    { id: 'sw2', title: 'Deploy', posts: makePosts(201) },
  ]
  const { env, pane } = await openSwarm({}, { swarms })
  const refuse = hold(env, '/swarms/sw1/raw')
  await click(button(pane, 'Raw'))
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Deploy/))
  await env.tick()
  await click(button(pane, 'Board'))
  const release = hold(env, '/swarms/sw2/messages')
  await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
  await refuse(httpErr(403))
  await release()
  assert.equal(state(env).history.messages[0].seq, 1)
})
