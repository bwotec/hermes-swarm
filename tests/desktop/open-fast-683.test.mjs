// How a Swarm opens: its read leaves with the click and waits for nothing, what the list knows is on screen at once,
// and a Swarm of an earlier visit shows its last content in the first frame, then the fresh read.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, WALL_START_SECONDS, absent, act, button, click, fakeFeedLayout as layOutFeed, member, memberRow, mount, openPane, readMarkKey, run, scrollFeed as scrollFeedTo, settle, setup, textOf } from './harness.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'
import { READ_MARK_DELAY_MS, httpErr, makePosts, openSwarm, req, shownSeqs, teardown } from './seq-jump.mjs'

const { formatClock } = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(teardown)

const BUSY = () => httpErr(503, 'db_unavailable', 'locked')
const panel = (pane) => textOf(pane.querySelector('[role="tabpanel"]'))
const notice = (pane) => textOf(pane.querySelector('[data-stale-notice]'))
const title = (pane) => textOf(pane.querySelector('[data-swarm-title]'))
const live = (pane) => pane.querySelector('[data-live-state]')?.getAttribute('data-live-state') ?? null
const isLoading = (pane) => !absent(pane, '[data-loading-placeholder]')
const tabCount = (pane, id) => textOf(req(pane, `[data-tab="${id}"]`).querySelector('[data-tab-count]'))
const toList = (pane) => click(button(pane, 'Swarms'))
const row = (pane, id) => req(pane, `[data-swarm-row="${id}"]`)
const openTab = (pane, id) => click(req(pane, `[data-tab="${id}"]`))
/** The operator goes to the chat of session `id`, and the turn ends. */
const focus = async (env, id) => {
  await act(async () => env.fake.focusChat(id))
  await env.advance(0)
}
const goalOf = (id) => `The goal of ${id}`

/** A click and only the turn it runs in: no timer, no answer. */
const press = (el) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })

// A worker that posted, or the Overview shows only that the Swarm is starting.
const ROSTER = [member('coordinator', { role: 'coordinator' }), member('impl-1', { last_post_seq: 2 }), member('verifier', { role: 'verifier' })]
const swarm = (id, overrides = {}) => ({
  id,
  title: `Title ${id}`,
  goal: goalOf(id),
  lead_session_id: `lead-${id}`,
  members: ROSTER,
  posts: makePosts(3),
  ...overrides,
})
const isDetail = (id) => (path) => path.split('?')[0] === `/swarms/${id}`
const isList = (path) => path.split('?')[0] === '/swarms'
const detailReads = (env, id) => env.paths().filter(isDetail(id))

/** Hold every answer that `match` accepts, as the backend gives it now, until `release` (of the oldest one first). */
function hold(env, match) {
  const { handle } = env.backend
  const held = []
  env.backend.handle = (path, opts) => {
    if (!match(path, opts)) return handle(path, opts)
    let answer
    try {
      answer = handle(path, opts)
    } catch (error) {
      answer = Promise.reject(error)
      answer.catch(() => {})
    }
    return new Promise((resolve, reject) => held.push({ path, go: (error) => (error ? reject(error) : resolve(answer)) }))
  }
  return {
    paths: () => held.map(({ path }) => path),
    stop: () => { env.backend.handle = handle },
    async release(error, at = 0) {
      const [one] = held.splice(at, 1)
      assert.ok(one !== undefined, 'an answer was held')
      await act(async () => one.go(error))
      await settle()
    },
  }
}

/** Fail every read that `match` accepts until the returned function runs. */
function breakReads(env, failure, match) {
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    if (match(path)) throw failure()
    return handle(path, opts)
  }
  return () => { env.backend.handle = handle }
}

/** The pane on its list, with the Swarms `ids`. */
async function openList(ids = ['sw1', 'sw2'], specs = {}, options = {}) {
  const env = await setup({ ...options, swarms: ids.map((id) => swarm(id, specs[id])) })
  const pane = await openPane(env)
  env.clearCalls()
  return { env, pane }
}
/** The same after a visit to `sw1` that ended on the list. */
async function visited(ids, specs, options) {
  const { env, pane } = await openList(ids, specs, options)
  await click(row(pane, 'sw1'))
  await env.tick()
  assert.match(panel(pane), /The goal of sw1/)
  await click(req(pane, '[data-crumbs] button'))
  env.clearCalls()
  return { env, pane }
}

// == The click ====================================================================================

test('the read of a clicked Swarm leaves in the turn of the click', async () => {
  const { env, pane } = await openList()
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  assert.deepEqual(env.paths(), ['/swarms/sw1'])
  await held.release()
  assert.match(panel(pane), /The goal of sw1/, 'and its answer is shown with no poll in between')
})

test('a click during a poll waits for neither the list nor the read of the Swarm before', async () => {
  const { env, pane } = await openSwarm({}, { swarms: [swarm('sw1'), swarm('sw2')], title: /Title sw1/ })
  for (const [label, match] of [['the list', isList], ['the Swarm before', isDetail('sw1')]]) {
    const held = hold(env, match)
    await env.fireIntervals(1500)
    assert.equal(held.paths().length, 1, `${label} is being read`)
    await toList(pane)
    env.clearCalls()
    await click(row(pane, 'sw2'))
    assert.deepEqual(env.paths().map((path) => path.split('?')[0]), ['/swarms/sw2'], `${label} is still on its way`)
    assert.match(panel(pane), /The goal of sw2/, label)
    held.stop()
    await held.release()
    assert.match(panel(pane), /The goal of sw2/, `${label} answered later`)
    await toList(pane)
    await click(row(pane, 'sw1'))
    await env.tick()
  }
})

test('a click waits for no read of the Decisions', async () => {
  const { env, pane } = await openList()
  serveDecisions(env.backend, 'sw1', [decision(1)])
  await click(row(pane, 'sw1'))
  await openTab(pane, 'decisions')
  env.backend.addPost('sw1', { text: 'moves the revision' })
  const held = hold(env, (path) => path.includes('/decisions'))
  await env.fireIntervals(1500)
  assert.equal(held.paths().length, 1, 'the Decisions are being read')
  await toList(pane)
  await click(row(pane, 'sw2'))
  assert.match(panel(pane), /The goal of sw2/)
  held.stop()
  await held.release()
})

test('a poll that meets the read of the click joins it, and one that comes after it reads as always', async () => {
  const { env, pane } = await openList()
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  await env.fireIntervals(1500)
  await env.fireIntervals(10_000)
  assert.deepEqual(detailReads(env, 'sw1'), ['/swarms/sw1'], 'one read while the first is on its way')
  held.stop()
  await held.release()
  env.clearCalls()
  await env.fireIntervals(1500)
  assert.equal(env.paths().length, 2)
  assert.equal(detailReads(env, 'sw1').length, 1)
})

