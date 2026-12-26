// Members in no Group that need an action stand in a section of their own, above Active, by the rule of the Groups.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { REPO, absent, act, button, cleanup, click, member, memberRow, openMembers, run, textOf, type } from './harness.mjs'
import { issue, linksOf, openWork } from './member-work-backend.mjs'

let restoreLayout = null
afterEach(async () => {
  restoreLayout?.()
  restoreLayout = null
  await cleanup()
})

const T = 1_800_000_000
const lead = member('coordinator', { role: 'coordinator', state: 'lead' })
const row = (facts) => (name, more = {}) => member(name, { run_state: 'stopped', subagent_id: `sa-${name}`, ...facts, ...more })
const working = row({ run_state: 'running', status: 'working', state: 'working', rule: 'run_active' })
const done = row({ status: 'done', state: 'done', rule: 'latest_post_done' })
const mustAct = row({ status: 'needs_attention', state: 'must_act', rule: 'ended_with_unread' })
const asking = row({ status: 'needs_attention', state: 'waiting', rule: 'unanswered_question', waiting_on: ['coordinator'] })
const stuck = row({ run_state: 'running', status: 'needs_attention', state: 'must_act', rule: 'run_unconfirmed', state_reason: 'silent_run', silent_after_seconds: 600 })
const retired = row({ run_state: 'killed', killed_at: 5, status: 'done', state: 'retired', rule: 'member_killed' })

/** Every state that the engine projects for a worker, with the rules that lead to it, and whether it needs an action. */
const ROWS = [
  ['working', false, working],
  ['waiting', true, asking],
  ['waiting', false, row({ status: 'review', state: 'waiting', rule: 'checkpoint_awaiting_review' })],
  ['awaiting_verdict', false, row({ status: 'done', state: 'awaiting_verdict', rule: 'latest_post_done' })],
  ['accepted', false, row({ status: 'done', state: 'accepted', rule: 'latest_post_done' })],
  ['done', false, done],
  ['must_act', true, mustAct],
  ['must_act', true, stuck],
  ['must_act', true, row({ status: 'idle', state: 'must_act', rule: 'run_ended', state_reason: 'stopped_without_done' })],
  ['must_act', true, row({ status: 'done', state: 'must_act', rule: 'latest_post_done', state_reason: 'rejected' })],
  ['must_act', true, row({ run_state: 'running', status: 'needs_attention', state: 'must_act', rule: 'run_unconfirmed', state_reason: 'interrupted' })],
  ['queued', false, row({ run_state: 'planned', status: 'queued', state: 'queued', rule: 'awaiting_start' })],
  ['retired', false, retired],
  ['interrupted', false, row({ run_state: 'running', status: 'idle', state: 'interrupted', rule: 'run_interrupted' })],
]

const section = (pane, key) => pane.querySelector(`[data-member-group="${key}"]`)
const sections = (pane) => [...pane.querySelectorAll('[data-member-group]')].map((el) => el.getAttribute('data-member-group'))
const namesIn = (root) => [...(root?.querySelectorAll('[data-member-row]') ?? [])].map((el) => el.getAttribute('data-member-row'))
const heading = (pane, key) => textOf(section(pane, key)?.querySelector('[role="heading"]'))
const placeOf = (pane, name) => memberRow(pane, name).closest('[data-member-group]').getAttribute('data-member-group')
const search = (pane, value) => type(pane.querySelector('[data-members-search] input'), value)
const poll = async (env, members) => {
  env.backend.setMembers('sw1', members)
  await env.tick()
}

/** Two at work, two that delivered, one that must act and one that asks: the last two posted before the others. */
const six = [lead, working('w-1'), working('w-2'), done('w-3', { last_post_seq: 9 }), mustAct('w-4', { last_post_seq: 2 }), asking('w-5', { last_post_seq: 4 }), done('w-6', { last_post_seq: 7 })]

test('who needs an action stands above Active, and Standing by holds only who delivered', async () => {
  const { pane } = await openMembers({ swarm: { members: six } })
  assert.deepEqual(sections(pane), ['blocked', 'active', 'standingBy'])
  assert.deepEqual(namesIn(section(pane, 'blocked')), ['w-4', 'w-5'])
  assert.deepEqual(namesIn(section(pane, 'active')), ['w-1', 'w-2'])
  assert.deepEqual(namesIn(section(pane, 'standingBy')), ['w-3', 'w-6'])
  assert.deepEqual(namesIn(pane), ['coordinator', 'w-4', 'w-5', 'w-1', 'w-2', 'w-3', 'w-6'], 'each has one row, under the Lead')
})

