// Shared job vocabulary for the pane: route -> English job word, Member precedence, ordinals.
// The same fixture table (tests/fixtures/member-jobs.json) is read by the Python engine test,
// so the two implementations cannot drift.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, REPO } from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const fixture = JSON.parse(readFileSync(path.join(REPO, 'tests', 'fixtures', 'member-jobs.json'), 'utf8'))

const mappedRoutes = ['code', 'frontend', 'review', 'security', 'judge', 'adversary', 'qa', 'design', 'debug', 'research', 'audit']
const memberForRow = (row) => ({ role: row.role, option_hint: row.route })

test('the shared fixture covers every mapped route and role', () => {
  const routes = new Set(fixture.cases.map((row) => row.route))
  for (const route of mappedRoutes) assert.ok(routes.has(route), `fixture misses route ${route}`)
  assert.ok(routes.has(null), 'fixture covers a missing route')
  assert.deepEqual([...new Set(fixture.cases.map((row) => row.role))].sort(), ['coordinator', 'scout', 'verifier', 'worker'])
  assert.ok(fixture.cases.length >= 30)
})

test('every fixture row matches the pane job label and route mapping', () => {
  for (const row of fixture.cases) {
    assert.equal(plugin.memberJobLabel(memberForRow(row)), row.expected_label, row.name)
    if (row.role === 'worker' && row.route !== null) {
      assert.equal(plugin.jobOfRoute(row.route), row.expected_label, row.name)
    }
  }
})

test('jobOfRoute maps known routes, keeps other route names and returns null without a route', () => {
  assert.equal(plugin.jobOfRoute('code'), 'Coder')
  assert.equal(plugin.jobOfRoute('frontend'), 'Frontend')
  assert.equal(plugin.jobOfRoute('review'), 'Reviewer')
  assert.equal(plugin.jobOfRoute('security'), 'Security')
  assert.equal(plugin.jobOfRoute('judge'), 'Judge')
  assert.equal(plugin.jobOfRoute('adversary'), 'Adversary')
  assert.equal(plugin.jobOfRoute('qa'), 'QA')
  assert.equal(plugin.jobOfRoute('design'), 'Designer')
  assert.equal(plugin.jobOfRoute('debug'), 'Debugger')
  assert.equal(plugin.jobOfRoute('research'), 'Researcher')
  assert.equal(plugin.jobOfRoute('audit'), 'Auditor')
  for (const route of ['gardening', 'night-watch', 'Custom-Route']) {
    assert.equal(plugin.jobOfRoute(route), route, route)
  }
  for (const route of [null, undefined, '', '   ']) {
    assert.equal(plugin.jobOfRoute(route), null, JSON.stringify(route))
  }
})

test('a Member keeps the job that it was enlisted for, whatever route it ran on', () => {
  assert.ok(fixture.kept_jobs.length >= 15)
  for (const row of fixture.kept_jobs) assert.equal(plugin.memberJobLabel(row), row.expected_label, row.name)
})

test('the job of the enlist comes first, then dispatch_option, then option', () => {
  assert.equal(plugin.memberJobLabel({ role: 'worker', dispatch_option: 'code', option: 'design', option_hint: 'research' }), 'Researcher')
  assert.equal(plugin.memberJobLabel({ role: 'worker', dispatch_option: 'code', option: 'design', option_hint: null }), 'Coder')
  assert.equal(plugin.memberJobLabel({ role: 'worker', dispatch_option: '  ', option: 'review', option_hint: 'code' }), 'Coder')
  assert.equal(plugin.memberJobLabel({ role: 'worker', dispatch_option: '  ', option: 'review' }), 'Reviewer')
  assert.equal(plugin.memberJobLabel({ role: 'worker', dispatch_option: null, option: '', option_hint: 'qa' }), 'QA')
  assert.equal(plugin.memberJobLabel({ role: 'worker', dispatch_option: null, option: null, option_hint: 'debug' }), 'Debugger')
  assert.equal(plugin.memberJobLabel({ role: 'worker' }), 'Worker')
  assert.equal(plugin.memberJobLabel({ role: 'worker', dispatch_option: 42, option: 'debug', option_hint: null }), 'Debugger')
  assert.equal(plugin.memberJobLabel({ role: 'verifier', dispatch_option: 'review', option: 'code', option_hint: 'research' }), 'Researcher')
  assert.equal(plugin.memberJobLabel({ role: 'coordinator', dispatch_option: 'code' }), 'Coordinator')
})

