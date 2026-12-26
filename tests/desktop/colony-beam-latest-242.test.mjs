// When several posts arrive in one poll, the Colony draws the beams of the newest one, and they carry
// its seq. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, member, textOf } from './harness.mjs'
import { assertJoins, openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const beamKeys = (pane) =>
  [...pane.querySelectorAll('[data-beam]')].map((el) => `${el.getAttribute('data-beam')}#${el.getAttribute('data-beam-seq')}`).sort()

const threeCells = () => ({
  members: [
    member('coordinator', { role: 'coordinator' }),
    member('coder-1', { option_hint: 'code', status: 'working' }),
    member('rev-1', { option_hint: 'review', status: 'review' }),
  ],
  plan: {
    goal: 'Ship',
    threads: [{ title: 'T', tasks: [{ title: 'Build', owner: 'coder-1' }, { title: 'Check', owner: 'rev-1' }] }],
  },
  posts: [{ author: 'coordinator', text: '@coder-1 kick off' }],
})

test('two posts A->B in one poll give one beam carrying the later post', async () => {
  const { env, pane } = await openGraph(threeCells(), cleanups, { width: 876 })
  assert.deepEqual(beamKeys(pane), [], 'a post that was there before the map opened has no beam')

  env.backend.addPost('sw1', { author: 'coder-1', text: '@rev-1 first draft' })
  env.backend.addPost('sw1', { author: 'coder-1', text: '@rev-1 second draft' })
  await env.tick()

  assert.deepEqual(beamKeys(pane), ['coder-1->rev-1#3'])
})

test('A->B twice and A->C once in one poll: only A->C, the newest, has a beam', async () => {
  const { env, pane } = await openGraph(threeCells(), cleanups, { width: 876 })

  env.backend.addPost('sw1', { author: 'coder-1', text: '@rev-1 first draft' })
  env.backend.addPost('sw1', { author: 'coder-1', text: '@rev-1 second draft' })
  env.backend.addPost('sw1', { author: 'coder-1', text: '@coordinator heads up' })
  await env.tick()

  assert.deepEqual(beamKeys(pane), ['coder-1->coordinator#4'])

  env.backend.addPost('sw1', { author: 'coder-1', text: '@rev-1 @coordinator both' })
  await env.tick()
  assert.deepEqual(beamKeys(pane), ['coder-1->coordinator#5', 'coder-1->rev-1#5'])
  const paths = [...pane.querySelectorAll('[data-beam] path')].map((el) => el.getAttribute('d'))
  assert.equal(new Set(paths).size, 2, 'the two pairs keep distinct paths')
})

test('an @all post followed by a direct post to one Member in the same poll: only the direct post has a beam', async () => {
  const { env, pane } = await openGraph(threeCells(), cleanups, { width: 876 })

  env.backend.addPost('sw1', { author: 'coordinator', text: '@all status please' })
  env.backend.addPost('sw1', { author: 'coordinator', text: '@rev-1 you first' })
  await env.tick()

  assert.deepEqual(beamKeys(pane), ['coordinator->rev-1#3'])
})

test('of two posts to hidden Members behind one +N in one poll the later one has the beam, and a post to both has one for two', async () => {
  const workers = Array.from({ length: 8 }, (_, i) => member(`w-${i + 1}`))
  const { env, pane } = await openGraph(
    {
      members: [member('coordinator', { role: 'coordinator' }), ...workers],
      plan: { goal: 'Overflow beam', threads: [{ title: 'Crowded', tasks: workers.map((m) => ({ title: m.name, owner: m.name })) }] },
      posts: [{ author: 'coordinator', text: 'start' }],
    },
    cleanups,
  )
  const overflow = req(req(pane, '[data-colony-label="job:Worker"]'), '[data-colony-overflow]')
  assert.equal(textOf(overflow), '+3')

  env.backend.addPost('sw1', { author: 'coordinator', text: '@w-7 ping' })
  env.backend.addPost('sw1', { author: 'coordinator', text: '@w-8 ping' })
  await env.tick()

  const seqs = [...pane.querySelectorAll('[data-beam]')].map((el) => el.getAttribute('data-beam-seq'))
  assert.deepEqual(seqs, ['3'])
  const beam = req(pane, '[data-beam]')
  assertJoins(beam, req(pane, '[data-colony-ant="coordinator"]'), req(pane, '[data-colony-overflow-tip="job:Worker"]'), 'the shared beam')
  assert.deepEqual([beam.getAttribute('data-link-count'), pane.querySelectorAll('[data-colony-line-count]').length], ['1', 0], 'and stands for one')

  env.backend.addPost('sw1', { author: 'coordinator', text: '@w-7 @w-8 ping' })
  await env.tick()
  assert.deepEqual([...pane.querySelectorAll('[data-beam]')].map((el) => el.getAttribute('data-beam-seq')), ['4'], 'coincident hidden targets share one beam')
  assert.deepEqual([req(pane, '[data-beam]').getAttribute('data-link-count'), textOf(req(pane, '[data-colony-line-count]'))], ['2', '2'], 'and says that it stands for two')
})
