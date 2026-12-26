// When the pane asks for the work links and GitHub, and that no other read waits for the answer. Never pass a DOM node
// to assert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, fakeGateway, member, memberRow, run, setDocumentHidden, settle, textOf } from './harness.mjs'
import { issue, lineOf, linksOf, openWork, pull, shownOf, workCalls } from './member-work-backend.mjs'

afterEach(cleanup)

const PLAIN = '/swarms/sw1/work'
const GITHUB = '/swarms/sw1/work?github=1'
const MINUTE = 60_000
const swarm = { members: [member('coder-1'), member('coder-2')], posts: [{}] }
const plain = { 'coder-1': [issue(12)] }
const github = { 'coder-1': [issue(12, { state: 'open', title: 'Twelve' }), pull(40, { state: 'merged', title: 'Forty' })] }
const stateOf = (pane, name) => linksOf(pane, name).map((link) => link.getAttribute('data-work-state'))
async function release(backend) {
  await act(async () => backend.release())
  await settle()
}

test('the tab asks once without GitHub and once with it, and an unchanged Swarm asks nothing more', async () => {
  const { env, pane } = await openWork({ swarm, plain, github })
  assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
  assert.deepEqual(shownOf(pane, 'coder-1'), ['40', '12'])
  env.clearCalls()
  for (let i = 0; i < 5; i += 1) await env.tick()
  assert.deepEqual(workCalls(env), [])
})

test('nothing is asked before the tab is opened, nor while another tab is in front', async () => {
  const { env, pane } = await openWork({ swarm, plain, github })
  assert.equal(env.paths().slice(0, env.paths().indexOf(PLAIN)).some((path) => path.includes('/work')), false)
  await click(button(pane, 'Overview'))
  env.clearCalls()
  env.backend.addPost('sw1', { author: 'coder-1' })
  await env.advance(6 * MINUTE)
  await env.tick()
  assert.deepEqual(workCalls(env), [])
  await click(button(pane, 'Members'))
  assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
})

test('nothing is asked while the window is hidden or the pane is behind another', async () => {
  const { env } = await openWork({ swarm, plain, github })
  const isQuiet = async () => {
    env.clearCalls()
    env.backend.addPost('sw1', { author: 'coder-1' })
    await env.advance(6 * MINUTE)
    await env.tick()
    assert.deepEqual(workCalls(env), [])
  }
  await setDocumentHidden(true)
  await isQuiet()
  await setDocumentHidden(false)
  await env.tick()
  assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
  await isQuiet()
})

test('a post asks for the references again, and GitHub only when they changed', async () => {
  const { env, pane, backend } = await openWork({ swarm, plain, github })
  env.clearCalls()
  backend.addPost('sw1', { author: 'coder-1' })
  await env.tick()
  assert.deepEqual(workCalls(env), [PLAIN])
  env.clearCalls()
  backend.work.plain = { ...plain, 'coder-2': [issue(77)] }
  backend.work.github = { ...github, 'coder-2': [issue(77, { state: 'closed' })] }
  backend.addPost('sw1', { author: 'coder-2' })
  await env.tick()
  assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
  assert.deepEqual(stateOf(pane, 'coder-2'), ['closed'])
})

test('GitHub is asked again after five minutes, not before', async () => {
  const { env, pane, backend } = await openWork({ swarm, plain, github })
  env.clearCalls()
  backend.work.github = { 'coder-1': [issue(12, { state: 'closed' })] }
  await env.advance(5 * MINUTE - 1000)
  await env.tick()
  assert.deepEqual(workCalls(env), [])
  await env.advance(1000)
  await env.tick()
  assert.deepEqual(workCalls(env), [GITHUB])
  assert.deepEqual(stateOf(pane, 'coder-1'), ['closed'])
})

test('without any reference GitHub is not asked', async () => {
  const { env } = await openWork({ swarm, plain: {}, github: {} })
  await env.advance(6 * MINUTE)
  await env.tick()
  assert.deepEqual(workCalls(env), [PLAIN])
})

