// Colony Member ranking helper (colonyRankMembers kept; legacy colonyZoomToCell and ColonyCrowdBar removed).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PLUGIN_PATH } from './harness.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

test('colonyRankMembers pure helper matches contract and colonyZoomToCell is removed', () => {
  assert.equal(typeof plugin.colonyRankMembers, 'function', 'colonyRankMembers is exported')
  assert.equal(plugin.colonyZoomToCell, undefined, 'legacy colonyZoomToCell export is removed')
  // Enlist times: newest first, equal times by name, rows without a time last (by name).
  const rows = new Map([['a', { created_at: 5 }], ['b', { created_at: 9 }], ['c', { created_at: 9 }], ['d', { created_at: 1 }], ['e', { status: 'working' }], ['f', { created_at: 3 }], ['g', { created_at: 7 }]])
  for (const [label, names, want] of [
    ['newest first, ties by name, no time last', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], ['b', 'c', 'g', 'a', 'f', 'd', 'e', 'h']],
    ['roster order does not matter', ['d', 'a', 'g'], ['g', 'a', 'd']],
    ['empty list', [], []],
  ]) assert.equal(JSON.stringify(plugin.colonyRankMembers(names, rows)), JSON.stringify(want), label)
})