test('a poll that was reading the list when the click came does not read the clicked Swarm again', async () => {
  const { env, pane } = await openList()
  const held = hold(env, isList)
  await env.fireIntervals(1500)
  await click(row(pane, 'sw1'))
  held.stop()
  await held.release()
  assert.deepEqual(detailReads(env, 'sw1'), ['/swarms/sw1'])
})

test('one quiet poll asks for the list and the open Swarm, once each', async () => {
  const { env, pane } = await visited()
  await click(row(pane, 'sw1'))
  await env.tick()
  env.clearCalls()
  await env.fireIntervals(1500)
  assert.deepEqual(env.paths().map((path) => path.split('?')[0]), ['/swarms/sw1', '/swarms'])
})

test('a closed pane reads no Swarm, and one opened on a Swarm reads it before the list answers', async () => {
  const env = await setup({ swarms: [swarm('sw1'), swarm('sw2')] })
  await env.tick()
  const app = env.contribution('statusBar.right').render().props.value
  await act(async () => app.openPane('sw1'))
  await settle()
  assert.deepEqual([app.store.get().selectedId, app.store.get().swarms.length, detailReads(env, 'sw1')], ['sw1', 2, []])
  const held = hold(env, isList)
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await settle()
  assert.match(panel(pane), /The goal of sw1/)
  held.stop()
  while (held.paths().length) await held.release()
})

test('an opening and the poll that joins it read the Decisions once', async () => {
  const { env, pane } = await openList()
  serveDecisions(env.backend, 'sw1', [decision(1)])
  await focus(env, 'lead-sw1')
  await openTab(pane, 'decisions')
  await focus(env, 'lead-sw2')
  env.backend.addPost('sw1', { text: 'moves the revision' })
  const held = hold(env, (path) => path.startsWith('/swarms/sw1'))
  await focus(env, 'lead-sw1')
  env.clearCalls()
  await env.fireIntervals(1500)
  await held.release()
  assert.deepEqual(held.paths().map((path) => path.split('?')[0]), ['/swarms/sw1/decisions'])
  held.stop()
  await held.release()
  assert.equal(env.paths().filter((path) => path.includes('/decisions')).length, 1)
})

// == Two clicks ===================================================================================

test('two quick clicks end on the last one, whatever answers first', async () => {
  for (const order of [[0, 0], [1, 0]]) {
    const { env, pane } = await openList()
    const held = hold(env, (path) => path.startsWith('/swarms/'))
    await press(row(pane, 'sw1'))
    await press(req(pane, '[data-crumbs] button'))
    await press(row(pane, 'sw2'))
    assert.deepEqual(held.paths(), ['/swarms/sw1', '/swarms/sw2'])
    const [first, second] = order
    await held.release(null, first)
    const isNewerIn = first === 1
    assert.equal(title(pane), 'Title sw2')
    assert.equal(isLoading(pane), !isNewerIn, 'the answer of the Swarm left behind draws nothing')
    await held.release(null, second)
    assert.match(panel(pane), /The goal of sw2/)
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    held.stop()
    await teardown()
    env.unload()
  }
})

test('back on the first of two Swarms, the late answer of its first read cannot replace the newer one', async () => {
  const { env, pane } = await openList()
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  await toList(pane)
  await click(row(pane, 'sw2'))
  await toList(pane)
  env.backend.addPost('sw1', { text: 'written between the two reads' })
  await press(row(pane, 'sw1'))
  assert.equal(held.paths().length, 2)
  await held.release(null, 1)
  await openTab(pane, 'board')
  assert.match(panel(pane), /written between the two reads/)
  await held.release()
  assert.match(panel(pane), /written between the two reads/)
  assert.equal(tabCount(pane, 'board'), '4')
})

test('a late failure of the first read does not touch the second visit to the same Swarm', async () => {
  const { env, pane } = await openList()
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  await toList(pane)
  await press(row(pane, 'sw1'))
  await held.release(null, 1)
  await held.release(BUSY())
  assert.match(panel(pane), /The goal of sw1/)
  assert.deepEqual([notice(pane), live(pane)], ['', 'live'])
})

test('the long lists of the Overview cost nothing while they are out of view', async () => {
  const member1 = member('impl-1', { last_post_seq: 2, task: 'Build it' })
  const plan = { threads: [{ id: 't1', title: 'One thread', tasks: [{ id: 'a', title: 'Build it', owner: 'impl-1', status: 'running' }] }] }
  const { pane } = await openSwarm({}, { swarms: [swarm('sw1', { members: [ROSTER[0], member1], plan, runs: [run('impl-1')] })], title: /Title sw1/ })
  const skips = (id) => {
    const { contentVisibility, containIntrinsicHeight } = req(pane, `[data-overview-section="${id}"]`).style
    return [contentVisibility, containIntrinsicHeight]
  }
  assert.deepEqual([skips('running'), skips('threads')], Array(2).fill(['auto', 'auto 40rem']))
})

// == The first opening ============================================================================

test('on a first opening the title, the state and the numbers of the list are on screen at once', async () => {
  for (const [language, facts] of [
    ['en', ['2 members', '3 posts', '1 running', '2 decisions']],
    ['pt-BR', ['2 membros', '3 posts', '1 em execução', '2 decisões']],
  ]) {
    const members = [ROSTER[0], ROSTER[1], member('impl-2', { run_state: 'stopped', status: 'idle' })]
    const env = await setup({ language, swarms: [swarm('sw1', { members })] })
    serveDecisions(env.backend, 'sw1', [decision(1), decision(2)])
    const pane = await openPane(env)
    const held = hold(env, isDetail('sw1'))
    await press(row(pane, 'sw1'))
    assert.equal(title(pane), 'Title sw1')
    assert.equal(live(pane), 'live')
    assert.deepEqual(['board', 'decisions', 'members'].map((id) => tabCount(pane, id)), ['3', '2', '2'])
    const line = req(pane, '[data-opening-facts]')
    for (const fact of facts) assert.ok(textOf(line).includes(fact), `${language}: ${fact} in ${textOf(line)}`)
    assert.equal(line.closest('[aria-busy="true"]') === null, true, 'a reader may read it while the rest loads')
    assert.equal(line.closest('[role="status"]') === null, true, 'and it is not announced with the loading line')
    await held.release()
    assert.equal(absent(pane, '[data-opening-facts]'), true)
    await teardown()
    env.unload()
  }
})