/** The tab with GitHub holding its answer back. */
async function held(options = {}) {
  const opened = await openWork({ swarm, plain, github, isHeld: true, ...options })
  assert.deepEqual(workCalls(opened.env), [PLAIN, GITHUB])
  return opened
}

test('an answer of GitHub that never comes delays no other read, and one request is on its way at a time', async () => {
  const { env, pane, backend } = await held()
  assert.deepEqual(shownOf(pane, 'coder-1'), ['12'])
  env.clearCalls()
  backend.work.plain = { ...plain, 'coder-2': [issue(77)] }
  backend.addPost('sw1', { author: 'coder-2', text: 'The newest post' })
  await env.tick()
  await env.tick()
  assert.deepEqual(workCalls(env), [PLAIN])
  assert.equal(env.paths().filter((path) => path.startsWith('/swarms?')).length, 2)
  assert.deepEqual(shownOf(pane, 'coder-2'), ['77'])
  await click(button(pane, 'Board'))
  assert.match(textOf(pane), /The newest post/)
  await click(button(pane, 'Members'))
  await release(backend)
  assert.equal(workCalls(env).filter((path) => path === GITHUB).length, 1, 'the change is asked for once the first answer came')
})

test('a request without an answer holds the next one back for thirty seconds, not for ever', async () => {
  const { env, backend } = await held()
  env.clearCalls()
  backend.work.plain = { ...plain, 'coder-2': [issue(77)] }
  backend.addPost('sw1', { author: 'coder-2' })
  await env.advance(29_000)
  await env.tick()
  assert.equal(workCalls(env).includes(GITHUB), false)
  await env.advance(1000)
  await env.tick()
  assert.equal(workCalls(env).filter((path) => path === GITHUB).length, 1)
})

/** GitHub is asked again after thirty seconds without an answer, and that newer answer is on screen. `old` is the
 *  first request, still without an answer. */
async function givenUp(fails = null) {
  const opened = await openWork({ swarm, plain, github })
  const { env, pane, backend } = opened
  backend.hold()
  backend.work.fails = fails
  await env.advance(5 * MINUTE)
  await env.tick()
  const old = backend.work.held
  assert.equal(old.length, 1)
  backend.work.held = null
  backend.work.fails = null
  backend.work.plain = { 'coder-1': [issue(12), issue(13)] }
  backend.work.github = { 'coder-1': [issue(12, { state: 'closed' }), issue(13, { state: 'closed' })] }
  backend.addPost('sw1', { author: 'coder-1' })
  await env.advance(30_000)
  await env.tick()
  assert.deepEqual([shownOf(pane, 'coder-1'), stateOf(pane, 'coder-1')], [['13', '12'], ['closed', 'closed']])
  return { ...opened, old }
}

const httpError = (status) => Object.assign(new Error(String(status)), { status })
for (const [what, fails] of [['answer', null], ['failure', httpError(500)], ['"not found"', httpError(404)]]) {
  test(`a late ${what} of a request that was given up changes nothing after a newer answer`, async () => {
    const { env, pane, backend, old } = await givenUp(fails)
    env.clearCalls()
    await act(async () => old[0]())
    await settle()
    assert.deepEqual([shownOf(pane, 'coder-1'), stateOf(pane, 'coder-1')], [['13', '12'], ['closed', 'closed']])
    await env.tick()
    assert.deepEqual(workCalls(env), [])
    backend.addPost('sw1', { author: 'coder-1' })
    await env.tick()
    assert.deepEqual(workCalls(env), [PLAIN], 'the tab still asks')
  })
}

test('a late answer changes nothing while the newer request is on its way, nor when there is none', async () => {
  const { env, pane, backend } = await held()
  const old = backend.work.held
  backend.hold()
  await env.advance(30_000)
  await act(async () => old[0]())
  await settle()
  assert.deepEqual([shownOf(pane, 'coder-1'), stateOf(pane, 'coder-1')], [['12'], ['']])
  backend.work.plain = { 'coder-1': [issue(12), issue(13)] }
  backend.addPost('sw1', { author: 'coder-1' })
  await env.tick()
  const second = backend.work.held
  assert.equal(second.length, 1)
  backend.hold()
  await env.advance(30_000)
  backend.work.plain = { 'coder-1': [issue(12), issue(13), issue(14)] }
  backend.addPost('sw1', { author: 'coder-1' })
  await env.tick()
  assert.equal(backend.work.held.length, 1)
  env.clearCalls()
  await act(async () => second[0]())
  await settle()
  await env.tick()
  assert.deepEqual([shownOf(pane, 'coder-1'), stateOf(pane, 'coder-1')], [['14', '13', '12'], ['', '', '']])
  assert.deepEqual(workCalls(env), [], 'one request at a time: the late answer frees no place')
})

