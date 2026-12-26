// Foreground return refreshes once immediately without duplicating an in-flight poll or firing when already visible.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, member, openPane, setDocumentHidden, settle, setup } from './harness.mjs'

afterEach(cleanup)

const isListPath = (p) => p === '/swarms' || p.startsWith('/swarms?')
const isDetailPath = (id) => (p) => p === `/swarms/${id}` || p.startsWith(`/swarms/${id}?`)
const hasHealth = (paths) => paths.some((p) => p === '/health' || p.startsWith('/health?'))

const swarmSpec = () => ({
  id: 'sw1',
  title: 'Alpha',
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ author: 'impl-1', text: 'first post' }],
})

test('returning to foreground on the list screen makes one /swarms request and no /health', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  await openPane(env)
  await setDocumentHidden(true)
  env.clearCalls()
  await setDocumentHidden(false)
  await settle()
  const paths = env.paths()
  assert.equal(paths.length, 1, `expected 1 request, got: ${paths.join(', ')}`)
  assert.equal(isListPath(paths[0]), true, `expected /swarms, got: ${paths[0]}`)
  assert.equal(hasHealth(paths), false, `no /health on foreground return: ${paths.join(', ')}`)
})

test('returning to foreground on an active Swarm makes one /swarms and one /swarms/<id> request, no /health', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  const pane = await openPane(env)
  await click(button(pane, /Alpha/))
  await env.tick()
  await setDocumentHidden(true)
  env.clearCalls()
  await setDocumentHidden(false)
  await settle()
  const paths = env.paths()
  assert.equal(paths.length, 2, `expected 2 requests, got: ${paths.join(', ')}`)
  assert.equal(paths.filter(isListPath).length, 1, `expected 1 /swarms, got: ${paths.join(', ')}`)
  assert.equal(paths.filter(isDetailPath('sw1')).length, 1, `expected 1 /swarms/sw1, got: ${paths.join(', ')}`)
  assert.equal(hasHealth(paths), false, `no /health on foreground return: ${paths.join(', ')}`)
})

test('an in-flight poll at foreground return suppresses a duplicate, and all Swarms are read once behind it', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  await openPane(env)
  await setDocumentHidden(true)

  const orig = env.backend.handle
  let release = null
  env.backend.handle = (reqPath, opts) => {
    if (isListPath(reqPath)) return new Promise((resolve) => { release = () => resolve(orig(reqPath, opts)) })
    return orig(reqPath, opts)
  }
  const poll = env.liveIntervals().find((t) => t.ms !== 250)
  assert.equal(typeof poll?.fn, 'function')
  const inFlight = poll.fn()
  await settle()
  assert.equal(typeof release, 'function', '/swarms poll is held in flight')

  env.clearCalls()
  await setDocumentHidden(false)
  await settle()
  assert.deepEqual(env.paths(), [], '0 new requests while poll is in flight')

  env.backend.handle = orig
  await act(async () => {
    release()
    await inFlight
  })
  await settle()
  // The active Swarms were on their way. They do not tell what ended meanwhile, so the whole list follows, once.
  assert.deepEqual(env.paths().map((path) => path.split('=')[0]), ['/swarms?rev'], 'no second round starts after in-flight poll finishes')

  // Control: once idle, a hidden -> visible return does refresh once.
  await setDocumentHidden(true)
  env.clearCalls()
  await setDocumentHidden(false)
  await settle()
  assert.equal(env.paths().length, 1, `expected 1 request when idle, got: ${env.paths().join(', ')}`)
  assert.equal(isListPath(env.paths()[0]), true)
})

test('visible-to-visible visibilitychange makes 0 requests, unlike hidden-to-visible', async () => {
  const env = await setup({ swarms: [swarmSpec()] })
  await openPane(env)

  env.clearCalls()
  await setDocumentHidden(false)
  await settle()
  assert.deepEqual(env.paths(), [], '0 requests when already visible')

  // Control: hidden -> visible triggers 1 refresh, proving the listener is active.
  await setDocumentHidden(true)
  env.clearCalls()
  await setDocumentHidden(false)
  await settle()
  assert.equal(env.paths().length, 1, `expected 1 request on hidden->visible, got: ${env.paths().join(', ')}`)
  assert.equal(isListPath(env.paths()[0]), true)

  env.clearCalls()
  await setDocumentHidden(false)
  await settle()
  assert.deepEqual(env.paths(), [], 'still 0 requests on second visible-to-visible event')
})