test('a Swarm that no list has named yet opens with its loading line alone', async () => {
  const { env, pane } = await openList(['sw1'])
  const { store, choose } = env.contribution('statusBar.right').render().props.value
  const held = hold(env, isDetail('sw9'))
  env.backend.addSwarm(swarm('sw9'))
  await act(async () => choose('sw9'))
  assert.equal(store.get().selectedId, 'sw9')
  assert.equal(absent(pane, '[data-opening-facts]'), true)
  assert.equal(pane.querySelectorAll('[data-tab-count]').length, 0)
  await held.release()
  assert.match(panel(pane), /The goal of sw9/)
})

// == A Swarm of an earlier visit ==================================================================

test('a Swarm that was open before shows its last content in the first frame, then the fresh one', async () => {
  const { env, pane } = await visited()
  env.backend.addPost('sw1', { author: 'impl-1', text: 'written while away' })
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  assert.match(panel(pane), /The goal of sw1/)
  assert.equal(isLoading(pane), false)
  assert.deepEqual(env.paths(), ['/swarms/sw1?rev=1&since=3'], 'only what changed is asked for')
  await held.release()
  assert.deepEqual(env.liveTimeouts().filter((timer) => timer.ms === 2000).length, 0, 'the fresh read ends the wait for it')
  await openTab(pane, 'board')
  assert.match(panel(pane), /written while away/)
  assert.match(panel(pane), /post 1/)
  assert.equal(notice(pane), '')
})

test('a kept Swarm that fell more than a window behind is read in full, not page by page', async () => {
  const { env, pane } = await visited()
  env.backend.addPosts('sw1', 450)
  await env.fireIntervals(1500)
  env.clearCalls()
  await click(row(pane, 'sw1'))
  assert.deepEqual(env.paths(), ['/swarms/sw1'])
  await openTab(pane, 'board')
  assert.equal(shownSeqs(pane).includes(453), true)
})

test('kept content is marked with the time of its last read while the read fails, until one succeeds', async () => {
  const { env, pane } = await visited()
  await env.advance(3_600_000)
  const restore = breakReads(env, BUSY, isDetail('sw1'))
  await click(row(pane, 'sw1'))
  const since = `Not updating since ${formatClock(WALL_START_SECONDS, 'en')}. The Swarm database is busy or unavailable. Retrying.`
  assert.match(panel(pane), /The goal of sw1/)
  assert.equal(notice(pane), since)
  await env.fireIntervals(1500)
  assert.equal(notice(pane), since, 'a good list does not confirm the Swarm')
  await toList(pane)
  await press(row(pane, 'sw1'))
  assert.equal(notice(pane), since, 'and neither does another visit')
  restore()
  await env.fireIntervals(1500)
  assert.equal(notice(pane), '')
})

test('kept content whose read does not answer says since when it is not updated', async () => {
  const { env, pane } = await visited()
  await env.advance(3_600_000)
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  await env.advance(1000)
  assert.equal(notice(pane), '', 'a read of a normal length is not worth a word')
  await env.advance(1000)
  assert.equal(notice(pane), `Not updating since ${formatClock(WALL_START_SECONDS, 'en')}.`)
  held.stop()
  await held.release()
  assert.equal(notice(pane), '')
  await env.advance(5000)
  assert.equal(notice(pane), '')
})

test('a poll of the Swarm before does not confirm the kept content of the next one', async () => {
  const { env, pane } = await visited()
  await click(row(pane, 'sw2'))
  await env.tick()
  const first = hold(env, isDetail('sw2'))
  await env.fireIntervals(1500)
  await toList(pane)
  const second = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  await first.release()
  await env.advance(2000)
  assert.notEqual(notice(pane), '')
  second.stop()
  await second.release()
  assert.equal(notice(pane), '')
})

// == What is never shown from an earlier visit ====================================================

for (const [label, change] of [
  ['profile', (env) => env.fake.profile.set('work')],
  ['connection', (env) => env.fake.connectionId.set('remote')],
  ['owner of the chat', (env) => env.fake.focusedSessionOwner.set({ connectionId: 'remote', profile: 'default' })],
]) {
  test(`another ${label}, and back: nothing of the earlier visit is shown`, async () => {
    const { env, pane } = await visited()
    const before = [env.fake.profile.get(), env.fake.connectionId.get(), env.fake.focusedSessionOwner.get()]
    await act(async () => change(env))
    await env.tick()
    const held = hold(env, isDetail('sw1'))
    await press(row(pane, 'sw1'))
    assert.deepEqual([isLoading(pane), held.paths()], [true, ['/swarms/sw1']])
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    await act(async () => {
      env.fake.profile.set(before[0])
      env.fake.connectionId.set(before[1])
      env.fake.focusedSessionOwner.set(before[2])
    })
    await env.tick()
    await press(row(pane, 'sw1'))
    assert.equal(isLoading(pane), true, 'back again')
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
  })
}

test('the host moved without a word: a click on the old list shows nothing of the owner before', async () => {
  const { env, pane } = await visited()
  const { gatewayProfile } = env.fake
  const { get } = gatewayProfile
  try {
    gatewayProfile.get = () => 'work'
    await press(row(pane, 'sw1'))
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    assert.deepEqual(detailReads(env, 'sw1'), [])
  } finally {
    gatewayProfile.get = get
  }
})

test('a Swarm that the list says is closed or no longer has is not shown from the earlier visit', async () => {
  for (const [label, change] of [
    ['closed', (env) => env.backend.setState('sw1', 'closed')],
    ['abandoned', (env) => env.backend.setState('sw1', 'abandoned')],
    ['pruned', (env) => env.backend.removeSwarm('sw1')],
  ]) {
    const { env, pane } = await visited()
    change(env)
    await env.fireIntervals(1500)
    const held = hold(env, isDetail('sw1'))
    const app = env.contribution('statusBar.right').render().props.value
    if (label === 'pruned') env.backend.handle = () => new Promise(() => {})
    await act(async () => app.choose('sw1'))
    assert.equal(isLoading(pane), true, label)
    assert.doesNotMatch(textOf(pane), /The goal of sw1/, label)
    held.stop()
    await teardown()
    env.unload()
  }
})

test('a Swarm pruned and then listed again starts from nothing', async () => {
  const { env, pane } = await visited()
  env.backend.removeSwarm('sw1')
  await env.fireIntervals(1500)
  env.backend.addSwarm(swarm('sw1', { goal: 'Another goal' }))
  await env.fireIntervals(1500)
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  assert.equal(isLoading(pane), true)
  await held.release()
  assert.match(panel(pane), /Another goal/)
})

for (const status of [401, 403, 404]) {
  test(`after a ${status} the Swarm is not shown from the visit before it`, async () => {
    const { env, pane } = await visited()
    const restore = breakReads(env, () => httpErr(status), isDetail('sw1'))
    await click(row(pane, 'sw1'))
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    await toList(pane)
    restore()
    const held = hold(env, isDetail('sw1'))
    await press(row(pane, 'sw1'))
    assert.equal(isLoading(pane), true)
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    await held.release()
  })
}

