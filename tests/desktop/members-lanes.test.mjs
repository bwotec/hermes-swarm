// Members and Overview of a Swarm with Lanes: who leads which pieces of work, how far each one is and who acts next. Never
// pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, cleanup, click, memberRow, openMembers, settle, textOf } from './harness.mjs'
import { STORIES, boss, laneSwarm, noLane } from './lanes.mjs'

const { lanesOf = () => { throw new Error("no lanesOf") } } = await import(new URL(`file://${PLUGIN_PATH}`).href)
afterEach(cleanup)

const has = (root, sel) => root.querySelector(sel) !== null
const names = (root, sel, attr) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(attr))
const lane = (pane, id = 'orchestrator-1') => pane.querySelector(`[data-lane="${id}"]`)
const group = (pane, id) => pane.querySelector(`[data-work-group="${id}"]`)
const rowsIn = (root) => names(root, '[data-member-row]', 'data-member-row')
const headOf = (root) => root.querySelector('[role="heading"]')
const toggle = (root) => click(headOf(root).querySelector('button'))
const factsOf = (pane, id) => textOf(lane(pane, id).querySelector('[data-lane-facts]'))
const lines = (pane) => [...pane.querySelectorAll('[data-overview-lane]')].map(textOf)
const search = async (pane, value) => {
  const input = pane.querySelector('[data-members-search] input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
const open = async (story, language = 'en') => {
  const opened = await openMembers({ swarm: typeof story === 'string' ? STORIES[story]() : story, language })
  return opened
}
const openOverview = async (story, language) => {
  const opened = await open(story, language)
  await click(opened.pane.querySelector('[data-tab="overview"]'))
  return opened
}
const detailOf = ({ members, member_groups }) => ({ swarm: { state: 'active' }, members, memberGroups: member_groups })

test('a Lane is a Member that leads producers, with their Groups, and a producer that leads its checkers is none', () => {
  const found = lanesOf(detailOf(STORIES.two()))
  assert.deepEqual(found.map(({ id, title, groups }) => [id, title, groups.map(({ id: of }) => of)]), [
    ['orchestrator-1', 'Orchestrator 1', ['coder-1', 'coder-2']],
    ['orchestrator-2', 'Orchestrator 2', ['coder-3', 'coder-4']],
  ])
  assert.deepEqual(lanesOf(detailOf(noLane())), [])
  assert.deepEqual(lanesOf(detailOf(STORIES.retired())), [], 'its Members are of the Lead')
  const changed = (change) => { const swarm = STORIES.atWork(); Object.assign(swarm.members.find(({ name }) => name === 'orchestrator-1'), change); return detailOf(swarm) }
  assert.deepEqual(lanesOf(changed({ role: 'worker' })), [], 'a worker that leads workers')
  assert.deepEqual(lanesOf(changed({ killed_at: 1, run_state: 'killed' })), [], 'retired, and the engine still names it')
})

test('a scout that leads only a verifier is called a scout', async () => {
  const swarm = laneSwarm({ direct: { 'rev-1': 'working' } })
  swarm.members.at(-1).manager = 'orchestrator-1'
  swarm.members.push(boss('orchestrator-1'))
  const { pane } = await open(swarm)
  assert.equal(textOf(memberRow(pane, 'orchestrator-1').querySelector('[data-member-role]')), 'Scout')
})

test('Members puts a Lane under the heading of its sub-coordinator: its card, then each Group with its state', async () => {
  const { pane } = await open('atWork')
  const own = lane(pane)
  assert.equal(textOf(headOf(own)), 'Orchestrator Sub-coordinator 2 Groups: 1 running · 1 done')
  assert.deepEqual(names(own, '[data-work-group]', 'data-work-group'), ['coder-1', 'coder-2'])
  assert.deepEqual(rowsIn(own), ['orchestrator-1', 'coder-1', 'rev-1'], 'a finished Group is closed, in its place')
  await toggle(group(pane, 'coder-2'))
  assert.deepEqual(rowsIn(own), ['orchestrator-1', 'coder-1', 'rev-1', 'coder-2', 'rev-2'])
  assert.deepEqual(rowsIn(pane), ['coordinator', ...rowsIn(own)], 'each Member once')
  assert.equal(has(pane, '[data-finished-groups]'), false)
})

test('the headings of a Lane go one level down with what they hold, live and among the finished', async () => {
  const { pane } = await open('finished')
  await toggle(pane.querySelector('[data-finished-groups]'))
  await toggle(lane(pane))
  const levels = [...pane.querySelectorAll('[role="heading"]')].map((el) => [textOf(el.querySelector('[data-lane-title], [data-group-title]') ?? el), Number(el.getAttribute('aria-level'))])
  assert.deepEqual(levels.slice(-7), [['Orchestrator 2', 3], ['Export of orders', 4], ['Client import', 4], ['Finished Groups 2', 3], ['Orchestrator 1', 4], ['Login', 5], ['Search', 5]])
})

for (const [language, words] of [
  ['en', {
    atWork: '2 Groups: 1 running · 1 done',
    notStarted: '2 Groups: 2 waiting · next: Lead',
    stopped: '2 Groups: 1 waiting · 1 done · next: Lead',
    blocked: '2 Groups: 1 blocked · 1 running · next: Lead',
    large: '5 Groups: 5 running',
  }],
  ['pt-BR', {
    atWork: '2 Grupos: 1 trabalhando · 1 concluído',
    notStarted: '2 Grupos: 2 aguardando · a seguir: Lead',
    stopped: '2 Grupos: 1 aguardando · 1 concluído · a seguir: Lead',
    blocked: '2 Grupos: 1 bloqueado · 1 trabalhando · a seguir: Lead',
    large: '5 Grupos: 5 trabalhando',
  }],
]) {
  test(`a Lane says how many of its Groups stand where and who acts next, in Members and in Overview (${language})`, async () => {
    const [role, leads] = language === 'en' ? ['Sub-coordinator', 'leads'] : ['Subcoordenador', 'lidera']
    for (const [story, facts] of Object.entries(words)) {
      const { pane, env } = await open(story, language)
      assert.equal(factsOf(pane), facts, story)
      assert.equal(textOf(memberRow(pane, 'orchestrator-1').querySelector('[data-member-role]')), role, story)
      await click(pane.querySelector('[data-tab="overview"]'))
      assert.deepEqual(lines(pane), [`Orchestrator ${leads} ${facts}`], story)
      await cleanup()
      env.unload()
    }
  })
}

test('with a free sub-coordinator the next step is its own, also for a Member that must act', async () => {
  const over = { next_actor: 'orchestrator-1', acting: 'orchestrator-1', reason: 'ended_changedunread' }
  const pieces = [['Login', { 'coder-1': 'accepted' , 'rev-1': 'done' }], ['Search', { 'coder-2': ['blocked', over], 'rev-2': 'done' }]]
  const must = await open(laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces }] }))
  assert.equal(factsOf(must.pane), '2 Groups: 1 blocked · 1 done · next: @orchestrator-1')
  await cleanup()
  const reports = await open(laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: pieces.map(([title, crew], g) => [title, Object.fromEntries(Object.keys(crew).map((name) => [name, 'done']))]) }] }))
  assert.equal(factsOf(reports.pane), '2 Groups: 2 done · next: @orchestrator-1', 'it still owes its report')
})