test('without such a Member there is no section', async () => {
  const { pane } = await openMembers({ swarm: { members: six.filter(({ name }) => !['w-4', 'w-5'].includes(name)) } })
  assert.deepEqual(sections(pane), ['active', 'standingBy'])
})

test('a Group and a direct Member get the same answer for every state that the engine projects', async () => {
  const source = readFileSync(path.join(REPO, 'swarm_board/core/projection.py'), 'utf8')
  const projected = [...source.match(/^MemberState = Literal\[([^\]]+)\]/m)[1].matchAll(/"(\w+)"/g)].map((m) => m[1])
  assert.deepEqual([...new Set(ROWS.map(([state]) => state))].sort(), projected.filter((state) => state !== 'lead').sort())

  for (const [state, needsAction, make] of ROWS) {
    const direct = make('direct-1')
    const { pane } = await openMembers({
      swarm: {
        members: [lead, working('other-1'), working('other-2'), make('grouped-1'), make('grouped-2'), direct],
        // A Group at work stands first until one that needs an action passes it.
        member_groups: [{ title: 'At work', members: ['other-1', 'other-2'] }, { title: 'Same state', members: ['grouped-1', 'grouped-2'] }],
      },
    })
    const label = `${state} by ${direct.rule}, ${direct.state_reason ?? 'no reason'}`
    assert.equal(pane.querySelector('[data-work-group]').getAttribute('data-work-group') === 'grouped-1', needsAction, `Group: ${label}`)
    assert.equal(sections(pane).includes('blocked'), needsAction, `direct Member: ${label}`)
    await cleanup()
  }
})

test('who must act comes before who waits for an answer, and in each the newest post first', async () => {
  const members = [lead, asking('ask-old', { last_post_seq: 5 }), mustAct('act-silent'), mustAct('act-old', { last_post_seq: 1 }), asking('ask-new', { last_post_seq: 9 }), stuck('act-stuck', { last_post_seq: 2 }), mustAct('act-new', { last_post_seq: 3 })]
  const { pane } = await openMembers({ swarm: { members } })
  assert.deepEqual(namesIn(section(pane, 'blocked')), ['act-new', 'act-stuck', 'act-old', 'act-silent', 'ask-new', 'ask-old'])
})

test('a Stuck Member is there with its times, and its task stays on a line of its own', async () => {
  const runs = [run('w-1', { started_at: T - 1200, ended_at: null, end_status: null, last_activity_at: T - 600 })]
  const plan = { threads: [{ title: 'Build', tasks: [{ title: 'Read the format', owner: 'w-1' }, { title: 'Write it', owner: 'w-2' }] }] }
  const { pane } = await openMembers({ swarm: { members: [lead, stuck('w-1'), mustAct('w-2')], runs, plan } })
  assert.deepEqual(namesIn(section(pane, 'blocked')), ['w-1', 'w-2'])
  assert.equal(textOf(memberRow(pane, 'w-1').querySelector('[data-status]')), 'Stuck · no activity for 10 min')
  assert.equal(textOf(memberRow(pane, 'w-1').querySelector('[data-member-activity]')), 'Last active 20 min ago')
  const isBesideHandle = (name) => memberRow(pane, name).querySelector('[data-member-head]').contains(memberRow(pane, name).querySelector('[data-member-task]'))
  assert.deepEqual(['w-1', 'w-2'].map(isBesideHandle), [false, true], 'as in Active and in Standing by')
})

test('who waits for a verdict or is calm after a restart stays where it was', async () => {
  const members = [lead, row({ status: 'done', state: 'awaiting_verdict', rule: 'latest_post_done' })('w-1'), row({ run_state: 'running', status: 'idle', state: 'interrupted', rule: 'run_interrupted' })('w-2')]
  const { pane } = await openMembers({ swarm: { members } })
  assert.deepEqual(sections(pane), ['active', 'standingBy'])
  assert.deepEqual([placeOf(pane, 'w-1'), placeOf(pane, 'w-2')], ['standingBy', 'active'])
})

test('a row moves with the need, is there once, and keeps the focus on its control', async () => {
  const { pane, env } = await openMembers({ swarm: { members: [lead, working('w-1'), mustAct('w-2', { last_post_seq: 1 }), done('w-3')] } })
  for (const control of ['transcript', 'posts', 'last-post']) {
    await act(async () => memberRow(pane, 'w-2').querySelector(`[data-member-control="${control}"]`).focus())
    for (const [make, place] of [[working, 'active'], [asking, 'blocked'], [done, 'standingBy'], [mustAct, 'blocked']]) {
      await poll(env, [lead, working('w-1'), make('w-2', { last_post_seq: 1 }), done('w-3')])
      assert.equal(placeOf(pane, 'w-2'), place)
      assert.equal(namesIn(pane).filter((name) => name === 'w-2').length, 1)
      const focused = document.activeElement
      assert.deepEqual([focused.closest('[data-member-row]')?.getAttribute('data-member-row'), focused.getAttribute('data-member-control')], ['w-2', control], `${control} in ${place}`)
    }
  }
})