test('a refusal that arrives after the Swarm was left counts too', async () => {
  const { env, pane } = await visited()
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  await toList(pane)
  await held.release(httpErr(403))
  await press(row(pane, 'sw1'))
  assert.equal(isLoading(pane), true)
})

test('after a refused list no Swarm is shown from an earlier visit', async () => {
  const { env, pane } = await visited()
  const restore = breakReads(env, () => httpErr(403), isList)
  await env.fireIntervals(1500)
  restore()
  await env.fireIntervals(1500)
  await env.fireIntervals(10_000)
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  assert.equal(isLoading(pane), true)
  await held.release()
})

// == Kept content that is on screen when it stops being true ========================================

const storeOf = (env) => env.contribution('statusBar.right').render().props.value.store
for (const [label, change, isListed] of [
  ['closed', (env) => env.backend.setState('sw1', 'closed'), true],
  ['abandoned', (env) => env.backend.setState('sw1', 'abandoned'), true],
  ['pruned', (env) => env.backend.removeSwarm('sw1'), false],
]) {
  test(`a list that says ${label} while the earlier visit is on screen takes it away, and a full read follows`, async () => {
    const { env, pane } = await visited()
    const held = hold(env, isDetail('sw1'))
    await press(row(pane, 'sw1'))
    assert.match(panel(pane), /The goal of sw1/)
    env.clearCalls()
    change(env)
    await env.fireIntervals(1500)
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    assert.deepEqual(detailReads(env, 'sw1'), ['/swarms/sw1'], 'one read, a full one')
    await held.release()
    assert.doesNotMatch(textOf(pane), /The goal of sw1/, 'the delta that was on its way brings nothing back')
    assert.equal(isLoading(pane), true)
    await held.release(isListed ? BUSY() : null)
    assert.equal(absent(pane, '[role="tabpanel"] [role="alert"]'), false, 'the failure of the full read is all there is to show')
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    await toList(pane)
    if (!isListed) return
    await press(row(pane, 'sw1'))
    assert.equal(isLoading(pane), true, 'it is not kept again')
    held.stop()
    while (held.paths().length) await held.release()
    assert.match(panel(pane), /The goal of sw1/, 'the fresh read shows the closed Swarm')
    assert.equal(notice(pane), '')
  })
}

test('a Swarm that this visit read stays on screen when the list says closed or no longer has it, until its own read', async () => {
  for (const change of [(env) => env.backend.setState('sw1', 'closed'), (env) => env.backend.removeSwarm('sw1')]) {
    const { env, pane } = await visited()
    await click(row(pane, 'sw1'))
    const held = hold(env, isDetail('sw1'))
    change(env)
    await env.fireIntervals(1500)
    assert.match(panel(pane), /The goal of sw1/)
    held.stop()
    await teardown()
    env.unload()
  }
})

test('a Swarm left after the list said that it is closed is not kept', async () => {
  const { env, pane } = await visited()
  await click(row(pane, 'sw1'))
  const held = hold(env, isDetail('sw1'))
  env.backend.setState('sw1', 'closed')
  await env.fireIntervals(1500)
  await toList(pane)
  await held.release()
  env.backend.setState('sw1', 'active')
  await env.fireIntervals(1500)
  await env.fireIntervals(10_000)
  assert.equal(storeOf(env).get().swarms.find(({ id }) => id === 'sw1').state, 'active')
  await press(row(pane, 'sw1'))
  assert.equal(isLoading(pane), true)
})

/** The reads of a Swarm besides its own, each started from the open pane. */
const READS = [
  ['the Swarm', isDetail('sw1'), async () => {}],
  ['the Raw tab', (path) => path.endsWith('/raw'), (env, pane) => openTab(pane, 'history')],
  ['earlier posts', (path) => path.includes('/messages'), (env) => act(async () => void env.contribution('statusBar.right').render().props.value.loadFullHistory('sw1'))],
  ['the Decisions', (path) => path.includes('/decisions'), (env, pane) => openTab(pane, 'decisions')],
]
for (const [label, match, start] of READS) {
  test(`a refusal of ${label} that an earlier visit asked for takes the kept content away`, async () => {
    for (const status of [401, 403, 404]) {
      const { env, pane } = await visited(['sw1', 'sw2'], { sw1: { posts: makePosts(450) } })
      const detail = hold(env, isDetail('sw1'))
      const late = label === 'the Swarm' ? detail : hold(env, match)
      await press(row(pane, 'sw1'))
      await start(env, pane)
      assert.equal(late.paths().length, 1, `${label} is being read`)
      await toList(pane)
      await press(row(pane, 'sw1'))
      assert.match(panel(pane), /The goal of sw1/)
      env.clearCalls()
      await late.release(httpErr(status))
      assert.equal(isLoading(pane), true, `${status}`)
      assert.doesNotMatch(textOf(pane), /The goal of sw1/)
      assert.deepEqual(detailReads(env, 'sw1'), ['/swarms/sw1'], 'and the next read is a full one')
      await toList(pane)
      await press(row(pane, 'sw1'))
      assert.equal(isLoading(pane), true, 'it is not kept again')
      await teardown()
      env.unload()
    }
  })
}

test('a late refusal leaves what this visit read on screen', async () => {
  const { env, pane } = await visited()
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  await toList(pane)
  await press(row(pane, 'sw1'))
  await held.release(null, 1)
  await held.release(httpErr(403))
  assert.match(panel(pane), /The goal of sw1/)
  assert.deepEqual([notice(pane), live(pane)], ['', 'live'])
  held.stop()
})

test('an answer that was asked for before the list was refused restores nothing', async () => {
  for (const isKept of [false, true]) {
    const { env, pane } = await (isKept ? visited() : openList())
    if (isKept) {
      env.backend.addPosts('sw1', 450)
      await env.fireIntervals(1500)
    }
    const held = hold(env, isDetail('sw1'))
    await press(row(pane, 'sw1'))
    assert.deepEqual(held.paths(), ['/swarms/sw1'])
    const restore = breakReads(env, () => httpErr(403), isList)
    await env.fireIntervals(1500)
    assert.equal(storeOf(env).get().listError, 'error.refused')
    await held.release()
    assert.doesNotMatch(textOf(pane), /The goal of sw1/)
    assert.equal(storeOf(env).get().detail.error, 'error.refused')
    restore()
    held.stop()
    await env.fireIntervals(10_000)
    assert.match(panel(pane), /The goal of sw1/, 'the next good list reads it again')
    await teardown()
    env.unload()
  }
})