test('the next step follows the row of each Member, also when the engine names nobody for an alert', async () => {
  const LEAD = 'coordinator'
  for (const [what, fields, facts] of [
    ['a [blocked] post that nobody answered yet', { run_state: 'stopped', status: 'idle', state: 'waiting', waiting_on: [LEAD], rule: '' }, '2 Groups: 1 running · 1 waiting · next: Lead'],
    ['an alert without a name', { run_state: 'stopped', status: 'needs_attention', state: 'must_act', next_actor: null, reason: 'unknown', rule: '' }, '2 Groups: 1 blocked · 1 running · next: Lead'],
    ['a question to a colleague', { run_state: 'stopped', status: 'idle', state: 'waiting', waiting_on: ['coder-1'], rule: '' }, '2 Groups: 1 running · 1 waiting'],
    ['a Run that ended without [done]', { run_state: 'stopped', status: 'idle', state: 'must_act', rule: 'run_ended' }, '2 Groups: 1 blocked · 1 running · next: Lead'],
    ['the same with a free manager', { run_state: 'stopped', status: 'idle', state: 'must_act', rule: 'run_ended', acting: 'orchestrator-1' }, '2 Groups: 1 blocked · 1 running · next: @orchestrator-1'],
    ['a producer that repairs in its own Run', { run_state: 'running', status: 'done', state: 'must_act', rule: 'latest_post_done' }, '2 Groups: 1 blocked · 1 running'],
  ]) {
    const { pane, env } = await open(laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'done' }], ['Search', { 'coder-2': ['working', fields], 'rev-2': 'done' }]] }] }))
    assert.equal(factsOf(pane), facts, what)
    await cleanup()
    env.unload()
  }
})

