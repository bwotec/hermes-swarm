// The Mentions map and the engine agree on whom a post to everyone reached (tests/fixtures/broadcast_reach.json).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const { mentionsFold } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const CASES = JSON.parse(readFileSync(new URL('../fixtures/broadcast_reach.json', import.meta.url), 'utf8'))

test('a post to everyone reaches a Member from its enlist until its retirement', () => {
  for (const { case: name, joined, retired, at, reached } of CASES) {
    const roster = [
      { name: 'coordinator', role: 'coordinator', created_at: 0, killed_at: null },
      { name: 'late-1', role: 'worker', created_at: joined, killed_at: retired },
    ]
    const post = { seq: 1, author: 'coordinator', mentions: [], mention_all: true, created_at: at }
    const { pairs } = mentionsFold(null, [post], roster)
    assert.equal(pairs['coordinator->late-1']?.broadcast ?? 0, reached ? 1 : 0, name)
  }
})