test('verifier and scout take the job of their route and keep their role label without one', () => {
  for (const [role, roleLabel] of [['verifier', 'Verifier'], ['scout', 'Scout']]) {
    for (const route of [null, '', '   ']) {
      assert.equal(plugin.memberJobLabel({ role, option_hint: route }), roleLabel, `${role}/${route}`)
    }
    for (const [route, job] of [['audit', 'Auditor'], ['code', 'Coder'], ['writing', 'Writer'], ['gardening', 'gardening'], ['review', 'Reviewer'], ['security', 'Security'], ['judge', 'Judge'], ['adversary', 'Adversary']]) {
      assert.equal(plugin.memberJobLabel({ role, option_hint: route }), job, `${role}/${route}`)
    }
    assert.equal(plugin.memberJobLabel({ role, option_hint: 'qa' }), 'QA', `${role}/qa`)
  }
})

test('rosterJobLabels adds an ordinal only when Members share a label, ordered by created_at', () => {
  const labels = plugin.rosterJobLabels([
    { name: 'reviewer-b', role: 'worker', option_hint: 'review', created_at: 20 },
    { name: 'coder-a', role: 'worker', option_hint: 'code', created_at: 30 },
    { name: 'coder-b', role: 'worker', option_hint: 'code', created_at: 10 },
    { name: 'solo', role: 'worker', option_hint: 'design', created_at: 5 },
    { name: 'coordinator', role: 'coordinator', created_at: 1 },
  ])
  assert.equal(labels instanceof Map, true)
  assert.equal(labels.size, 5)
  assert.equal(labels.get('coder-b'), 'Coder 1')
  assert.equal(labels.get('coder-a'), 'Coder 2')
  assert.equal(labels.get('reviewer-b'), 'Reviewer')
  assert.equal(labels.get('solo'), 'Designer')
  assert.equal(labels.get('coordinator'), 'Coordinator')

  const three = plugin.rosterJobLabels([
    { name: 'c1', role: 'worker', option_hint: 'code', created_at: 3 },
    { name: 'c2', role: 'worker', option_hint: 'code', created_at: 1 },
    { name: 'c3', role: 'worker', option_hint: 'code', created_at: 2 },
  ])
  assert.equal(three.get('c2'), 'Coder 1')
  assert.equal(three.get('c3'), 'Coder 2')
  assert.equal(three.get('c1'), 'Coder 3')

  const noRoute = plugin.rosterJobLabels([
    { name: 'w1', role: 'worker', created_at: 1 },
    { name: 'w2', role: 'worker', created_at: 2 },
  ])
  assert.equal(noRoute.get('w1'), 'Worker 1')
  assert.equal(noRoute.get('w2'), 'Worker 2')
})

test('ordinals do not renumber when a Member is killed or the roster order changes', () => {
  const old = { name: 'coder-old', role: 'worker', option_hint: 'code', created_at: 100 }
  const newer = { name: 'coder-new', role: 'worker', option_hint: 'code', created_at: 200 }
  const before = plugin.rosterJobLabels([old, newer])
  assert.equal(before.get('coder-old'), 'Coder 1')
  assert.equal(before.get('coder-new'), 'Coder 2')

  const killed = plugin.rosterJobLabels([{ ...old, run_state: 'killed', killed_at: 300 }, newer])
  assert.equal(killed.get('coder-old'), 'Coder 1')
  assert.equal(killed.get('coder-new'), 'Coder 2')

  const reordered = plugin.rosterJobLabels([newer, old])
  assert.equal(reordered.get('coder-old'), 'Coder 1')
  assert.equal(reordered.get('coder-new'), 'Coder 2')

  assert.equal(plugin.rosterJobLabels([]).size, 0)
})

test('job words stay English in en and pt-BR', () => {
  const words = {
    coder: 'Coder',
    reviewer: 'Reviewer',
    qa: 'QA',
    designer: 'Designer',
    debugger: 'Debugger',
    researcher: 'Researcher',
    auditor: 'Auditor',
    coordinator: 'Coordinator',
    worker: 'Worker',
    verifier: 'Verifier',
    scout: 'Scout',
  }
  for (const [key, word] of Object.entries(words)) {
    assert.equal(plugin.translate('en', `job.${key}`), word, `en job.${key}`)
    assert.equal(plugin.translate('pt-BR', `job.${key}`), word, `pt-BR job.${key}`)
  }
  for (const row of fixture.cases) {
    assert.equal(plugin.memberJobLabel(memberForRow(row)), row.expected_label, row.name)
  }
})
