// A Board post's time: the hour today, the date on another day, seconds and #seq on hover.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { textOf } from './harness.mjs'
import { cleanupHeader, el, openBoard, postOf } from './board-header.mjs'

afterEach(cleanupHeader)

// Fixture post 1 is stamped 1_800_000_001: 2027-01-15 05:00:01 in the harness zone (UTC-3).
const TWO_DAYS_LATER = 1_800_000_001 + 2 * 86_400

const cases = [
  ['en', 'today', undefined, '#1 · 5:00 AM', '#1 · Jan 15, 2027, 5:00:01 AM'],
  ['pt-BR', 'today', undefined, '#1 · 05:00', '#1 · 15 de jan. de 2027, 05:00:01'],
  ['en', 'another day', TWO_DAYS_LATER, '#1 · 1/15/27, 5:00 AM', '#1 · Jan 15, 2027, 5:00:01 AM'],
  ['pt-BR', 'another day', TWO_DAYS_LATER, '#1 · 15/01/2027, 05:00', '#1 · 15 de jan. de 2027, 05:00:01'],
]

for (const [language, when, now, stampText, hover] of cases) {
  test(`a post from ${when} shows ${stampText} and hovers with seconds and #seq (${language})`, async () => {
    const { pane } = await openBoard([{ author: 'impl-1', text: 'one' }], { language, now })
    const stamp = el(postOf(pane, 1), '[data-post-stamp]')
    assert.equal(textOf(stamp), stampText)
    assert.equal(stamp.getAttribute('title'), hover)
    assert.equal(el(stamp, 'time').getAttribute('datetime'), '2027-01-15T08:00:01.000Z')
  })
}

test('a post that arrives once the clock reaches its day shows the hour alone', async () => {
  const { env, pane } = await openBoard([{ author: 'impl-1', text: 'one' }], { now: 1_800_000_001 - 6 * 3600 })
  assert.equal(textOf(el(postOf(pane, 1), '[data-post-stamp]')), '#1 · 1/15/27, 5:00 AM', 'the post is ahead of the clock, another day')
  await env.advance(6 * 3600 * 1000)
  env.backend.addPost('sw1', { author: 'impl-1', text: 'two' })
  await env.tick()
  assert.equal(textOf(el(postOf(pane, 2), '[data-post-stamp]')), '#2 · 5:00 AM')
})
