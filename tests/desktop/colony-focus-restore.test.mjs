// Keyboard focus stays in the Colony when a poll removes the focused ant or card row.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, act, cleanup, click, member } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const lead = member('coordinator', { role: 'coordinator' })
const done = (name, overrides = {}) => member(name, { status: 'done', run_state: 'stopped', ...overrides })
const thread = (title, owners) => ({ title, tasks: owners.map((owner) => ({ title: `Task ${owner}`, owner })) })

async function focusOn(el) {
  await act(async () => { el.focus() })
}

// What holds focus, described without handing a DOM node to an assertion.
function focusInfo(pane) {
  const active = pane.ownerDocument.activeElement
  return {
    onBody: active === null || active === pane.ownerDocument.body,
    ant: active?.getAttribute?.('data-colony-ant') ?? null,
    antCell: active?.getAttribute?.('data-colony-ant-cell') ?? null,
    cellBtn: active?.getAttribute?.('data-colony-cell-btn') ?? null,
    row: active?.getAttribute?.('data-colony-card-row') ?? null,
  }
}

test('a focused ant that a poll folds into +N hands focus to its cell button', async () => {
  const crowd = ['m-0', 'm-1', 'm-2', 'm-3', 'm-4']
  const enlisted = (name, i) => done(name, { created_at: 1_800_000_001 + i })
  const { env, pane } = await openGraph(
    { members: [lead, ...crowd.map(enlisted)], plan: { goal: 'Fold', threads: [thread('Crowd', crowd)] } },
    cleanups,
    { width: 876 },
  )
  await focusOn(req(pane, '[data-colony-ant="m-0"]'))
  assert.equal(focusInfo(pane).ant, 'm-0', 'the ant holds focus before the poll')

  // A newer Member joins the cell and takes the first slot: the oldest, m-0, folds into `+1`.
  env.backend.setMembers('sw1', [lead, ...crowd.map(enlisted), member('x-new', { status: 'review', waiting_on: ['coordinator'], created_at: 1_800_000_100 })])
  env.backend.setPlan('sw1', { goal: 'Fold', threads: [thread('Crowd', [...crowd, 'x-new'])] })
  await env.tick()

  assert.equal(absent(pane, '[data-colony-ant="m-0"]'), true, 'm-0 is folded into +N')
  const info = focusInfo(pane)
  assert.equal(info.onBody, false, 'focus did not drop to the document')
  assert.equal(info.cellBtn, 'job:Worker', 'focus sits on the cell that holds m-0')
})

const pairPlan = (aOwners, bOwners) => ({ goal: 'Move', threads: [thread('Alpha', aOwners), thread('Beta', bOwners)] })
const pairMembers = [lead, done('a-1', { option_hint: 'code' }), done('a-2', { option_hint: 'code' }), done('b-1', { option_hint: 'review' })]
// a-1's route changes to review, so its job moves from Coder to Reviewer.
const movedMembers = [lead, done('a-1', { option_hint: 'review' }), done('a-2', { option_hint: 'code' }), done('b-1', { option_hint: 'review' })]

test('a focused ant whose Member moves to another cell keeps focus on its new button', async () => {
  const { env, pane } = await openGraph({ members: pairMembers, plan: pairPlan(['a-1', 'a-2'], ['b-1']) }, cleanups, { width: 876 })
  await focusOn(req(pane, '[data-colony-ant="a-1"]'))

  env.backend.setMembers('sw1', movedMembers)
  await env.tick()

  const info = focusInfo(pane)
  assert.equal(info.ant, 'a-1', 'focus stays on the Member')
  assert.equal(info.antCell, 'job:Reviewer', 'the Member now sits in its new cell')
})

test('an unchanged poll leaves focus on the same ant button', async () => {
  const { env, pane } = await openGraph({ members: pairMembers, plan: pairPlan(['a-1', 'a-2'], ['b-1']) }, cleanups, { width: 876 })
  const before = req(pane, '[data-colony-ant="a-2"]')
  await focusOn(before)

  env.backend.addPost('sw1', { author: 'a-1', text: 'progress' })
  await env.tick()

  assert.equal(pane.ownerDocument.activeElement === before, true, 'the same button keeps focus')
})

test('a focused card row whose Member leaves the open cell hands focus to that Member\'s ant', async () => {
  const { env, pane } = await openGraph({ members: pairMembers, plan: pairPlan(['a-1', 'a-2'], ['b-1']) }, cleanups, { width: 876 })
  await click(req(pane, '[data-colony-cell-btn="job:Coder"]'))
  await focusOn(req(req(pane, '[data-colony-card="job:Coder"]'), '[data-colony-card-row="a-1"]'))
  assert.equal(focusInfo(pane).row, 'a-1', 'the row holds focus before the poll')

  env.backend.setMembers('sw1', movedMembers)
  await env.tick()

  assert.equal(absent(pane, '[data-colony-card-row="a-1"]'), true, 'the row left the open card')
  const info = focusInfo(pane)
  assert.equal(info.onBody, false, 'focus did not drop to the document')
  assert.equal(info.ant, 'a-1', 'focus sits on the Member\'s ant')
})
