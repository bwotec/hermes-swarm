// Colony view Replay post-rule rendering (prevStep and slider paths) and live pose preservation.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, button, cleanup, click, member, openPane, run, setup, type } from './harness.mjs'

const { replayStateAt } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const T = 1_800_000_000
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const req = (pane, sel) => {
  const el = pane.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const pos = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')

function setMemberCreatedAt(env, map) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.members) res.members = res.members.map((m) => (m.name in map ? { ...m, created_at: map[m.name] } : m))
    return res
  }
}

function readAnts(pane) {
  return Object.fromEntries(
    [...pane.querySelectorAll('[data-colony-ant]')].map((el) => [
      el.getAttribute('data-colony-ant'),
      {
        state: el.getAttribute('data-replay-state'),
        pose: el.querySelector('[data-ant-pose]')?.getAttribute('data-ant-pose') ?? null,
      },
    ]),
  )
}

function readPoses(pane) {
  return Object.fromEntries(
    [...pane.querySelectorAll('[data-colony-ant]')].map((el) => [
      el.getAttribute('data-colony-ant'),
      el.querySelector('[data-ant-pose]')?.getAttribute('data-ant-pose') ?? null,
    ]),
  )
}

function readDoneMarks(pane) {
  return [...pane.querySelectorAll('[data-colony-ant]')]
    .filter((el) => el.querySelector('svg[data-ant-done-mark]') !== null)
    .map((el) => el.getAttribute('data-colony-ant'))
    .sort()
}

test('criterion 2 and live unchanged: hub queen and workers walk on the real Swarm shape across forward and slider paths', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
    member('coletor', { role: 'worker', status: 'done', run_state: 'stopped' }),
    member('verificador', { role: 'verifier', status: 'done', run_state: 'stopped' }),
  ]
  const runs = [
    run('coletor', { started_at: T + 11, ended_at: T + 101 }),
    run('verificador', { started_at: T + 122, ended_at: T + 217 }),
  ]
  const posts = [
    { kind: 'brief', author: 'coordinator', mentions: ['coletor'], mention_all: false, text: 'Collect records and post [done].' },
    { kind: 'post', author: 'coletor', mentions: [], mention_all: false, text: 'Checkpoint @verificador: first source parsed.' },
    { kind: 'post', author: 'coletor', mentions: ['coordinator'], mention_all: false, text: '[done] @coordinator records saved.' },
    { kind: 'brief', author: 'coordinator', mentions: ['verificador', 'coletor'], mention_all: false, text: 'Verify @coletor output and post [done].' },
    { kind: 'post', author: 'verificador', mentions: ['coordinator'], mention_all: false, text: 'Checkpoint @coordinator: checking entries.' },
    { kind: 'post', author: 'verificador', mentions: ['coordinator', 'coletor'], mention_all: false, text: '[done] @coordinator @coletor all confirmed.' },
    { kind: 'system', author: 'system', mentions: [], mention_all: false, text: '[done] Swarm closed: all verified.' },
  ]
  const plan = {
    goal: 'Recent records',
    threads: [
      { title: 'Collect', tasks: [{ title: 'Collect records', owner: 'coletor' }] },
      { title: 'Verify', tasks: [{ title: 'Verify records', owner: 'verificador' }] },
    ],
  }
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Recent', members, runs, posts, plan }] })
  cleanups.push(() => env.unload())
  setMemberCreatedAt(env, { coordinator: T, coletor: T, verificador: T + 109 })
  const offsets = [0, 62, 82, 109, 178, 209, 226]
  const sw = env.backend.swarm('sw1')
  sw.posts.forEach((p, i) => { p.created_at = T + offsets[i] })

  const frozen = {
    posts: sw.posts,
    roster: [
      { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
      { name: 'coletor', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
      { name: 'verificador', role: 'verifier', created_at: T + 109, killed_at: null, run_state: 'stopped' },
    ],
    runs: sw.runs,
    swarm: { created_at: T },
  }
  const expected = [
    { coordinator: { state: 'resting', pose: 'resting' }, coletor: { state: 'resting', pose: 'resting' } },
    { coordinator: { state: 'working', pose: 'working' }, coletor: { state: 'working', pose: 'working' } },
    { coordinator: { state: 'working', pose: 'working' }, coletor: { state: 'working', pose: 'working' } },
    { coordinator: { state: 'working', pose: 'working' }, coletor: { state: 'done', pose: 'still' } },
    { coordinator: { state: 'working', pose: 'working' }, coletor: { state: 'done', pose: 'still' }, verificador: { state: 'working', pose: 'working' } },
    { coordinator: { state: 'working', pose: 'working' }, coletor: { state: 'done', pose: 'still' }, verificador: { state: 'working', pose: 'working' } },
    { coordinator: { state: 'working', pose: 'working' }, coletor: { state: 'done', pose: 'still' }, verificador: { state: 'done', pose: 'still' } },
    { coordinator: { state: 'working', pose: 'working' }, coletor: { state: 'done', pose: 'still' }, verificador: { state: 'done', pose: 'still' } },
  ]
  const expectedFromEngine = (k) => Object.fromEntries(
    Object.entries(replayStateAt(frozen, k).members)
      .filter(([, st]) => st !== 'notEnlisted')
      .map(([name, st]) => [name, { state: st, pose: st === 'working' ? 'working' : st === 'done' ? 'still' : 'resting' }]),
  )
  const expectedDoneMarks = (k) =>
    Object.entries(replayStateAt(frozen, k).members)
      .filter(([, st]) => st === 'done')
      .map(([name]) => name)
      .sort()

  const pane = await openPane(env)
  await click(button(pane, /Recent/)); await env.tick(); await click(button(pane, 'Graph'))
  const liveBefore = readPoses(pane)
  assert.deepEqual(liveBefore, { coordinator: 'working', coletor: 'still', verificador: 'still' })
  assert.deepEqual(readDoneMarks(pane), ['coletor', 'verificador'])

  await click(ctrl(pane, 'start'))
  for (let k = 0; k <= 7; k += 1) {
    if (k > 0) await click(ctrl(pane, 'forward'))
    assert.equal(pos(pane), String(k), `forward pos k=${k}`)
    const ants = readAnts(pane)
    assert.deepEqual(ants, expected[k], `forward k=${k}`)
    assert.deepEqual(ants, expectedFromEngine(k), `forward engine k=${k}`)
    assert.deepEqual(readDoneMarks(pane), expectedDoneMarks(k), `forward done marks k=${k}`)
  }

  const slider = req(pane, '[data-replay-slider]')
  for (const k of [6, 5, 4, 3, 2, 1, 0, 7]) {
    await type(slider, String(k))
    assert.equal(pos(pane), String(k), `slider pos k=${k}`)
    const ants = readAnts(pane)
    assert.deepEqual(ants, expected[k], `slider k=${k}`)
    assert.deepEqual(ants, expectedFromEngine(k), `slider engine k=${k}`)
    assert.deepEqual(readDoneMarks(pane), expectedDoneMarks(k), `slider done marks k=${k}`)
  }

  await click(ctrl(pane, 'live'))
  assert.equal(ctrl(pane, 'live').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(readPoses(pane), liveBefore)
  assert.deepEqual(readDoneMarks(pane), ['coletor', 'verificador'])
})
