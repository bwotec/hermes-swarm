// Play after a pause: the first step comes at once, the later ones keep their rhythm, and the last post still makes its
// trip. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, member, openPane, select, settle, setup, type } from './harness.mjs'
import { req, stubReducedMotion } from './colony-port.mjs'
import { captureMotion } from './motion.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const LEAD = 'coordinator'
const T = 1_800_000_000
const members = [member(LEAD, { role: 'coordinator' }), member('coder-1', { option_hint: 'code' }), member('check-1', { role: 'verifier', option_hint: 'audit' })]
// The seconds between the posts: at real time and 1x they give waits of 150, 250, 2000, 2000 and 1000 ms.
const AT = [0, 6, 21, 621, 1221, 1281]
const TALK = ['coder-1', 'check-1', 'coder-1', 'check-1', 'coder-1', 'check-1'].map((author, i) => ({ author, text: `@${i % 2 ? 'coder-1' : 'check-1'} post ${i + 1}` }))
const TRIP = { 4: ['dot check-1->coder-1', 'pulse check-1->coder-1'], 5: ['dot coder-1->check-1', 'pulse coder-1->check-1'], 6: ['dot check-1->coder-1', 'pulse check-1->coder-1'] }

const press = (pane, name) => click(req(pane, `[data-replay-control="${name}"]`))
const at = (pane) => Number(req(pane, '[data-graph-summary]').getAttribute('data-replay-position'))
const playing = (pane) => req(pane, '[data-replay-control="play"]').getAttribute('aria-label') === 'Pause'
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))

async function openGraph({ speed = '1', pacing = 'even', view = 'colony' } = {}) {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts: TALK }] })
  cleanups.push(() => env.unload())
  env.backend.swarm('sw1').posts.forEach((post, i) => { post.created_at = T + AT[i] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, `[data-graph-view="${view}"]`))
  await select(req(pane, '[data-replay-speed]'), speed)
  await select(req(pane, '[data-replay-pacing]'), pacing)
  return { env, pane }
}
/** The next step comes after `ms`, and not a millisecond earlier. */
async function stepsAfter(env, pane, ms, label) {
  const k = at(pane)
  await env.advance(ms - 1)
  assert.equal(at(pane), k, `${label}: still post ${k} after ${ms - 1} ms`)
  await env.advance(1)
  assert.equal(at(pane), k + 1, `${label}: post ${k + 1} after ${ms} ms`)
}
async function news(env, text) {
  env.backend.addPost('sw1', { author: 'coder-1', text })
  env.backend.swarm('sw1').posts.at(-1).created_at = T + AT.at(-1) + 60
  await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn())
  await settle()
}

for (const [speed, whole] of [['0.5', 2800], ['1', 1400], ['2', 700]]) {
  test(`${speed}x: Play at a post in the middle shows the next one after 300 ms, and the one after it a whole pause later`, async () => {
    const { env, pane } = await openGraph({ speed })
    await seek(pane, 2)
    await press(pane, 'play')
    await stepsAfter(env, pane, 300, 'the first step')
    await stepsAfter(env, pane, whole, 'the second step')
    await env.advance(whole / 2)
    await press(pane, 'play')
    await env.advance(60_000)
    assert.equal(at(pane), 4, 'paused')
    await press(pane, 'play')
    await stepsAfter(env, pane, 300, 'the first step after another pause')
  })
}

test('a first step that is shorter than 300 ms stays as short, and a longer one in real time is cut to 300 ms', async () => {
  const fast = await openGraph({ speed: '8' })
  await seek(fast.pane, 2)
  await press(fast.pane, 'play')
  for (const step of ['first', 'second']) await stepsAfter(fast.env, fast.pane, 175, `8x, the ${step} step`)
  await cleanup()
  const { env, pane } = await openGraph({ pacing: 'real' })
  for (const [k, first, second] of [[1, 150, 250], [2, 250, 2000], [3, 300, 2000]]) {
    await seek(pane, k)
    await press(pane, 'play')
    await stepsAfter(env, pane, first, `real time from post ${k}, the first step`)
    await stepsAfter(env, pane, second, `real time from post ${k}, the second step`)
    await press(pane, 'play')
  }
})

for (const view of ['colony', 'mentions']) {
  test(`resumed on the post before the last, the last post makes its trip once (${view})`, async () => {
    const motion = captureMotion(cleanups)
    for (const speed of ['0.5', '1']) {
      const { env, pane } = await openGraph({ view, speed })
      await seek(pane, 5)
      assert.deepEqual(motion.take(), TRIP[5])
      await press(pane, 'play')
      await env.advance(300)
      assert.deepEqual([at(pane), playing(pane), motion.take()], [6, false, TRIP[6]], `${speed}x`)
      await env.advance(60_000)
      assert.deepEqual(motion.take(), [], `${speed}x: once`)
      await cleanup()
    }
  })

  test(`Pause and Play on one post start no trip again, and the posts after it make theirs once (${view})`, async () => {
    const motion = captureMotion(cleanups)
    const { env, pane } = await openGraph({ view })
    await seek(pane, 3)
    motion.take()
    for (let i = 0; i < 3; i += 1) {
      await press(pane, 'play')
      await env.advance(200)
      await press(pane, 'play')
    }
    assert.deepEqual([at(pane), motion.take()], [3, []])
    await press(pane, 'play')
    await env.advance(300)
    assert.deepEqual([at(pane), motion.take()], [4, TRIP[4]])
    await env.advance(1400)
    assert.deepEqual([at(pane), motion.take()], [5, TRIP[5]])
  })
}

test('with reduced motion a resumed Replay goes on in the same time and makes no trip', async () => {
  stubReducedMotion(true, cleanups)
  const motion = captureMotion(cleanups)
  const { env, pane } = await openGraph()
  await seek(pane, 4)
  await press(pane, 'play')
  await stepsAfter(env, pane, 300, 'the first step')
  await env.advance(1400)
  assert.deepEqual([at(pane), motion.take()], [6, []])
})

test('news between Play and the first step does not delay it, also on the post before the last', async () => {
  const { env, pane } = await openGraph()
  // The post before the last comes first, because the news makes the Replay longer.
  for (const k of [5, 2]) {
    await seek(pane, k)
    await press(pane, 'play')
    await env.advance(200)
    await news(env, `@check-1 news after ${k}`)
    await env.advance(99)
    assert.equal(at(pane), k)
    await env.advance(1)
    assert.deepEqual([at(pane), playing(pane)], [k + 1, true])
    await press(pane, 'play')
  }
})

test('Play at the end starts from the beginning, or goes on with the new posts', async () => {
  const { env, pane } = await openGraph()
  await seek(pane, 6)
  await press(pane, 'play')
  assert.equal(at(pane), 0)
  await stepsAfter(env, pane, 300, 'from the beginning')
  await stepsAfter(env, pane, 1400, 'the second post')
  await seek(pane, 6)
  await news(env, '@check-1 one more')
  await news(env, '@check-1 and another')
  await press(pane, 'play')
  assert.equal(at(pane), 6)
  await stepsAfter(env, pane, 300, 'the first new post')
  await stepsAfter(env, pane, 1400, 'the second new post')
  assert.equal(playing(pane), false)
})
