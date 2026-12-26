// A mounted Board post gains its date when the local day changes under it, checked on the poll
// interval the pane already runs and on return to screen, with no timer of its own.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, setDocumentHidden, textOf } from './harness.mjs'
import { cleanupHeader, el, openBoard, postOf } from './board-header.mjs'

afterEach(cleanupHeader)

// Fixture post 1 is 2027-01-15 05:00:01 in the harness zone (UTC-3); this is 23:59:55 that day.
const BEFORE_MIDNIGHT = 1_800_000_000 + 18 * 3600 + 59 * 60 + 55
const PANE = 'plugin-workspace:swarm-board'
const stamp = (pane) => textOf(el(postOf(pane, 1), '[data-post-stamp]'))
const secondIntervals = (env) => env.liveIntervals().filter((t) => t.ms === 1000).length

for (const [language, today, otherDay] of [
  ['en', '#1 · 5:00 AM', '#1 · 1/15/27, 5:00 AM'],
  ['pt-BR', '#1 · 05:00', '#1 · 15/01/2027, 05:00'],
]) {
  test(`a mounted post gains its date at local midnight (${language})`, async () => {
    const { env, pane } = await openBoard([{ author: 'impl-1', text: 'one' }], { language, now: BEFORE_MIDNIGHT })
    assert.equal(stamp(pane), today)
    assert.equal(secondIntervals(env), 0, 'no 1 s interval for the day boundary')
    await env.advance(10_000)
    await env.tick()
    assert.equal(stamp(pane), otherDay)
    assert.equal(secondIntervals(env), 0)
  })
}

test('a post that crossed midnight while the window was hidden shows its date when shown again', async () => {
  const { env, pane } = await openBoard([{ author: 'impl-1', text: 'one' }], { now: BEFORE_MIDNIGHT })
  await setDocumentHidden(true)
  await env.advance(10_000)
  await setDocumentHidden(false)
  assert.equal(stamp(pane), '#1 · 1/15/27, 5:00 AM')
})

test('a post that crossed midnight while the pane was behind another tab shows its date when shown again', async () => {
  const { env, pane } = await openBoard([{ author: 'impl-1', text: 'one' }], { now: BEFORE_MIDNIGHT })
  await act(async () => env.fake.pane(PANE).set(false))
  await env.advance(10_000)
  await act(async () => env.fake.pane(PANE).set(true))
  assert.equal(stamp(pane), '#1 · 1/15/27, 5:00 AM')
})

test('every later midnight moves the stamp again, and the day check adds no timer', async () => {
  const { env, pane } = await openBoard([{ author: 'impl-1', text: 'one' }], { now: BEFORE_MIDNIGHT - 86_400 })
  const timers = env.timersCreated()
  assert.equal(stamp(pane), '#1 · 1/15/27, 5:00 AM', 'the post is a day ahead of the clock')
  await env.advance(10_000)
  await env.tick()
  assert.equal(stamp(pane), '#1 · 5:00 AM', 'first midnight: the post is today')
  await env.advance(86_400_000)
  await env.tick()
  assert.equal(stamp(pane), '#1 · 1/15/27, 5:00 AM', 'second midnight: the post is yesterday')
  assert.equal(env.timersCreated(), timers, 'no timer was created for the day boundary')
})
