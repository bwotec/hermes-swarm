// Opening-only marker tests for Replay: the 42 cases of tests/fixtures/opening-markers.json, which
// tests/core/test_projection_markers.py reads too, across openingMarker and replayStateAt.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import './harness.mjs'

const { openingMarker, replayStateAt } = await import(new URL('../../desktop/plugin.js', import.meta.url))

const T = 1_800_000_000

const TABLE = JSON.parse(readFileSync(new URL('../fixtures/opening-markers.json', import.meta.url), 'utf8'))
const MARKER_CASES = TABLE.cases.map((row) => [row.case, row.text, row.marker])

function workerPostFixture(text, extra = {}) {
  return {
    roster: [
      { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
      { name: 'worker', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    ],
    runs: [{ member: 'worker', started_at: T + 10, ended_at: T + 20 }],
    posts: [
      {
        swarm_id: 'sw1',
        seq: 1,
        author: 'worker',
        kind: 'post',
        text,
        mentions: [],
        mention_all: false,
        refs: [],
        created_at: T + 20,
        ...extra,
      },
    ],
    swarm: { created_at: T },
  }
}

test('openingMarker matches the opening-only rule across all 42 shared cases and empty inputs', () => {
  assert.equal(MARKER_CASES.length, 42)
  const actual = Object.fromEntries(MARKER_CASES.map(([name, text]) => [name, openingMarker(text)]))
  const expected = Object.fromEntries(MARKER_CASES.map(([name, , marker]) => [name, marker]))
  assert.deepEqual(actual, expected)
  assert.equal(openingMarker(''), null)
  assert.equal(openingMarker(null), null)
  assert.equal(openingMarker(undefined), null)
})

test('replayStateAt marks worker done iff opening marker is [done] across all 42 shared cases', () => {
  assert.equal(MARKER_CASES.length, 42)
  const actual = Object.fromEntries(
    MARKER_CASES.map(([name, text]) => [name, replayStateAt(workerPostFixture(text), 1).members.worker]),
  )
  const expected = Object.fromEntries(
    MARKER_CASES.map(([name, , marker]) => [name, marker === '[done]' ? 'done' : 'resting']),
  )
  assert.deepEqual(actual, expected)
})

test('replayStateAt keeps a worker resting after a multiline checkpoint quoting [done] until its real [done]', () => {
  const frozen = {
    roster: [
      { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
      { name: 'collector', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    ],
    runs: [
      { member: 'collector', started_at: T + 10, ended_at: T + 25 },
      { member: 'collector', started_at: T + 40, ended_at: T + 60 },
    ],
    posts: [
      {
        swarm_id: 'sw1',
        seq: 1,
        author: 'collector',
        kind: 'post',
        text: '[checkpoint] ouro parte 1/2\n[done] @coordinator ouro.psv ok',
        mentions: ['coordinator'],
        mention_all: false,
        refs: [],
        created_at: T + 25,
      },
      {
        swarm_id: 'sw1',
        seq: 2,
        author: 'collector',
        kind: 'post',
        text: '@coordinator [done] ouro.psv ok',
        mentions: ['coordinator'],
        mention_all: false,
        refs: [],
        created_at: T + 60,
      },
    ],
    swarm: { created_at: T },
  }
  assert.equal(replayStateAt(frozen, 1).members.collector, 'resting')
  assert.equal(replayStateAt(frozen, 2).members.collector, 'done')
})
