import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, member, mount, openPane, setDocumentHidden, setup, textOf, unmount } from './harness.mjs'

afterEach(cleanup)

const swarm = (id, extra = {}) => ({ id, title: `Swarm ${id}`, members: [member('impl-1')], ...extra })
const timers = (env) => env.liveIntervals().map((t) => (t.ms === 250 && t.fn.name === 'step' ? 'ant' : String(t.ms))).sort()

/** Open the pane and select `id` from the list. */
async function openOn(env, id) {
  const pane = await openPane(env)
  await click(button(pane, new RegExp(`Swarm ${id}`)))
  await env.tick()
  return pane
}

test('the Swarm list is polled with its rev token and an unchanged answer is a no-op', async () => {
  const env = await setup({ swarms: [swarm('sw1')] })
  const chip = await mount(env.contribution('statusBar.right').render())
  await env.tick()
  await env.tick()
  const lists = env.paths().filter((p) => p.startsWith('/swarms') && !p.startsWith('/swarms/'))
  assert.equal(lists[0], '/swarms')
  assert.equal(lists[1], '/swarms?state=active', 'a closed pane goes on with the active ones, which have a token of their own')
  const token = env.backend.handle('/swarms?state=active').rev
  assert.equal(lists[2], `/swarms?state=active&rev=${encodeURIComponent(token)}`)
  assert.deepEqual(env.backend.handle(lists[2]), { rev: token, unchanged: true })
  assert.equal(textOf(chip), 'Swarm: 1 running', 'the unchanged answer kept the list')
})

test('the selected Swarm loads in full once, then asks only for posts after the last seq', async () => {
  const env = await setup({ swarms: [swarm('sw1', { posts: [{}, {}, {}] })] })
  await openOn(env, 'sw1')
  const rev = env.backend.swarm('sw1').rev
  env.clearCalls()
  await env.tick()
  assert.ok(env.paths().includes(`/swarms/sw1?rev=${rev}&since=3`), env.paths().join(', '))

  env.backend.addPost('sw1', { text: 'fourth' })
  env.clearCalls()
  await env.tick()
  assert.ok(env.paths().includes(`/swarms/sw1?rev=${rev}&since=3`), env.paths().join(', '))
  env.clearCalls()
  await env.tick()
  assert.ok(env.paths().includes(`/swarms/sw1?rev=${rev + 1}&since=4`), env.paths().join(', '))
})

test('a delta backlog is paged with since until has_more is false', async () => {
  const env = await setup({ swarms: [swarm('sw1', { posts: [{}, {}, {}] })] })
  await openOn(env, 'sw1')
  env.backend.addPosts('sw1', 450)
  env.clearCalls()
  await env.tick()
  const sinces = env
    .paths()
    .filter((p) => p.startsWith('/swarms/sw1?'))
    .map((p) => new URLSearchParams(p.split('?')[1]).get('since'))
  assert.deepEqual(sinces, ['3', '203', '403'])
})

test('polling runs every 1.5 s while the pane is visible and every 10 s while it is hidden', async () => {
  const env = await setup({ swarms: [swarm('sw1')] })
  await env.tick()
  assert.deepEqual(timers(env), ['10000'], 'pane closed')

  await openOn(env, 'sw1')
  assert.deepEqual(timers(env), ['1500', 'ant'], 'pane open and visible')

  await setDocumentHidden(true)
  assert.deepEqual(timers(env), ['10000'], 'window hidden')
  await setDocumentHidden(false)
  assert.deepEqual(timers(env), ['1500', 'ant'], 'window visible again')

  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
  await env.tick()
  assert.deepEqual(timers(env), ['10000'], 'pane behind another tab')
  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(true))
  await env.tick()
  assert.deepEqual(timers(env), ['1500', 'ant'])

  await act(async () => env.fake.lastWorkspace().options.onClose())
  await env.tick()
  assert.deepEqual(timers(env), ['10000'], 'pane closed by the user')
})

test('a pane the host mounts without the open call polls at the visible cadence', async () => {
  const env = await setup({ swarms: [swarm('sw1', { posts: [{}] })] })
  await openOn(env, 'sw1')
  const workspace = env.fake.lastWorkspace()
  // The host closes the pane (onClose, then the content unmounts) ...
  await act(async () => workspace.options.onClose())
  const first = document.querySelector('[data-swarm-board-pane]').parentElement
  await unmount(first)
  await env.tick()
  assert.deepEqual(timers(env), ['10000'], 'closed')

  // ... and later restores it on screen by mounting its content, with no open call.
  const opened = env.fake.workspaces.length
  env.clearCalls()
  await mount(workspace.options.render())
  await env.tick()
  assert.equal(env.fake.workspaces.length, opened, 'openWorkspace was not called again')
  assert.deepEqual(timers(env), ['1500', 'ant'], 'mounted and visible')
  assert.ok(env.paths().some((p) => p.startsWith('/swarms/sw1')), 'the detail poll is active')
})

test('a mounted pane whose zone shows another tab stays at the hidden cadence', async () => {
  const env = await setup({ swarms: [swarm('sw1', { posts: [{}] })] })
  await openOn(env, 'sw1')
  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
  await env.tick()
  assert.deepEqual(timers(env), ['10000'])
})

test('Swarm detail polling pauses while no Swarm is active', async () => {
  const env = await setup({ swarms: [swarm('sw1', { state: 'closed', posts: [{}] })] })
  await openOn(env, 'sw1')
  assert.deepEqual(timers(env), ['10000'])
  env.clearCalls()
  await env.tick()
  await env.tick()
  assert.equal(env.paths().filter((p) => p.startsWith('/swarms/sw1')).length, 0, env.paths().join(', '))
})

test('a Swarm that closes is fetched once more, then its polling pauses', async () => {
  const env = await setup({ swarms: [swarm('sw1', { posts: [{}] })] })
  await openOn(env, 'sw1')
  env.backend.setState('sw1', 'closed')
  env.clearCalls()
  await env.tick()
  assert.equal(env.paths().filter((p) => p.startsWith('/swarms/sw1')).length, 1, env.paths().join(', '))
  env.clearCalls()
  await env.tick()
  assert.equal(env.paths().filter((p) => p.startsWith('/swarms/sw1')).length, 0, env.paths().join(', '))
  assert.deepEqual(timers(env), ['10000'])
})

test('a failed request does not stop polling; the next tick recovers', async () => {
  const env = await setup({ swarms: [swarm('sw1')] })
  await env.tick()
  env.backend.failNext = Object.assign(new Error('503 db_unavailable'), {
    status: 503,
    body: { detail: { code: 'db_unavailable', message: 'locked' } },
  })
  await env.tick()
  env.clearCalls()
  await env.tick()
  assert.ok(env.paths().some((p) => p.startsWith('/swarms')))
  assert.deepEqual(timers(env), ['10000'])
})

test('polling never uses ctx.socket and every timer and listener is gone after unload', async () => {
  const env = await setup({ swarms: [swarm('sw1')] })
  await openOn(env, 'sw1')
  await setDocumentHidden(true)
  await act(async () => env.unload())
  assert.equal(env.liveIntervals().length, 0)
  assert.equal(env.liveTimeouts().length, 0)
  assert.equal(env.liveListeners().length, 0)
  env.clearCalls()
  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
  await setDocumentHidden(false)
  assert.equal(env.liveIntervals().length, 0, 'no timer re-created after unload')
  assert.equal(env.calls.length, 0)
})
