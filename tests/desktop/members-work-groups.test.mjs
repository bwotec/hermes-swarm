// Members by piece of work: a heading for each Group the engine sends, around the rows of today.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, button, cleanup, click, member, memberRow, openMembers, settle, showRetired, textOf } from './harness.mjs'

const { memberGroupsOf } = await import(new URL(`file://${PLUGIN_PATH}`).href)

afterEach(cleanup)

const lead = member('coordinator', { role: 'coordinator', state: 'lead' })
const working = (name, extra = {}) => member(name, { state: 'working', subagent_id: `sa-${name}`, ...extra })
const row = (state, status, extra) => (name, more = {}) => member(name, { run_state: 'stopped', status, state, rule: 'latest_post_done', subagent_id: `sa-${name}`, ...extra, ...more })
const done = row('done', 'done')
const accepted = row('accepted', 'done')
const waiting = row('awaiting_verdict', 'done')
const blocked = row('must_act', 'needs_attention', { rule: 'ended_with_unread' })
const retired = row('retired', 'done', { run_state: 'killed', killed_at: 5, rule: 'member_killed' })

/** Four pieces of work and three direct Members. */
const members = [
  lead,
  accepted('coder-1'), retired('rev-1', { role: 'verifier' }),
  working('coder-2'), done('rev-2', { role: 'verifier' }), retired('rev-3', { role: 'verifier' }),
  blocked('coder-3'), working('rev-4', { role: 'verifier' }),
  waiting('coder-4'),
  working('scout-1', { role: 'scout' }), done('scout-2', { role: 'scout' }), retired('scout-3', { role: 'scout' }),
]
const member_groups = [
  { title: 'The old reader', members: ['coder-1', 'rev-1'] },
  { title: 'Read the new format', members: ['coder-2', 'rev-2', 'rev-3'] },
  { title: 'Undo a change', members: ['coder-3', 'rev-4'] },
  { title: null, members: ['coder-4'] },
]
const plan = { threads: [{ title: 'Build', tasks: [{ title: 'Read the new format', owner: 'coder-2' }] }] }
const swarm = { members, member_groups, plan }