test('the pane keeps the eight Swarms left last, each with its newest 200 posts', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `sw${i + 1}`)
  const { env, pane } = await openList(ids, { sw10: { posts: makePosts(200) } })
  for (const id of ids) {
    await click(row(pane, id))
    if (id === 'sw10') {
      env.backend.addPosts('sw10', 60)
      await env.fireIntervals(1500)
    }
    await toList(pane)
  }
  const { store } = env.contribution('statusBar.right').render().props.value
  hold(env, (path) => path.startsWith('/swarms/'))
  const isKept = []
  for (const id of ids) {
    await press(row(pane, id))
    isKept.push(!isLoading(pane))
    if (id === 'sw10') {
      const { messages, olderAvailable } = store.get().detail
      assert.deepEqual([messages.length, messages[0].seq, messages.at(-1).seq, olderAvailable], [200, 61, 260, true])
    }
    await toList(pane)
  }
  assert.deepEqual(isKept, [false, false, ...Array(8).fill(true)])
})

// == The reader on the kept screen ================================================================

/** A second chat in focus and back: the pane follows it and keeps its tab, so the Board is the first thing drawn. */
async function onBoardAgain(env, held) {
  await focus(env, 'lead-sw2')
  const answers = held(env)
  await focus(env, 'lead-sw1')
  return answers
}
async function boardOfTwo(posts = 3) {
  const { env, pane } = await openList(['sw1', 'sw2'], { sw1: { posts: makePosts(posts) } })
  await focus(env, 'lead-sw1')
  await openTab(pane, 'board')
  return { env, pane }
}
const markOf = (env) => env.ctx.storage.get(readMarkKey('sw1'), null)
const firstNew = (pane) => pane.querySelector('[data-unread-divider]')?.previousElementSibling?.getAttribute('data-seq') ?? null

test('the Board drawn from the earlier visit moves no read mark before the fresh read', async () => {
  const { env, pane } = await boardOfTwo()
  assert.equal(markOf(env), null, 'the first visit was too short')
  const held = await onBoardAgain(env, () => hold(env, isDetail('sw1')))
  assert.match(panel(pane), /post 3/)
  await env.advance(READ_MARK_DELAY_MS * 2)
  assert.equal(markOf(env), null)
  held.stop()
  await held.release()
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 3)
})

test('the line of the new posts comes with the fresh read, after the last post that was read', async () => {
  const { env, pane } = await boardOfTwo()
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env), 3)
  const held = await onBoardAgain(env, () => {
    env.backend.addPost('sw1', { author: 'impl-1', text: 'written while away' })
    return hold(env, isDetail('sw1'))
  })
  assert.equal(firstNew(pane), null)
  held.stop()
  await held.release()
  assert.equal(firstNew(pane), '4')
  assert.match(panel(pane), /written while away/)
})

test('a post opened on the kept screen stays open when the fresh read lands', async () => {
  const { env, pane } = await boardOfTwo(6)
  const held = await onBoardAgain(env, () => {
    env.backend.addPost('sw1', { author: 'impl-1', text: 'written while away' })
    return hold(env, isDetail('sw1'))
  })
  const { store, showPost } = env.contribution('statusBar.right').render().props.value
  await act(async () => showPost('sw1', 2))
  const jump = store.get().jump
  assert.deepEqual([jump.seq, jump.status], [2, 'landed'])
  held.stop()
  await held.release()
  assert.equal(store.get().jump, jump)
  assert.equal(store.get().boardVisit.highlight.seq, 2)
})

// Up to 200 missed posts come as a delta, more than that as a full read of the newest ones.
for (const missed of [1, 250]) {
  test(`the place of a reader on the kept Board holds over a tab switch and a fresh read with ${missed} new`, async () => {
    const { env, pane } = await boardOfTwo(30)
    layOutFeed()
    const held = await onBoardAgain(env, () => {
      env.backend.addPosts('sw1', missed, 'impl-1')
      return hold(env, isDetail('sw1'))
    })
    await env.fireIntervals(1500)
    await scrollFeedTo(pane, 950)
    const topOf = (seq) => req(pane, `[data-board-feed] [data-seq="${seq}"]`).getBoundingClientRect().top
    assert.equal(topOf(21), -50)
    await openTab(pane, 'overview')
    held.stop()
    while (held.paths().length) await held.release()
    await openTab(pane, 'board')
    await env.advance(READ_MARK_DELAY_MS * 2)
    assert.equal(topOf(21), -50)
    assert.equal(textOf(req(pane, '[data-jump-latest]')), `Latest · ${missed} new`)
    assert.equal(markOf(env), null, 'the reader has not seen the new posts')
  })
}

test('a kept Board that is taken away opens at the newest post and not at the place the reader had', async () => {
  const { env, pane } = await boardOfTwo(30)
  layOutFeed()
  const held = await onBoardAgain(env, () => hold(env, isDetail('sw1')))
  await scrollFeedTo(pane, 950)
  env.backend.setState('sw1', 'closed')
  await env.fireIntervals(1500)
  assert.equal(absent(pane, '[data-board-feed]'), true)
  held.stop()
  while (held.paths().length) await held.release()
  assert.equal(req(pane, '[data-board-feed]').scrollTop, 0)
  assert.equal(storeOf(env).get().boardVisit.reading.mode, 'live')
})

// == The Members and the map on the kept screen ====================================================

/** The words of the state of `impl-1`, in Members. */
const stateOf = (pane) => textOf(memberRow(pane, 'impl-1').querySelector('[data-member-control="status"]'))
const STOPPED = { run_state: 'stopped', status: 'idle', rule: 'run_ended', state: 'must_act', state_reason: 'stopped_without_done' }
const crewWith = (facts) => [ROSTER[0], member('impl-1', { subagent_id: 'sa-1', last_post_seq: 2, ...facts }), ROSTER[2]]
const endedRun = (end_status) => run('impl-1', { subagent_id: 'sa-1', ended_at: WALL_START_SECONDS, end_status })

for (const [label, facts, words] of [
  ['with its kind', { failure_kind: 'limit' }, 'Failed · usage limit'],
  ['of an older engine', {}, 'Failed'],
]) {
  test(`a failed Member ${label} says so on the kept screen, and after a read that found nothing new`, async () => {
    const { env, pane } = await openList(['sw1', 'sw2'], { sw1: { members: crewWith({ ...STOPPED, ...facts }), runs: [endedRun('failed')] } })
    await focus(env, 'lead-sw1')
    await openTab(pane, 'members')
    assert.equal(stateOf(pane), words)
    const held = await onBoardAgain(env, () => hold(env, isDetail('sw1')))
    assert.equal(stateOf(pane), words)
    held.stop()
    await held.release()
    assert.deepEqual([stateOf(pane), storeOf(env).get().unconfirmed], [words, false])
  })
}

