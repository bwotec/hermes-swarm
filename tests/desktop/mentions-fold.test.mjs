// Pure Mentions folding and visibility filtering.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const { mentionsFold, mentionsVisible } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const rec = (name, overrides = {}) => ({
  name, role: name === 'coordinator' ? 'coordinator' : 'worker', run_state: 'running', created_at: 100, killed_at: null, ...overrides,
})

test('A1: mentionsFold reads stored mentions and mention_all only, matches case-insensitively, skips unknown/self, and direct beats @all', () => {
  assert.equal(typeof mentionsFold, 'function')
  const roster = [rec('coordinator'), rec('impl-1'), rec('rev-1', { role: 'verifier' })]
  const posts = [
    { seq: 1, author: 'Coordinator', text: 'prose @impl-1 @all', mentions: [], mention_all: false, created_at: 110 },
    { seq: 2, author: 'system', text: '@impl-1', mentions: ['impl-1'], mention_all: true, created_at: 115 },
    { seq: 3, author: 'IMPL-1', text: 'done', mentions: ['COORDINATOR', 'coordinator', 'impl-1', 'ghost'], mention_all: false, created_at: 120 },
    { seq: 4, author: 'coordinator', text: 'kickoff', mentions: ['impl-1'], mention_all: true, created_at: 130 },
  ]
  const rosterSnap = JSON.stringify(roster)
  const postsSnap = JSON.stringify(posts)

  const folded = mentionsFold(null, posts, roster)
  assert.equal(JSON.stringify(roster), rosterSnap, 'roster is not mutated')
  assert.equal(JSON.stringify(posts), postsSnap, 'posts are not mutated')
  assert.equal(folded.seq, 4)
  assert.deepEqual(folded.firstPostOrder, ['coordinator', 'impl-1'])
  assert.deepEqual(folded.pairs, {
    'coordinator->impl-1': { from: 'coordinator', to: 'impl-1', direct: 1, broadcast: 0 },
    'coordinator->rev-1': { from: 'coordinator', to: 'rev-1', direct: 0, broadcast: 1 },
    'impl-1->coordinator': { from: 'impl-1', to: 'coordinator', direct: 1, broadcast: 0 },
  })
  assert.deepEqual(folded.broadcasts, { coordinator: 1 })
  assert.deepEqual(folded.unmentioned, { coordinator: 1 })
})

test('A1: @all broadcast eligibility checks enlist and kill timestamps at each post and run_state killed', () => {
  assert.equal(typeof mentionsFold, 'function')
  const roster = [
    rec('coordinator', { created_at: 100 }),
    rec('early', { created_at: 100, killed_at: 200, run_state: 'killed' }),
    rec('later', { created_at: 200, killed_at: null, run_state: 'running' }),
    rec('dead-no-ts', { created_at: 100, killed_at: null, run_state: 'killed' }),
    rec('no-ts', { created_at: null, killed_at: null, run_state: 'running' }),
  ]
  const posts = [
    { seq: 1, author: 'coordinator', text: 'wave 1', mentions: [], mention_all: true, created_at: 150 },
    { seq: 2, author: 'coordinator', text: 'wave 2', mentions: [], mention_all: true, created_at: 200 },
  ]

  const folded = mentionsFold(null, posts, roster)
  assert.deepEqual(folded.pairs, {
    'coordinator->early': { from: 'coordinator', to: 'early', direct: 0, broadcast: 1 },
    'coordinator->later': { from: 'coordinator', to: 'later', direct: 0, broadcast: 1 },
    'coordinator->no-ts': { from: 'coordinator', to: 'no-ts', direct: 0, broadcast: 2 },
  })
  assert.equal('coordinator->dead-no-ts' in folded.pairs, false)
  assert.deepEqual(folded.broadcasts, { coordinator: 2 })
})