const groupEl = (pane, id) => pane.querySelector(`[data-work-group="${id}"]`)
const section = (pane, key) => pane.querySelector(`[data-member-group="${key}"]`)
const toggleOf = (root) => root.querySelector('[role="heading"] button[aria-expanded]')
const isOpen = (root) => toggleOf(root).getAttribute('aria-expanded') === 'true'
const rowsIn = (root) => [...(root?.querySelectorAll('[data-member-row]') ?? [])].map((el) => el.getAttribute('data-member-row'))
const order = (pane) => [...pane.querySelectorAll('[data-work-group], [data-member-group], [data-finished-groups]')].map((el) => el.getAttribute('data-work-group') ?? el.getAttribute('data-member-group') ?? 'finished')
const tally = (pane, id) => textOf(groupEl(pane, id).querySelector('[data-group-tally]'))
const search = async (pane, value) => {
  const input = pane.querySelector('[data-members-search] input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}

test('each Group has a heading with its title and what its Members do, the one that needs an action first', async () => {
  const { pane } = await openMembers({ swarm })
  assert.deepEqual(order(pane), ['coder-3', 'coder-2', 'coder-4', 'active', 'standingBy', 'finished', 'retired'])
  assert.deepEqual(['coder-3', 'coder-2', 'coder-4'].map((id) => textOf(groupEl(pane, id).querySelector('[data-group-title]'))), ['Undo a change', 'Read the new format', '@coder-4'])
  assert.equal(tally(pane, 'coder-3'), '1 blocked · 1 running')
  assert.equal(tally(pane, 'coder-2'), '1 running · 1 done · 1 retired')
  assert.equal(tally(pane, 'coder-4'), '1 waiting')
  assert.deepEqual(rowsIn(groupEl(pane, 'coder-3')), ['coder-3', 'rev-4'])
  // Every Member has one row or one fold.
  assert.deepEqual(rowsIn(section(pane, 'active')), ['scout-1'])
  assert.deepEqual(rowsIn(section(pane, 'standingBy')), ['scout-2'])
  assert.equal(memberRow(pane, 'coordinator').closest('[data-work-group]') === null, true)
})

test('direct Members keep the headings of today, which say that they are in no Group', async () => {
  const { pane } = await openMembers({ swarm })
  const heading = (key) => textOf(section(pane, key).querySelector('[role="heading"]'))
  assert.deepEqual(['active', 'standingBy', 'retired'].map(heading), ['Active · no Group 1', 'Standing by · no Group 1', 'Retired · no Group 1'])
  await click(toggleOf(section(pane, 'retired')))
  assert.deepEqual(rowsIn(section(pane, 'retired')), ['scout-3'])
})

test('a card leaves out the task that its Group has in the heading, and only that one', async () => {
  const tasks = [['Read  the new\nformat', 'coder-2'], ['Undo', 'coder-3'], ['Look around', 'scout-1']].map(([title, owner]) => ({ title, owner }))
  const { pane } = await openMembers({ swarm: { ...swarm, plan: { threads: [{ title: 'Build', tasks }] } } })
  const taskOf = (name) => memberRow(pane, name).querySelector('[data-member-task]')
  assert.equal(absent(memberRow(pane, 'coder-2'), '[data-member-task]'), true, 'the heading says it one line above')
  assert.equal(textOf(memberRow(pane, 'coder-2')).includes('format'), false)
  assert.equal(textOf(taskOf('coder-3')), 'Undo', 'its Group has another title')
  assert.equal(textOf(taskOf('scout-1')), 'Look around', 'a direct Member')
  await search(pane, 'look a')
  assert.deepEqual(rowsIn(pane), ['scout-1'])
})

test('finished Groups are closed behind one line, and each can be opened', async () => {
  const { pane } = await openMembers({ swarm })
  const finished = pane.querySelector('[data-finished-groups]')
  assert.equal(textOf(finished), 'Finished Groups 1')
  assert.equal(isOpen(finished), false)
  await click(toggleOf(finished))
  const group = groupEl(pane, 'coder-1')
  assert.equal(finished.contains(group) && !isOpen(group), true)
  assert.equal(tally(pane, 'coder-1'), '1 done · 1 retired')
  assert.deepEqual(rowsIn(group), [])
  await click(toggleOf(group))
  assert.deepEqual(rowsIn(group), ['coder-1', 'rev-1'])
})

test('a Group in work folds its retired Members, and closes and opens as a whole', async () => {
  const { pane } = await openMembers({ swarm })
  const group = groupEl(pane, 'coder-2')
  assert.deepEqual(rowsIn(group), ['coder-2', 'rev-2'])
  const fold = group.querySelector('[data-group-retired] button[aria-expanded]')
  assert.equal(textOf(fold), 'Retired 1')
  await click(fold)
  assert.deepEqual(rowsIn(group), ['coder-2', 'rev-2', 'rev-3'])
  await click(toggleOf(group))
  assert.deepEqual([isOpen(group), rowsIn(group)], [false, []])
  await click(toggleOf(group))
  assert.deepEqual([isOpen(group), rowsIn(group)], [true, ['coder-2', 'rev-2', 'rev-3']])
})

test('each heading is a heading and its button has the whole title as its name', async () => {
  const { pane } = await openMembers({ swarm })
  await click(toggleOf(pane.querySelector('[data-finished-groups]')))
  const levels = [...pane.querySelectorAll('[data-work-group] [role="heading"], [data-member-group] [role="heading"], [data-finished-groups] [role="heading"]')].map((el) => [textOf(el), el.getAttribute('aria-level')])
  assert.deepEqual(levels, [
    ['Undo a change 1 blocked · 1 running', '3'],
    ['Read the new format 1 running · 1 done · 1 retired', '3'],
    ['Retired 1', '4'],
    ['@coder-4 1 waiting', '3'],
    ['Active · no Group 1', '3'],
    ['Standing by · no Group 1', '3'],
    ['Finished Groups 1', '3'],
    ['The old reader 1 done · 1 retired', '4'],
    ['Retired · no Group 1', '3'],
  ])
  for (const el of pane.querySelectorAll('[data-work-group] [role="heading"] > *')) assert.equal(el.tagName, 'BUTTON')
})

test('the search looks in every Group, open or not, and a title brings its whole Group', async () => {
  const { pane } = await openMembers({ swarm })
  await search(pane, 'rev-1')
  assert.deepEqual(rowsIn(pane), ['rev-1'])
  assert.equal(tally(pane, 'coder-1'), '1 done · 1 retired', 'the heading still speaks of the whole Group')
  await search(pane, 'verifier')
  assert.deepEqual(rowsIn(pane), ['rev-4', 'rev-2', 'rev-3', 'rev-1'])
  await search(pane, 'undo a')
  assert.deepEqual(rowsIn(pane), ['coder-3', 'rev-4'])
  await search(pane, 'nobody')
  assert.equal(textOf(pane).includes('No matching Members.'), true)
  await search(pane, '')
  assert.equal(isOpen(groupEl(pane, 'coder-2')), true)
  assert.equal(isOpen(pane.querySelector('[data-finished-groups]')), false)
})

test('a jump to a Member opens every fold around it', async () => {
  for (const name of ['rev-1', 'rev-3', 'scout-3', 'coder-1']) {
    const { pane } = await openMembers({ swarm: { ...swarm, posts: members.map((m) => ({ author: m.name, text: '@coder-1 look' })) } })
    await click(button(pane, 'Graph'))
    await showRetired(pane)
    // By job, where the ants of a finished Group are drawn too.
    await click(pane.querySelector(`[data-colony-ant="${name}"]`))
    assert.equal(memberRow(pane, name)?.contains(document.activeElement), true, name)
    await cleanup()
  }
})

test('pt-BR names the Groups and counts one and many', async () => {
  const many = { members: [lead, blocked('coder-1'), blocked('rev-1'), working('rev-2'), working('rev-3'), waiting('rev-4'), done('rev-5'), done('rev-6'), retired('rev-7'), accepted('coder-2'), done('scout-1')], member_groups: [{ title: 'Leitor', members: ['coder-1', 'rev-1', 'rev-2', 'rev-3', 'rev-4', 'rev-5', 'rev-6', 'rev-7'] }, { title: null, members: ['coder-2'] }] }
  const { pane } = await openMembers({ language: 'pt-BR', swarm: many })
  assert.equal(tally(pane, 'coder-1'), '2 bloqueados · 2 trabalhando · 1 aguardando · 2 concluídos · 1 encerrado')
  assert.equal(textOf(pane.querySelector('[data-finished-groups]')), 'Grupos concluídos 1')
  assert.equal(textOf(section(pane, 'standingBy').querySelector('[role="heading"]')), 'Em espera · sem Grupo 1')
})

test('a Swarm that ended keeps all its Groups closed under one open line', async () => {
  const { pane } = await openMembers({ swarm: { ...swarm, state: 'closed' } })
  assert.deepEqual(order(pane), ['team', 'finished', 'coder-1', 'coder-2', 'coder-3', 'coder-4', 'retired'])
  assert.equal(textOf(pane.querySelector('[data-finished-groups] [role="heading"]')), 'Groups 4')
  assert.deepEqual(rowsIn(pane), ['coordinator', 'scout-1', 'scout-2'])
})

test('without Groups in the answer the tab has only its sections by state', async () => {
  const { pane } = await openMembers({ swarm: { members } })
  assert.deepEqual(order(pane), ['blocked', 'active', 'standingBy', 'retired'])
  assert.equal(textOf(section(pane, 'active').querySelector('[role="heading"]')), 'Active 3')
})

test('Groups come and go with a poll', async () => {
  const { pane, env } = await openMembers({ swarm })
  const stored = env.backend.swarm('sw1')
  stored.member_groups = undefined
  env.backend.addPost('sw1', { author: 'coder-2', text: 'x' })
  await env.tick()
  assert.equal(absent(pane, '[data-work-group]'), true)
  stored.member_groups = member_groups
  env.backend.addPost('sw1', { author: 'coder-2', text: 'y' })
  await env.tick()
  assert.equal(order(pane).includes('coder-2'), true)
})

test('the reader of the Groups gives each Member once and passes over what it does not know', () => {
  const detail = { members: [{ name: 'a-1' }, { name: 'b-1' }], memberGroups: [{ title: '  ', members: ['a-1', 'gone-1'] }, { title: 'T', members: ['a-1', 'b-1'] }, { title: 'No one', members: ['gone-2'] }, null, { title: 'Old' }] }
  assert.deepEqual(memberGroupsOf(detail), [{ id: 'a-1', title: '@a-1', members: [{ name: 'a-1' }] }, { id: 'b-1', title: 'T', members: [{ name: 'b-1' }] }])
  assert.deepEqual(memberGroupsOf({ members: [] }), [])
})
