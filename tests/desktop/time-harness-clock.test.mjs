// The harness's virtual clock is also the wall clock the plugin reads, in a pinned time zone.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, setup } from './harness.mjs'

afterEach(cleanup)

test('the wall clock starts at a fixed instant in a fixed zone and stands still between steps', async () => {
  await setup()
  assert.equal(Date.now(), 1_800_000_600_000)
  assert.equal(new Date().getTime(), 1_800_000_600_000)
  assert.equal(new Date().toString().includes('GMT-0300'), true, new Date().toString())
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(Date.now(), 1_800_000_600_000)
})

test('advancing the harness clock also moves the wall time, and setup takes another start', async () => {
  const env = await setup({ now: 1_700_000_000 })
  assert.equal(Date.now(), 1_700_000_000_000)
  await env.advance(65_000)
  assert.equal(Date.now(), 1_700_000_065_000)
  assert.equal(Math.floor(new Date().getTime() / 1000), 1_700_000_065)
})

test('explicit dates are untouched by the virtual clock', async () => {
  await setup()
  assert.equal(new Date(0).toISOString(), '1970-01-01T00:00:00.000Z')
  assert.equal(new Date('2027-01-15T08:00:00Z').getTime(), 1_800_000_000_000)
  assert.equal(new Date(2027, 0, 15).getHours(), 0)
})

test('fireIntervals runs only the live intervals of one period, once', async () => {
  const env = await setup()
  const seen = []
  env.ctx.setInterval(() => seen.push('fast'), 1000)
  env.ctx.setInterval(() => seen.push('slow'), 10_000)
  await env.fireIntervals(1000)
  assert.deepEqual(seen, ['fast'])
})
