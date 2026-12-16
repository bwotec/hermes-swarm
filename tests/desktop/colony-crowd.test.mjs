// Colony Member ranking helper (colonyRankMembers kept; legacy colonyZoomToCell and ColonyCrowdBar removed).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PLUGIN_PATH } from './harness.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

test('colonyRankMembers pure helper matches contract and colonyZoomToCell is removed', () => {
  assert.equal(typeof plugin.colonyRankMembers, 'function', 'colonyRankMembers is exported')
  assert.equal(plugin.colonyZoomToCell, undefined, 'legacy colonyZoomToCell export is removed')
  const rows = new Map([['a', { status: 'done' }], ['b', { status: 'working' }], ['c', { status: 'review' }], ['d', { status: 'idle' }], ['e', { status: 'needs_attention' }], ['f', { status: 'working' }], ['g', { status: 'queued' }]])
  for (const [label, names, want] of [
    ['mixed stable tiers', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], ['c', 'e', 'b', 'f', 'a', 'd', 'g', 'h']],
    ['same tier preserves order', ['g', 'a', 'd'], ['g', 'a', 'd']],
    ['empty list', [], []],
  ]) assert.equal(JSON.stringify(plugin.colonyRankMembers(names, rows)), JSON.stringify(want), label)
})