test('a late answer without GitHub changes nothing after a newer one', async () => {
  const { env, pane, backend } = await openWork({ swarm, plain, github: null })
  const old = (backend.work.heldPlain = [])
  backend.work.plain = { 'coder-1': [issue(5)] }
  backend.addPost('sw1', { author: 'coder-1' })
  await env.tick()
  assert.equal(old.length, 1)
  backend.work.heldPlain = null
  backend.work.plain = { 'coder-1': [issue(6)] }
  await env.advance(30_000)
  await env.tick()
  assert.deepEqual(shownOf(pane, 'coder-1'), ['6'])
  env.clearCalls()
  await act(async () => old[0]())
  await settle()
  await env.tick()
  assert.deepEqual(shownOf(pane, 'coder-1'), ['6'])
  assert.deepEqual(workCalls(env), [])
})

test('a reference that came up since GitHub was asked shows at once, and one that GitHub left out stays out', async () => {
  const two = { 'coder-1': [issue(12), issue(13)] }
  const { env, pane, backend } = await openWork({ swarm, plain: two, github })
  assert.deepEqual(shownOf(pane, 'coder-1'), ['40', '12'], '13 is not the work of this Member')
  backend.hold()
  backend.work.plain = { 'coder-1': [...two['coder-1'], issue(14)] }
  backend.addPost('sw1', { author: 'coder-1' })
  await env.tick()
  assert.deepEqual(shownOf(pane, 'coder-1'), ['40', '14', '12'])
  assert.deepEqual(stateOf(pane, 'coder-1'), ['merged', '', 'open'])
})

for (const why of ['no_gh', 'signed_out', 'unreachable', 'timeout', 'rate_limited', 'no_access', 'failed', 'a_later_word']) {
  test(`"${why}" keeps the last good answer, and without one the plain links stay`, async () => {
    const { env, pane, backend } = await openWork({ swarm, plain, github: null, why })
    assert.deepEqual([shownOf(pane, 'coder-1'), stateOf(pane, 'coder-1')], [['12'], ['']])
    backend.work.github = github
    await env.advance(5 * MINUTE)
    await env.tick()
    assert.deepEqual(stateOf(pane, 'coder-1'), ['merged', 'open'])
    backend.work.github = null
    await env.advance(5 * MINUTE)
    await env.tick()
    assert.deepEqual(stateOf(pane, 'coder-1'), ['merged', 'open'])
  })
}

test('a failed request is not told, leaves the rest of the tab, and is tried again', async () => {
  const { env, pane, backend } = await openWork({ swarm, plain, github, fails: Object.assign(new Error('500'), { status: 500 }) })
  assert.deepEqual(workCalls(env), [PLAIN])
  assert.equal(memberRow(pane, 'coder-1') !== null, true)
  assert.equal(absent(pane, '[data-stale-notice]'), true)
  await env.tick()
  assert.deepEqual(workCalls(env), [PLAIN], 'not with each poll')
  backend.work.fails = null
  await env.advance(30_000)
  await env.tick()
  assert.deepEqual(shownOf(pane, 'coder-1'), ['40', '12'])
})