test('B1: incremental mentionsFold matches full fold byte-for-byte, skips seq <= prev.seq, and never mutates prev', () => {
  assert.equal(typeof mentionsFold, 'function')
  const roster = [rec('coordinator'), rec('impl-1'), rec('impl-2'), rec('rev-1', { role: 'verifier' })]
  const posts = [
    { seq: 1, author: 'rev-1', text: 'a', mentions: ['impl-2'], mention_all: false, created_at: 110 },
    { seq: 2, author: 'impl-1', text: 'b', mentions: [], mention_all: false, created_at: 120 },
    { seq: 3, author: 'coordinator', text: 'c', mentions: ['impl-1'], mention_all: true, created_at: 130 },
    { seq: 4, author: 'impl-2', text: 'd', mentions: ['coordinator', 'rev-1'], mention_all: false, created_at: 140 },
    { seq: 5, author: 'coordinator', text: 'e', mentions: [], mention_all: true, created_at: 150 },
  ]

  const full = mentionsFold(null, posts, roster)
  const fullJson = JSON.stringify(full)

  const part = mentionsFold(null, posts.slice(0, 2), roster)
  const partSnap = JSON.stringify(part)
  const delta = mentionsFold(part, posts, roster)
  assert.equal(JSON.stringify(part), partSnap, 'prev is not mutated')
  assert.equal(JSON.stringify(delta), fullJson, 'delta with overlap equals full fold')

  let stepped = null
  for (const post of posts) stepped = mentionsFold(stepped, [post], roster)
  assert.equal(JSON.stringify(stepped), fullJson, 'post-by-post fold equals full fold')

  const noop = mentionsFold(full, [posts[1], posts[4]], roster)
  assert.equal(JSON.stringify(noop), fullJson, 'stale seqs leave folded state identical')
})

test('A2: mentionsVisible filters direct vs expanded @all edges and hides retired Members except keepVisible', () => {
  assert.equal(typeof mentionsFold, 'function')
  assert.equal(typeof mentionsVisible, 'function')
  const roster = [
    rec('coordinator'),
    rec('active-a'),
    rec('active-b'),
    rec('silent-1'),
    rec('retired-ts', { killed_at: 500, run_state: 'stopped' }),
    rec('retired-state', { killed_at: null, run_state: 'killed' }),
  ]
  const posts = [
    { seq: 1, author: 'active-a', text: '1', mentions: ['active-b'], mention_all: true, created_at: 110 },
    { seq: 2, author: 'active-a', text: '2', mentions: [], mention_all: true, created_at: 120 },
    { seq: 3, author: 'active-b', text: '3', mentions: ['retired-ts', 'silent-1'], mention_all: false, created_at: 130 },
    { seq: 4, author: 'retired-ts', text: '4', mentions: ['active-a'], mention_all: false, created_at: 140 },
    { seq: 5, author: 'retired-state', text: '5', mentions: [], mention_all: false, created_at: 150 },
  ]
  const folded = mentionsFold(null, posts, roster)

  const base = mentionsVisible(folded, roster)
  assert.equal(base.visibleNames.length, 6)
  assert.equal(base.visibleNames.includes('silent-1'), true)
  assert.deepEqual(
    base.edges.map((e) => [e.key, e.count, e.dashed]),
    [
      ['active-a->active-b', 1, false],
      ['active-b->retired-ts', 1, false],
      ['active-b->silent-1', 1, false],
      ['retired-ts->active-a', 1, false],
    ],
  )

  const expanded = mentionsVisible(folded, roster, { hideRetired: false, expandAll: true })
  const byKey = new Map(expanded.edges.map((e) => [e.key, e]))
  assert.deepEqual([byKey.get('active-a->active-b')?.count, byKey.get('active-a->active-b')?.dashed], [2, false])
  assert.deepEqual([byKey.get('active-a->silent-1')?.count, byKey.get('active-a->silent-1')?.dashed], [2, true])
  assert.deepEqual([byKey.get('active-a->coordinator')?.count, byKey.get('active-a->coordinator')?.dashed], [2, true])

  const activeOnly = mentionsVisible(folded, roster, { hideRetired: true, expandAll: false })
  assert.deepEqual([...activeOnly.visibleNames].sort(), ['active-a', 'active-b', 'coordinator', 'silent-1'])
  assert.deepEqual(activeOnly.edges.map((e) => e.key), ['active-a->active-b', 'active-b->silent-1'])

  const kept = mentionsVisible(folded, roster, { hideRetired: true, expandAll: true, keepVisible: ['COORDINATOR', 'retired-ts'] })
  assert.deepEqual([...kept.visibleNames].sort(), ['active-a', 'active-b', 'coordinator', 'retired-ts', 'silent-1'])
  assert.equal(kept.edges.some((e) => e.key === 'active-a->coordinator' && e.dashed), true)
  assert.equal(kept.edges.some((e) => e.key === 'active-b->retired-ts' && !e.dashed), true)
  assert.equal(kept.edges.some((e) => e.key === 'active-b->silent-1' && !e.dashed), true)
  assert.equal(kept.visibleNames.includes('retired-state'), false)

  const keptSilent = mentionsVisible(folded, roster, { hideRetired: true, expandAll: false, keepVisible: ['SILENT-1'] })
  assert.deepEqual([...keptSilent.visibleNames].sort(), ['active-a', 'active-b', 'coordinator', 'silent-1'])
  assert.equal(keptSilent.edges.some((e) => e.key === 'active-b->silent-1' && !e.dashed), true)
})