test('a Member that failed while its Swarm was away says so with the fresh read', async () => {
  const { env, pane } = await openList()
  await focus(env, 'lead-sw1')
  await openTab(pane, 'members')
  const held = await onBoardAgain(env, () => {
    const record = env.backend.swarm('sw1')
    Object.assign(record, { members: crewWith({ ...STOPPED, failure_kind: 'limit' }), runs: [endedRun('failed')], rev: record.rev + 1 })
    return hold(env, isDetail('sw1'))
  })
  assert.doesNotMatch(stateOf(pane), /Failed/)
  held.stop()
  await held.release()
  assert.equal(stateOf(pane), 'Failed · usage limit')
})

test('on the live Colony a post written while the Swarm was away draws no line, and the next one does', async () => {
  for (const missed of [1, 250]) {
    const { env, pane } = await openList()
    await focus(env, 'lead-sw1')
    await openTab(pane, 'graph')
    const lines = () => [...pane.querySelectorAll('[data-beam]')].map((el) => el.getAttribute('data-beam'))
    const say = (text) => env.backend.addPost('sw1', { author: 'impl-1', text })
    const held = await onBoardAgain(env, () => {
      env.backend.addPosts('sw1', missed - 1, 'impl-1')
      say('@verifier while away')
      return hold(env, isDetail('sw1'))
    })
    await env.fireIntervals(1500)
    assert.equal(absent(pane, '[data-colony-ant]'), false, 'the map is there before the read')
    held.stop()
    while (held.paths().length) await held.release()
    assert.equal(storeOf(env).get().detail.lastSeq, 3 + missed)
    assert.deepEqual(lines(), [], `${missed} new`)
    say('@verifier now')
    await env.fireIntervals(1500)
    assert.deepEqual(lines(), ['impl-1->verifier'])
    await teardown()
    env.unload()
  }
})

/** Two Swarms, the first with two Decisions, and its Decisions tab in front. */
async function decisionsOfTwo() {
  const { env, pane } = await openList()
  const api = serveDecisions(env.backend, 'sw1', [decision(1), decision(2)])
  await focus(env, 'lead-sw1')
  await openTab(pane, 'decisions')
  await env.tick()
  return { env, pane, api }
}
const agree = (pane, n) => click(button(req(pane, `[data-decision="${n}"]`), /Agree/))
const send = (pane) => click(button(pane, /^Send/))

test('an answer given on the kept screen is sent once and stays when the fresh read lands', async () => {
  const { env, pane, api } = await decisionsOfTwo()
  const held = await onBoardAgain(env, () => {
    env.backend.addPost('sw1', { author: 'impl-1', text: 'moves the revision' })
    return hold(env, isDetail('sw1'))
  })
  await agree(pane, 1)
  await send(pane)
  held.stop()
  await held.release()
  await env.tick()
  assert.equal(api.sends.length, 1)
  assert.deepEqual(api.items.map((d) => d.status), ['answered', 'open'])
  assert.equal(absent(pane, '[data-decision="1"] [data-decision-control="agree"]'), true)
})

test('a Send that is answered while its Swarm is away does not come back as an open question', async () => {
  const { env, pane, api } = await decisionsOfTwo()
  await agree(pane, 1)
  api.holdNext = true
  await send(pane)
  const held = await onBoardAgain(env, () => hold(env, isDetail('sw1')))
  await focus(env, 'lead-sw2')
  await act(async () => api.release())
  await settle()
  await focus(env, 'lead-sw1')
  assert.equal(pane.querySelectorAll('[data-decision-control="agree"]').length <= 1, true, 'no second question for a stored answer')
  held.stop()
  while (held.paths().length) await held.release()
  await env.tick()
  assert.equal(api.sends.length, 1)
  assert.deepEqual(api.items.map((d) => d.status), ['answered', 'open'])
})

/** Hold the reads of the Decisions of `sw1`, each with the answer as it is now, not as the store is later. */
function holdDecisions(env) {
  const { handle } = env.backend
  env.backend.handle = (path, opts) => structuredClone(handle(path, opts))
  return hold(env, (path, opts) => path.split('?')[0] === '/swarms/sw1/decisions' && !opts?.method)
}
/** A read of the Decisions with the title `Older question` is on its way, its Swarm is left, the question is revised to
 *  `Newer question`, and the operator comes back. Reads that this visit asks for are held behind the first one. */
async function backWithLateDecisions() {
  const { env, pane, api } = await decisionsOfTwo()
  const held = holdDecisions(env)
  api.revise(1, { title: 'Older question' })
  await env.fireIntervals(1500)
  assert.equal(held.paths().length, 1)
  await focus(env, 'lead-sw2')
  api.revise(1, { title: 'Newer question' })
  await focus(env, 'lead-sw1')
  return { env, pane, api, held }
}
const question = (pane) => textOf(pane.querySelector('[data-decision="1"]'))

test('the Decisions that an earlier visit asked for never replace those of this one', async () => {
  const { pane, held } = await backWithLateDecisions()
  while (held.paths().length > 1) await held.release(null, held.paths().length - 1)
  assert.match(question(pane), /Newer question/)
  await held.release()
  assert.match(question(pane), /Newer question/)
})

test('a visit does not join the read of the Decisions that the one before asked for', async () => {
  const { env, pane, api } = await decisionsOfTwo()
  const held = holdDecisions(env)
  api.revise(1, { title: 'Newer question' })
  await env.fireIntervals(1500)
  await toList(pane)
  await click(row(pane, 'sw1'))
  await openTab(pane, 'decisions')
  assert.equal(held.paths().length, 2)
  await held.release(BUSY())
  await held.release()
  assert.match(question(pane), /Newer question/)
})

test('nor do they show before this visit has its own', async () => {
  const { pane, held } = await backWithLateDecisions()
  await held.release()
  assert.doesNotMatch(question(pane), /Older question/)
  while (held.paths().length) await held.release()
  assert.match(question(pane), /Newer question/)
})

test('a late failure of the Decisions of an earlier visit says nothing on this one', async () => {
  const { env, pane } = await openList()
  serveDecisions(env.backend, 'sw1', [decision(1)])
  const held = holdDecisions(env)
  await focus(env, 'lead-sw1')
  await openTab(pane, 'decisions')
  await focus(env, 'lead-sw2')
  await focus(env, 'lead-sw1')
  assert.equal(held.paths().length, 2)
  const before = panel(pane)
  await held.release(BUSY())
  assert.equal(panel(pane), before)
  await held.release()
  assert.match(question(pane), /Question 1/)
})