/** The row of `w-1` with six links, two of them with one number in two repositories, and a model name. */
const NUMBERS = [15, 14, 13, 12, 11]
async function openLinks(make) {
  const refs = [...NUMBERS.map((n) => issue(n)), { ...issue(12), repo: 'acme/lib', url: 'https://github.com/acme/lib/issues/12' }]
  const runs = [run('w-1', { model: 'example/one', ended_at: T, end_status: 'completed' })]
  const { pane, env } = await openWork({ swarm: { members: [lead, make('w-1'), done('w-2')], runs }, plain: { 'w-1': refs } })
  const more = () => memberRow(pane, 'w-1').querySelector('[data-work-more]')
  return { pane, env, more, move: (next) => poll(env, [lead, next('w-1'), done('w-2')]) }
}
const isFocused = (el) => Boolean(el) && document.activeElement === el

for (const [from, to, place] of [[mustAct, done, 'standingBy'], [done, mustAct, 'blocked'], [mustAct, working, 'active']]) {
  test(`the work line stays open and each of its links keeps the focus when the row moves to ${place}`, async () => {
    const { pane, more, move } = await openLinks(from)
    await click(more())
    for (const i of Array(6).keys()) {
      await act(async () => linksOf(pane, 'w-1')[i].focus())
      await move(to)
      assert.equal(placeOf(pane, 'w-1'), place)
      assert.deepEqual([linksOf(pane, 'w-1').length, more().getAttribute('aria-expanded')], [6, 'true'])
      assert.equal(isFocused(linksOf(pane, 'w-1')[i]), true, `link ${i + 1}`)
      await move(from)
      assert.equal(isFocused(linksOf(pane, 'w-1')[i]), true, `link ${i + 1}, back`)
    }
    await act(async () => more().focus())
    await move(to)
    assert.equal(isFocused(more()), true, 'the button of the line')
    await click(more())
    await move(from)
    assert.equal(linksOf(pane, 'w-1').length, 4, 'a closed line stays closed')
  })

  test(`the model name keeps the focus when the row moves to ${place}`, async () => {
    const { pane, move } = await openLinks(from)
    await act(async () => memberRow(pane, 'w-1').querySelector('[data-member-model]').focus())
    await move(to)
    assert.equal(placeOf(pane, 'w-1'), place)
    assert.equal(isFocused(memberRow(pane, 'w-1').querySelector('[data-member-model]')), true)
  })
}

test('a move takes no focus from where the reader went, and a control that is gone leaves it alone', async () => {
  const { pane, env, more, move } = await openLinks(mustAct)
  await click(more())
  await act(async () => linksOf(pane, 'w-1')[5].focus())
  const other = button(memberRow(pane, 'w-2'), 'Posts')
  await act(async () => other.focus())
  await move(done)
  assert.equal(isFocused(other), true)
  await act(async () => linksOf(pane, 'w-1')[5].focus())
  await move(done) // a poll sees the focus on the link
  await act(async () => document.activeElement.blur())
  await move(mustAct)
  assert.equal(document.activeElement.tagName, 'BODY', 'the reader left the link before the move')
  await move(done)
  await act(async () => memberRow(pane, 'w-1').querySelector('[data-member-model]').focus())
  env.backend.swarm('sw1').runs = [run('w-1', { ended_at: T, end_status: 'completed' })]
  await move(mustAct)
  assert.equal(absent(memberRow(pane, 'w-1'), '[data-member-model]'), true)
  assert.equal(document.activeElement.tagName, 'BODY')
})

test('an open work line opens no other one', async () => {
  const refs = NUMBERS.map((n) => issue(n))
  const { pane } = await openWork({ swarm: { members: [lead, mustAct('w-1'), mustAct('w-2')] }, plain: { 'w-1': refs, 'w-2': refs } })
  await click(memberRow(pane, 'w-1').querySelector('[data-work-more]'))
  assert.deepEqual(['w-1', 'w-2'].map((name) => linksOf(pane, name).length), [5, 4])
})