test('what needs an action comes first: the Lane before the others, and its Group in it', async () => {
  const { pane } = await open(laneSwarm({
    lanes: [
      { name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'working' }], ['Search', { 'coder-2': 'working', 'rev-2': 'working' }]] },
      { name: 'orchestrator-2', pieces: [['Export', { 'coder-3': 'working', 'rev-3': 'working' }], ['Import', { 'coder-4': 'blocked', 'rev-4': 'working' }]] },
    ],
    lone: [['Notes', { 'coder-5': 'blocked', 'rev-5': 'working' }]],
  }))
  assert.deepEqual([...pane.querySelectorAll('[data-lane], [data-work-group]')].map((el) => el.getAttribute('data-lane') ?? el.getAttribute('data-work-group')), ['orchestrator-2', 'coder-4', 'coder-3', 'coder-5', 'orchestrator-1', 'coder-1', 'coder-2'])
})

test('a lone Group and a direct Member stand beside a Lane as without one, and not in it', async () => {
  const { pane } = await open('beside')
  assert.equal(lane(pane).contains(group(pane, 'coder-5')), false)
  assert.equal(headOf(group(pane, 'coder-5')).getAttribute('aria-level'), '3')
  assert.deepEqual(rowsIn(pane.querySelector('[data-member-group="active"]')), ['scout-1'], 'the sub-coordinator is in its Lane')
  assert.equal(textOf(memberRow(pane, 'scout-1').querySelector('[data-member-role]')), 'Scout')
})

test('a retired sub-coordinator leads nobody: its Groups stand by themselves, and it is among the retired', async () => {
  const { pane } = await open('retired')
  assert.equal(has(pane, '[data-lane]'), false)
  assert.equal(headOf(group(pane, 'coder-1')).getAttribute('aria-level'), '3')
  await click(pane.querySelector('[data-member-group="retired"] button'))
  assert.deepEqual(rowsIn(pane.querySelector('[data-member-group="retired"]')), ['orchestrator-1'])
  await click(pane.querySelector('[data-tab="overview"]'))
  assert.deepEqual(lines(pane), [])
})