test('within one visit, too, an older read of the Decisions never replaces a newer one', async () => {
  const { env, pane, api } = await decisionsOfTwo()
  const held = holdDecisions(env)
  await agree(pane, 2)
  await send(pane)
  assert.equal(held.paths().length, 1, 'the read after the Send')
  api.revise(1, { title: 'Newer question' })
  await env.fireIntervals(1500)
  assert.equal(held.paths().length, 2, 'the poll reads the newer revision')
  await held.release(null, 1)
  assert.match(question(pane), /Newer question/)
  await held.release()
  assert.match(question(pane), /Newer question/)
})

test('a Send that is answered after the operator left and came back settles on the screen he came back to', async () => {
  const { env, pane, api } = await decisionsOfTwo()
  await agree(pane, 1)
  api.holdNext = true
  await send(pane)
  await focus(env, 'lead-sw2')
  await focus(env, 'lead-sw1')
  const { deskOf } = env.contribution('statusBar.right').render().props.value.decisions
  assert.equal(deskOf('sw1').phase, 'sending')
  await act(async () => api.release())
  await settle()
  assert.equal(api.sends.length, 1)
  assert.equal(absent(pane, '[data-decision="1"] [data-decision-control="agree"]'), true)
  assert.deepEqual([deskOf('sw1').phase, deskOf('sw1').pending], ['idle', null])
  assert.equal(storeOf(env).get().decisions.items[0].status, 'answered')
})

test('a read of the Decisions from before a Send does not open the answered question again', async () => {
  const { env, pane, api } = await decisionsOfTwo()
  const held = holdDecisions(env)
  api.revise(2)
  await env.fireIntervals(1500)
  await agree(pane, 1)
  await send(pane)
  assert.equal(held.paths().length, 2, 'the read of the poll and the one after the Send')
  await held.release()
  assert.equal(storeOf(env).get().decisions.items[0].status, 'answered')
  await held.release()
  assert.equal(storeOf(env).get().decisions.items[0].status, 'answered')
})

/** The Swarm is read again and moved on, but its Decisions are still those of the visit before. */
async function keptDecisionsOnly() {
  const { env, pane, api } = await decisionsOfTwo()
  const held = await onBoardAgain(env, () => {
    api.revise(1, { title: 'Newer question' })
    return holdDecisions(env)
  })
  assert.match(question(pane), /Question 1/)
  assert.deepEqual([storeOf(env).get().unconfirmed, held.paths().length], [false, 1])
  return { env, pane, api, held }
}

test('the Decisions of an earlier visit go when the list says closed, also after the Swarm itself was read', async () => {
  const { env, pane, held } = await keptDecisionsOnly()
  env.backend.setState('sw1', 'closed')
  await env.fireIntervals(1500)
  assert.doesNotMatch(panel(pane), /Question 1/)
  await held.release()
  assert.doesNotMatch(panel(pane), /Agree/, 'the read that was on its way counts no more')
  held.stop()
  while (held.paths().length) await held.release()
  await env.tick()
  assert.match(panel(pane), /Newer question/)
})

test('the Decisions of an earlier visit go when their read is refused, those that this visit read stay', async () => {
  const { env, pane, held } = await keptDecisionsOnly()
  await held.release(httpErr(403))
  assert.doesNotMatch(panel(pane), /Question 1/)
  assert.equal(storeOf(env).get().detail.error, undefined)
  held.stop()
  await env.fireIntervals(1500)
  assert.match(question(pane), /Newer question/)
  const restore = breakReads(env, () => httpErr(403), (path) => path.includes('/decisions'))
  env.backend.addPost('sw1', { text: 'moves the revision' })
  await env.fireIntervals(1500)
  assert.match(question(pane), /Newer question/)
  restore()
})

test('once the Decisions of an earlier visit are gone, a poll reads them in full and does not join the read on its way', async () => {
  const { env, pane, held } = await keptDecisionsOnly()
  const restore = breakReads(env, () => httpErr(403), (path) => path.endsWith('/details'))
  const { details } = env.contribution('statusBar.right').render().props.value.decisions
  await act(async () => details('sw1', 1).catch(() => {}))
  restore()
  assert.doesNotMatch(panel(pane), /Question 1/)
  await env.fireIntervals(1500)
  assert.deepEqual(held.paths().map((path) => path.includes('rev=')), [true, false])
  await held.release()
  await held.release()
  assert.match(question(pane), /Newer question/)
})

test('kept Decisions that the fresh read of the Swarm confirms stay when the list says closed', async () => {
  const { env, pane } = await decisionsOfTwo()
  await focus(env, 'lead-sw2')
  await focus(env, 'lead-sw1')
  const held = hold(env, (path) => path.startsWith('/swarms/sw1'))
  env.backend.setState('sw1', 'closed')
  await env.fireIntervals(1500)
  assert.match(question(pane), /Question 1/)
  held.stop()
})

test('an open Run keeps its place: the kept roster is replaced, never merged', async () => {
  const { env, pane } = await visited(['sw1', 'sw2'], { sw1: { runs: [run('impl-1')] } })
  env.backend.setMembers('sw1', [ROSTER[0], member('impl-9')])
  await click(row(pane, 'sw1'))
  await openTab(pane, 'members')
  assert.match(panel(pane), /impl-9/)
  assert.doesNotMatch(panel(pane), /impl-1\b/)
})

// == Where this meets the list, the chip, the last action and the owner of a Swarm ==================

const chipText = async (env) => {
  const chip = await mount(env.contribution('statusBar.right').render())
  return () => textOf(chip.querySelector('button'))
}
/** What the backend says of each Swarm in the list, on top of its summary. */
function sayInList(env, more) {
  const { summary } = env.backend
  env.backend.summary = (s) => ({ ...summary(s), ...more[s.id] })
}

test('the sum of the chip takes the newer count of the list, not that of the kept Decisions', async () => {
  const { env, pane, api } = await decisionsOfTwo()
  const chip = await chipText(env)
  assert.equal(chip(), 'Your call (2)')
  await focus(env, 'lead-sw2')
  api.items.push(decision(3))
  env.backend.swarm('sw1').rev += 1
  await env.fireIntervals(1500)
  assert.equal(chip(), 'Your call (3)')
  const held = hold(env, (path) => path.startsWith('/swarms/sw1'))
  await focus(env, 'lead-sw1')
  assert.equal(pane.querySelectorAll('[data-decision]').length, 2, 'the kept cards are on screen')
  assert.deepEqual([chip(), tabCount(pane, 'decisions')], ['Your call (3)', '3'])
  held.stop()
  while (held.paths().length) await held.release()
  await env.tick()
  assert.deepEqual([chip(), pane.querySelectorAll('[data-decision]').length], ['Your call (3)', 3])
})