for (const [what, options] of [['with the setting off', { enabled: false }], ['with an older backend', { isKnown: false }]]) {
  test(`${what} the tab looks as before, and asks once for each time it is opened`, async () => {
    const { env, pane, backend } = await openWork({ swarm, plain, github, ...options })
    const body = () => memberRow(pane, 'coder-1').lastElementChild.innerHTML
    const before = body()
    assert.equal(absent(pane, '[data-member-work]'), true)
    backend.addPost('sw1', {})
    await env.advance(6 * MINUTE)
    await env.tick()
    assert.deepEqual(workCalls(env), [PLAIN])
    assert.equal(body(), before)
    Object.assign(backend.work, { enabled: true, isKnown: true })
    await click(button(pane, 'Overview'))
    await click(button(pane, 'Members'))
    assert.deepEqual(shownOf(pane, 'coder-1'), ['40', '12'], 'the setting counts the next time the tab is opened')
  })
}

test('the setting turned off takes the line away the next time the tab is opened', async () => {
  const { pane, backend } = await openWork({ swarm, plain, github })
  backend.work.enabled = false
  await click(button(pane, 'Overview'))
  await click(button(pane, 'Members'))
  assert.equal(absent(pane, '[data-member-work]'), true)
})

test('the setting turned off is read once when the tab is opened again, also after five minutes', async () => {
  const { env, pane, backend } = await openWork({ swarm, plain, github })
  await click(button(pane, 'Overview'))
  backend.work.enabled = false
  await env.advance(5 * MINUTE)
  env.clearCalls()
  await click(button(pane, 'Members'))
  assert.deepEqual(workCalls(env), [PLAIN])
  assert.equal(absent(pane, '[data-member-work]'), true)
})

test('nothing is asked while a transcript covers the tab, and it goes on once that is closed', async () => {
  const seated = { ...swarm, members: [member('coder-1', { subagent_id: 'sa-1' })], runs: [run('coder-1', { subagent_id: 'sa-1' })] }
  const gateway = fakeGateway().child('sa-1', { rows: [], running: true })
  const { env, pane, backend } = await openWork({ swarm: seated, plain, github, gateway })
  await click(pane.querySelector('[data-member-control="transcript"]'))
  assert.equal(memberRow(pane, 'coder-1') === null, true)
  env.clearCalls()
  backend.addPost('sw1', { author: 'coder-1' })
  await env.advance(5 * MINUTE)
  await env.tick()
  assert.deepEqual(workCalls(env), [])
  await click(pane.querySelector('[data-transcript] button'))
  await env.tick()
  assert.deepEqual(workCalls(env), [PLAIN, GITHUB])
})

const OTHER = { id: 'sw2', title: 'Other', members: [member('coder-1')] }

test('another Swarm shows its own links and nothing of the one before, and a late answer of that one is dropped', async () => {
  const { env, pane, backend } = await held({ more: [OTHER] })
  const old = backend.work.held
  backend.work.held = null
  await click(pane.querySelector('[data-crumbs] button'))
  await click(button(pane, /Other/))
  await env.tick()
  backend.work.plain = { 'coder-1': [issue(55)] }
  backend.work.github = null
  await click(button(pane, 'Members'))
  assert.deepEqual(shownOf(pane, 'coder-1'), ['55'])
  backend.hold() // or the next answer would hide what the late one did
  await act(async () => old.forEach((go) => go()))
  await settle()
  assert.deepEqual(shownOf(pane, 'coder-1'), ['55'])
})

for (const [what, move] of [['profile', (fake) => fake.profile.set('work')], ['connection', (fake) => fake.connectionId.set('remote')]]) {
  test(`another ${what} drops the answer, also one that is on its way`, async () => {
    const { env, pane, backend } = await held()
    await act(async () => move(env.fake))
    await settle()
    await env.tick()
    backend.work.plain = {}
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, 'Members'))
    assert.equal(lineOf(pane, 'coder-1') === null, true)
    await release(backend)
    assert.equal(lineOf(pane, 'coder-1') === null, true)
  })
}

test('an answer that says the same renders nothing', async () => {
  const { env, pane } = await openWork({ swarm, plain, github })
  await env.tick()
  env.clearCalls()
  env.fake.tipLabels = []
  await env.advance(5 * MINUTE)
  await env.tick()
  assert.deepEqual(workCalls(env), [GITHUB])
  assert.equal(env.fake.tipLabels.length, 0, 'every row has a Tip, so a row that renders leaves a label')
  assert.deepEqual(shownOf(pane, 'coder-1'), ['40', '12'])
})