test('a Group keeps its rows, and Retired and a Swarm that ended have no Blocked', async () => {
  const members = [...six, retired('gone-1', { last_post_seq: 1 })]
  const member_groups = [{ title: 'One', members: ['w-1', 'w-3'] }, { title: 'Two', members: ['w-6', 'w-4'] }]
  const { pane } = await openMembers({ swarm: { members, member_groups } })
  assert.deepEqual([...pane.querySelectorAll('[data-work-group]')].map(namesIn), [['w-6', 'w-4'], ['w-1', 'w-3']])
  assert.deepEqual(sections(pane), ['blocked', 'active', 'retired'])
  assert.deepEqual(namesIn(section(pane, 'blocked')), ['w-5'])
  const task = { threads: [{ title: 'Build', tasks: [{ title: 'Read', owner: 'w-4' }] }] }
  await cleanup()
  const again = await openMembers({ swarm: { members, member_groups, plan: task } })
  const inGroup = memberRow(again.pane, 'w-4')
  assert.equal(inGroup.querySelector('[data-member-head]').contains(inGroup.querySelector('[data-member-task]')), true, 'the row of a Group looks as before')
  for (const state of ['closed', 'abandoned']) {
    await cleanup()
    const ended = await openMembers({ swarm: { members, state } })
    assert.deepEqual(sections(ended.pane), ['team', 'retired'], state)
    assert.deepEqual(namesIn(section(ended.pane, 'team')), ['w-1', 'w-2', 'w-3', 'w-4', 'w-5', 'w-6'], state)
  }
})

test('the results of a search stand in the sections by state, and Blocked is back after it', async () => {
  const { pane } = await openMembers({ swarm: { members: six } })
  const inSections = () => Object.fromEntries(sections(pane).map((key) => [key, namesIn(section(pane, key))]))
  await search(pane, 'w-')
  assert.deepEqual(inSections(), { active: ['w-1', 'w-2'], standingBy: ['w-3', 'w-6', 'w-5', 'w-4'] })
  await search(pane, 'waiting on @coord')
  assert.deepEqual(inSections(), { standingBy: ['w-5'] })
  await search(pane, '')
  assert.deepEqual(sections(pane), ['blocked', 'active', 'standingBy'])
})

for (const [language, alone, direct] of [
  ['en', 'Blocked 2', 'Blocked · no Group 2'],
  ['pt-BR', 'Bloqueados 2', 'Bloqueados · sem Grupo 2'],
]) {
  test(`${language}: the heading has the count, and says no Group where there are Groups`, async () => {
    const plain = await openMembers({ language, swarm: { members: six } })
    assert.equal(heading(plain.pane, 'blocked'), alone)
    await cleanup()
    const { pane } = await openMembers({ language, swarm: { members: six, member_groups: [{ title: 'One', members: ['w-1', 'w-3'] }] } })
    assert.equal(heading(pane, 'blocked'), direct)
    const order = [...pane.querySelectorAll('[data-work-group], [data-member-group]')].map((el) => el.getAttribute('data-work-group') ?? el.getAttribute('data-member-group'))
    assert.deepEqual(order, ['w-1', 'blocked', 'active', 'standingBy'], 'after the Groups')
  })
}

test('a Member that comes to the section does not move the row that is being read', async () => {
  const ROW = 100
  const proto = window.HTMLElement.prototype
  const saved = ['scrollTop', 'getBoundingClientRect'].map((key) => [key, Object.getOwnPropertyDescriptor(proto, key)])
  const isBody = (el) => el.getAttribute('role') === 'tabpanel'
  const rect = (top, height) => ({ top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top })
  let scrolled = 0
  Object.defineProperty(proto, 'scrollTop', { configurable: true, get() { return isBody(this) ? scrolled : 0 }, set(value) { if (isBody(this)) scrolled = value } })
  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (isBody(this)) return rect(0, 3 * ROW)
    const body = this.hasAttribute('data-member-row') ? this.closest('[role="tabpanel"]') : null
    return body ? rect(namesIn(body).indexOf(this.getAttribute('data-member-row')) * ROW - scrolled, ROW) : rect(0, 0)
  }
  restoreLayout = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, key, descriptor)
      else delete proto[key]
    }
  }
  const names = [...'abcdefgh']
  const roster = (last) => [lead, ...names.map((name, i) => (name === 'h' ? last : done)(name, { last_post_seq: 20 - i }))]
  const { pane, env } = await openMembers({ swarm: { members: roster(done) } })
  scrolled = 350 // `c` is cut at the top
  const topOf = (name) => memberRow(pane, name).getBoundingClientRect().top
  assert.equal(topOf('c'), -50)
  await poll(env, roster(mustAct))
  assert.equal(placeOf(pane, 'h'), 'blocked')
  assert.equal(topOf('c'), -50)
})