test('a finished Lane is closed among the finished Groups, which count its Groups, and after the end all are there', async () => {
  const { pane, env } = await open('finished')
  const finished = () => pane.querySelector('[data-finished-groups]')
  assert.equal(textOf(headOf(finished())), 'Finished Groups 2')
  assert.equal(lane(pane) === null, true)
  await toggle(finished())
  assert.equal(finished().contains(lane(pane)), true)
  assert.equal(headOf(lane(pane)).querySelector('button').getAttribute('aria-expanded'), 'false')
  env.backend.setState('sw1', 'closed')
  await env.tick(1500)
  assert.equal(textOf(headOf(finished())), 'Groups 4')
  assert.deepEqual(names(finished(), '[data-lane]', 'data-lane'), ['orchestrator-1', 'orchestrator-2'])
  assert.equal(/next/.test(textOf(finished())), false, 'nobody acts after the end')
})

test('a Lane folds as a whole with the keyboard control of a Group, and keeps the folds inside it', async () => {
  const { pane } = await open('atWork')
  await toggle(group(pane, 'coder-1'))
  const button = headOf(lane(pane)).querySelector('button')
  button.focus()
  await click(button)
  assert.deepEqual(rowsIn(pane), ['coordinator'])
  assert.equal(document.activeElement === button, true)
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  await click(button)
  assert.deepEqual(rowsIn(lane(pane)), ['orchestrator-1'], 'Login is still closed')
})

test('the search finds a Member, a title and the sub-coordinator inside a Lane, under its heading', async () => {
  const { pane } = await open('beside')
  await search(pane, 'rev-2')
  assert.deepEqual(rowsIn(pane), ['rev-2'])
  assert.equal(lane(pane).contains(memberRow(pane, 'rev-2')), true)
  assert.equal(factsOf(pane), '2 Groups: 1 running · 1 done', 'the heading speaks of the whole Lane')
  await search(pane, 'login')
  assert.deepEqual(rowsIn(pane), ['coder-1', 'rev-1'])
  await search(pane, 'sub-coord')
  assert.deepEqual(rowsIn(pane), ['orchestrator-1'])
  await search(pane, 'release')
  assert.deepEqual([has(pane, '[data-lane]'), rowsIn(pane)], [false, ['coder-5', 'rev-5']])
})

test('a way to a Member opens the folds of its Lane', async () => {
  const { pane, env } = await open('finished')
  for (const name of ['rev-2', 'orchestrator-1']) {
    await act(async () => { env.fake.lastWorkspace() })
    await click(pane.querySelector('[data-tab="graph"]'))
    const ant = pane.querySelector(`[data-colony-ant="${name}"]`)
    await click(ant)
    assert.equal(lane(pane).contains(memberRow(pane, name)), true, name)
    assert.equal(memberRow(pane, name).contains(document.activeElement), true, name)
    await toggle(pane.querySelector('[data-finished-groups]'))
  }
})

test('Overview names each sub-coordinator below the Lead in a list, whatever Member is chosen', async () => {
  const { pane } = await openOverview('two')
  const list = pane.querySelector('[data-overview-lanes]')
  assert.deepEqual([list.getAttribute('role'), list.getAttribute('aria-label')], ['list', 'Sub-coordinators'])
  assert.deepEqual(names(list, '[role="listitem"]', 'data-overview-lane'), ['orchestrator-1', 'orchestrator-2'])
  assert.deepEqual(lines(pane), ['Orchestrator 1 leads 2 Groups: 1 running · 1 done', 'Orchestrator 2 leads 2 Groups: 2 running'])
  const after = (a, b) => Boolean(a.compareDocumentPosition(b) & window.Node.DOCUMENT_POSITION_FOLLOWING)
  assert.equal(after(pane.querySelector('[data-team-lead]'), list) && after(list, pane.querySelector('[data-team-row]')), true)
  await click(pane.querySelector('[data-team-tile="coder-1"]'))
  assert.equal(lines(pane).length, 2)
})

test('without a Lane nothing of it is there, also where producers lead their checkers', async () => {
  const { pane } = await open(noLane())
  assert.equal(has(pane, '[data-lane]'), false)
  await click(pane.querySelector('[data-tab="overview"]'))
  assert.equal(has(pane, '[data-overview-lanes]'), false)
})