test('the chip leaves a Swarm for the list, and the row then opens it from what was kept', async () => {
  const { env, pane } = await openList()
  sayInList(env, { sw1: { open_decisions: 1 }, sw2: { open_decisions: 2 } })
  env.backend.swarm('sw1').rev += 1
  await env.tick()
  await click(row(pane, 'sw1'))
  const chip = await mount(env.contribution('statusBar.right').render())
  assert.equal(textOf(chip), 'Your call (3)')
  await click(chip.querySelector('button'))
  assert.equal(absent(pane, '[data-swarm-title]'), true)
  hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  assert.match(panel(pane), /The goal of sw1/)
})

const SCOPES = [
  ['profile', (env) => env.fake.profile.set('work')],
  ['connection', (env) => env.fake.connectionId.set('remote')],
  ['owner of the chat', (env) => env.fake.focusedSessionOwner.set({ connectionId: 'remote', profile: 'default' })],
]
for (const [label, change] of SCOPES) {
  test(`another ${label}: no title of a conversation of the one before stays, on the list, on a kept Swarm or in a late list`, async () => {
    const titles = { sw1: { lead_session_title: 'Garden talk' } }
    const { env, pane } = await openList()
    sayInList(env, titles)
    env.backend.swarm('sw1').rev += 1
    await env.tick()
    assert.match(textOf(row(pane, 'sw1').parentElement), /Garden talk/)
    await click(row(pane, 'sw1'))
    await toList(pane)
    env.backend.swarm('sw1').rev += 1
    const held = hold(env, isList)
    await env.fireIntervals(1500)
    assert.equal(held.paths().length, 1, 'a list with the title is on its way')
    titles.sw1 = { lead_session_title: 'Another talk' }
    await act(async () => change(env))
    assert.doesNotMatch(textOf(pane), /Garden talk/)
    held.stop()
    await held.release()
    assert.doesNotMatch(textOf(pane), /Garden talk/)
    while (held.paths().length) await held.release()
    await env.tick()
    assert.match(textOf(pane), /Another talk/)
    const detail = hold(env, isDetail('sw1'))
    await press(row(pane, 'sw1'))
    assert.deepEqual([isLoading(pane), /Garden talk/.test(textOf(pane))], [true, false])
    await detail.release()
  })

  test(`another ${label} with a Swarm of the same id: a late answer or refusal of the one before neither shows nor clears it`, async () => {
    for (const refusal of [null, httpErr(403)]) {
      const { env, pane } = await visited()
      const late = hold(env, isDetail('sw1'))
      await press(row(pane, 'sw1'))
      assert.equal(late.paths().length, 1)
      late.stop()
      Object.assign(env.backend.swarm('sw1'), { goal: 'The goal of the other sw1', rev: 9 })
      await act(async () => change(env))
      await env.tick()
      await click(row(pane, 'sw1'))
      assert.match(panel(pane), /The goal of the other sw1/)
      await toList(pane)
      await late.release(refusal)
      hold(env, isDetail('sw1'))
      await press(row(pane, 'sw1'))
      assert.match(panel(pane), /The goal of the other sw1/, 'still kept for its own owner')
      assert.equal(notice(pane), '')
      await teardown()
      env.unload()
    }
  })
}

test('the last action on a kept screen has its age from the time of the server, and stands with the notice', async () => {
  const NOW = WALL_START_SECONDS
  const worker = (at) => member('impl-1', { last_post_seq: 2, rule: 'run_active', state: 'working', last_action: { kind: 'edit', at } })
  const plan = { goal: 'Ship', threads: [{ title: 'Work', tasks: [{ title: 'Parser', owner: 'impl-1' }] }] }
  const { env, pane } = await openList(['sw1', 'sw2'], { sw1: { plan, members: [ROSTER[0], worker(NOW - 180)], runs: [run('impl-1', { started_at: NOW - 600, last_activity_at: NOW - 180 })] } })
  const { overview } = env.backend
  env.backend.overview = (record) => {
    const sent = overview(record)
    const actionOf = new Map(record.members.map((m) => [m.name, m.last_action]))
    return { ...sent, actions: true, members: sent.members.map((m) => (actionOf.get(m.name) ? { ...m, last_action: actionOf.get(m.name) } : m)) }
  }
  const line = () => textOf(pane.querySelector('[data-running-row] [data-member-action]'))
  await click(row(pane, 'sw1'))
  assert.equal(line(), 'Last active 3 min ago · edit')
  await toList(pane)
  await env.advance(3_600_000)
  const held = hold(env, isDetail('sw1'))
  await press(row(pane, 'sw1'))
  assert.deepEqual([line(), notice(pane)], ['Last active 63 min ago · edit', ''], 'never the 3 min of the visit before')
  await env.advance(2000)
  assert.deepEqual([line(), notice(pane)], ['Last active 3 min ago · edit', `Not updating since ${formatClock(NOW, 'en')}.`], 'as it was at the time that the notice names')
  held.stop()
  await held.release(BUSY())
  env.backend.setMembers('sw1', [ROSTER[0], worker(NOW + 3_590)])
  await env.fireIntervals(1500)
  assert.deepEqual([line(), notice(pane)], ['Last active 0 min ago · edit', ''])
})

test('the live dot flashes for a post that comes while the Swarm is open, not for those that a kept Swarm missed', async () => {
  const { env, pane } = await visited()
  const { store } = env.contribution('statusBar.right').render().props.value
  const arrivals = () => store.get().arrivals
  const before = arrivals()
  env.backend.addPost('sw1', { text: 'written while away' })
  await click(row(pane, 'sw1'))
  await env.fireIntervals(1500)
  assert.equal(arrivals(), before)
  env.backend.addPost('sw1', { text: 'written while open' })
  await env.fireIntervals(1500)
  assert.equal(arrivals(), before + 1)
  await toList(pane)
  await click(row(pane, 'sw2'))
  env.backend.addPost('sw2', { text: 'before the first poll' })
  await env.fireIntervals(1500)
  assert.equal(arrivals(), before + 2, 'the read of the click counts as the first one')

  // The read of the click fails while an older poll still ends: the kept posts are no read either.
  await toList(pane)
  env.backend.addPost('sw1', { text: 'written while away again' })
  const poll = hold(env, isList)
  await env.fireIntervals(1500)
  const restore = breakReads(env, BUSY, isDetail('sw1'))
  await click(row(pane, 'sw1'))
  await poll.release()
  assert.notEqual(notice(pane), '')
  restore()
  poll.stop()
  await env.fireIntervals(1500)
  assert.deepEqual([notice(pane), arrivals()], ['', before + 2])
})
