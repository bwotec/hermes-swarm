// An event of the engine makes a pane on screen read at once. The number of reads is what these tests hold, never a time.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { mockGraphWidth } from './colony-port.mjs'
import { decision, serveDecisions, showDecisions } from './decisions-backend.mjs'
import { act, button, click, fakeFeedLayout, member, openPane, scrollFeed, setDocumentHidden, settle, setup, textOf, type } from './harness.mjs'
import { onTeardown, req, shownSeqs, teardown } from './seq-jump.mjs'

const PANE_ID = 'plugin-workspace:swarm-board'
const envs = []
afterEach(async () => {
  await teardown()
  for (const env of envs.splice(0)) env.unload()
})

const swarm = (id = 'sw1', fields = {}) => ({
  id,
  title: `Title ${id}`,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ text: 'first' }],
  ...fields,
})
async function start(swarms, options = {}) {
  const env = await setup({ swarms, ...options })
  envs.push(env)
  await env.advance(0)
  return env
}
const openRow = (pane, id) => click(req(pane, `[data-swarm-row="${id}"]`))
const openTab = (pane, id) => click(req(pane, `[data-tab="${id}"]`))
/** The pane with `sw1` on screen, read, on tab `tab`. */
async function openOn(tab, spec = {}, options = {}) {
  const env = await start([swarm('sw1', spec)], options)
  const pane = await openPane(env)
  await openRow(pane, 'sw1')
  await env.tick()
  await openTab(pane, tab)
  env.clearCalls()
  return { env, pane }
}
/** How often each thing was read since the last look. */
function reads(env) {
  const count = { list: 0, swarm: 0, decisions: 0, page: 0 }
  for (const path of env.paths()) {
    const { pathname } = new URL(path, 'http://plugin.invalid')
    if (pathname === '/swarms') count.list += 1
    else if (/^\/swarms\/[^/]+$/.test(pathname)) count.swarm += 1
    else if (pathname.endsWith('/decisions')) count.decisions += 1
    else if (pathname.endsWith('/messages')) count.page += 1
    else throw new Error(`another read: ${path}`)
  }
  env.clearCalls()
  return count
}
/** The Decisions are read only with their tab in front, and once for each revision of the Swarm; the small `page` of the
 *  newest posts only for an event, with the Board in front. */
const times = (n, { decisions = 0, page = 0 } = {}) => ({ list: n, swarm: n, decisions, page })
const NONE = times(0)
const setTab = async (env, isInFront) => { await act(async () => env.fake.pane(PANE_ID).set(isInFront)); await settle() }
/** Hold the answer to the next read of `pattern` as it is now, until the returned function is called. */
function hold(env, pattern) {
  const { handle } = env.backend
  let release
  const gate = new Promise((resolve) => { release = resolve })
  env.backend.handle = (path, opts) => {
    if (!pattern.test(path)) return handle(path, opts)
    env.backend.handle = handle
    const answer = structuredClone(handle(path, opts))
    return gate.then(() => answer)
  }
  return async () => { await act(async () => release()); await settle() }
}

// == What an event reads ==========================================================================

test('an event reads the list and the open Swarm once, and the new post is on screen', async () => {
  const { env, pane } = await openOn('board')
  env.backend.addPost('sw1', { text: 'news' })
  await env.news()
  assert.deepEqual(reads(env), times(1, { page: 1 }))
  assert.deepEqual(shownSeqs(pane), [2, 1])
})

test('with their tab in front it reads the Decisions too, and the new one is on screen', async () => {
  const env = await start([swarm()])
  const api = serveDecisions(env.backend, 'sw1', [decision(1)])
  const pane = await openPane(env)
  await openRow(pane, 'sw1')
  await env.tick()
  await openTab(pane, 'decisions')
  env.clearCalls()
  api.items.push(decision(2))
  env.backend.addPost('sw1', { text: 'D2 asked' })
  await env.news()
  assert.deepEqual(reads(env), times(1, { decisions: 1 }))
  assert.equal(pane.querySelectorAll('[data-decision="2"]').length, 1)
})

test('the first Swarm is on screen at its event, with the pane open and none active', async () => {
  const env = await start([])
  const pane = await openPane(env)
  env.clearCalls()
  env.backend.addSwarm(swarm('new'))
  await env.news()
  assert.equal(pane.querySelectorAll('[data-swarm-row="new"]').length, 1)
  assert.deepEqual(reads(env), { list: 1, swarm: 0, decisions: 0, page: 0 })
})

test('the first Swarm of the chat in focus opens at its event', async () => {
  const env = await start([])
  env.fake.focusChat('chat-1')
  const pane = await openPane(env)
  env.backend.addSwarm(swarm('new', { title: 'Mine', lead_session_id: 'chat-1' }))
  await env.news()
  assert.match(textOf(pane), /Mine/)
  assert.equal(pane.querySelectorAll('[data-tab="overview"]').length, 1)
})

test('a burst costs one read of the open Swarm and one more after it, and then one of the list', async () => {
  const { env } = await openOn('board')
  await env.news(25)
  assert.deepEqual(reads(env), { list: 1, swarm: 2, decisions: 0, page: 2 })
  await env.news()
  assert.deepEqual(reads(env), times(1, { page: 1 }), 'nothing of the burst is left')
})

test('events during a poll cost one more after it, which brings what its answer did not have', async () => {
  const { env, pane } = await openOn('board')
  const release = hold(env, /^\/swarms\/sw1\?/)
  await env.fireIntervals(1500)
  env.backend.addPost('sw1', { text: 'stored after the answer was made' })
  await env.news(3)
  assert.deepEqual(reads(env), { list: 0, swarm: 1, decisions: 0, page: 2 }, 'the poll is still on its way')
  await release()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.deepEqual(reads(env), times(1))
})

test('an event of another profile costs one poll, which changes nothing', async () => {
  const { env, pane } = await openOn('board')
  await env.fireIntervals(1500)
  env.clearCalls()
  const before = pane.innerHTML
  await env.news()
  const asked = env.paths().filter((path) => !path.includes('/messages?'))
  assert.equal(asked.every((path) => /[?&]rev=/.test(path)), true, 'each read names what the pane has')
  assert.deepEqual(reads(env), times(1, { page: 1 }))
  assert.equal(pane.innerHTML === before, true)
})

test('the poll keeps its rhythm: an event leaves no timer and stops none', async () => {
  const { env } = await openOn('board')
  const timers = () => [...env.liveTimeouts(), ...env.liveIntervals()].map((timer) => timer.ms)
  const before = timers()
  await env.news(5)
  assert.deepEqual(timers(), before)
  env.clearCalls()
  await env.fireIntervals(1500)
  assert.deepEqual(reads(env), times(1))
})

test('a failed read of an event says so as a failed poll does, and the next good one takes it back', async () => {
  const { env, pane } = await openOn('board')
  const { handle } = env.backend
  env.backend.handle = () => { throw new Error('gateway unreachable') }
  await env.news()
  assert.match(textOf(pane), /Not updating since/)
  env.backend.handle = handle
  await env.news()
  assert.doesNotMatch(textOf(pane), /Not updating since/)
})

// == When it reads nothing ========================================================================

test('a pane that was never opened, one behind another tab and one in a hidden window read nothing', async () => {
  const closed = await start([swarm()])
  closed.clearCalls()
  await closed.news(3)
  assert.deepEqual(reads(closed), NONE)

  const { env } = await openOn('board')
  await setTab(env, false)
  env.clearCalls()
  await env.news(3)
  assert.deepEqual(reads(env), NONE)
  await setTab(env, true)
  await setDocumentHidden(true)
  await settle()
  env.clearCalls()
  await env.news(3)
  assert.deepEqual(reads(env), NONE)
  await setDocumentHidden(false)
  await settle()
  env.clearCalls()
  await env.news()
  assert.deepEqual(reads(env), times(1, { page: 1 }))
})

test('a pane that goes out of sight during a read does not read once more for the event', async () => {
  const { env } = await openOn('board')
  const release = hold(env, /^\/swarms\/sw1\?/)
  await env.news(2)
  await setTab(env, false)
  await release()
  assert.deepEqual(reads(env), times(1, { page: 2 }))
})

test('no listener is left after unload, and one is there after a reload', async () => {
  const { env } = await openOn('board')
  assert.deepEqual(env.hears(), ['plugin.swarm-board.changed'])
  await act(async () => env.unload())
  assert.deepEqual(env.hears(), [])
  await env.news()
  assert.deepEqual(reads(env), NONE)
  env.plugin.register(env.ctx)
  assert.deepEqual(env.hears(), ['plugin.swarm-board.changed'])
})

test('a host without the API has the poll alone', async () => {
  const { env, pane } = await openOn('board', {}, { isDeaf: true })
  assert.deepEqual(env.hears(), [])
  env.backend.addPost('sw1', { text: 'news' })
  await env.fireIntervals(1500)
  assert.deepEqual(shownSeqs(pane), [2, 1])
})

// == What it leaves alone =========================================================================

const posts = (count) => Array.from({ length: count }, (_, i) => ({ author: i % 2 ? 'impl-1' : 'coordinator', text: `post ${i + 1}` }))

test('the reader stays at his post, and the new one waits above', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const { env, pane } = await openOn('board', { posts: posts(20) })
  await scrollFeed(pane, 500)
  const distance = (seq) => req(pane, `[data-board-feed] [data-seq="${seq}"]`).getBoundingClientRect().top
  const seq = shownSeqs(pane).find((n) => distance(n) >= 0)
  const before = distance(seq)
  env.backend.addPost('sw1', { text: 'news' })
  await env.news()
  assert.equal(shownSeqs(pane)[0], 21)
  assert.equal(distance(seq), before)
})

test('the open filter panel, what is typed in its search and the focus stay', async () => {
  const { env, pane } = await openOn('board', { posts: posts(4) })
  await click(req(pane, '[data-board-filter-toggle]'))
  const search = req(pane, '[data-board-search]')
  await type(search, 'post')
  await act(async () => search.focus())
  env.backend.addPost('sw1', { text: 'news' })
  env.clearCalls()
  await env.news()
  assert.equal(reads(env).swarm, 1)
  assert.equal(env.backend.swarm('sw1').posts.length, 5)
  assert.equal(req(pane, '[data-board-filter-toggle]').getAttribute('aria-expanded'), 'true')
  assert.equal(document.activeElement === req(pane, '[data-board-search]'), true)
  assert.equal(req(pane, '[data-board-search]') === search, true, 'the same field, not a new one')
  assert.equal(search.value, 'post')
})

test('an open form with a half-typed note and the focus stays, also when another Decision arrives', async () => {
  const env = await start([swarm('sw1', { title: 'Ship', lead_session_id: 'lead-session' })])
  env.fake.focusChat('lead-session')
  const api = serveDecisions(env.backend, 'sw1', [decision(1)])
  const pane = await showDecisions(env)
  const inCard = (sel) => req(pane, `[data-decision="1"] ${sel}`)
  await click(inCard('[data-decision-control="choose"]'))
  await click(inCard('input[value="B"]'))
  const note = inCard('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(note, 'half a sen')
    note.dispatchEvent(new window.Event('input', { bubbles: true }))
    note.focus()
    note.setSelectionRange(4, 4)
  })
  await settle()
  api.items.push(decision(2))
  env.backend.addPost('sw1', { text: 'D2 asked' })
  await env.news()
  assert.equal(pane.querySelectorAll('[data-decision="2"]').length, 1, 'the new one is here')
  assert.equal(inCard('textarea') === note, true)
  assert.deepEqual([note.value, note.selectionStart, inCard('input:checked').value], ['half a sen', 4, 'B'])
  assert.equal(document.activeElement === note, true)
})

test('a Send whose event comes before its own answer tells the Lead once and ends as without the event', async () => {
  const end = async (isTold) => {
    const env = await start([swarm('sw1', { title: 'Ship', lead_session_id: 'lead-session' })])
    env.fake.composerSessions = new Set(['lead-session'])
    env.fake.focusChat('lead-session')
    const api = serveDecisions(env.backend, 'sw1', [decision(1), decision(2)])
    const pane = await showDecisions(env)
    await click(req(pane, '[data-decision="1"] [data-decision-control="agree"]'))
    api.holdNext = true
    await click(req(pane, '[data-decisions-bar="send"]'))
    const during = textOf(req(pane, '[data-decisions-bar="send"]'))
    if (isTold) await env.news(2)
    assert.equal(textOf(req(pane, '[data-decisions-bar="send"]')), during, 'the Send is still on its way')
    await act(async () => api.release())
    await settle()
    await env.fireIntervals(1500)
    await env.advance(0)
    const seen = { sends: api.sends.length, told: env.fake.submits.map(({ text }) => text), pane: textOf(pane) }
    await teardown()
    return seen
  }
  const [quiet, told] = [await end(false), await end(true)]
  assert.equal(quiet.told.length, 1)
  assert.deepEqual(told, quiet)
})

test('a Replay hears no event: the poll brings its news as before, and the live map hears them again', async () => {
  const undo = []
  const stage = mockGraphWidth(380, undo)
  onTeardown(() => undo.reverse().forEach((fn) => fn()))
  const { env, pane } = await openOn('graph', { posts: posts(12) })
  await stage.resize(380)
  const seen = () => [req(pane, '[data-graph-summary]').getAttribute('data-replay-position'), req(pane, '[data-replay-slider]').max, req(pane, '[data-replay-control="play"]').getAttribute('aria-label')]
  await type(req(pane, '[data-replay-slider]'), '5')
  await click(req(pane, '[data-replay-control="play"]'))
  env.clearCalls()
  env.backend.addPost('sw1', { text: 'news' })
  await env.news(3)
  assert.deepEqual([reads(env), seen()], [NONE, ['5', '12', 'Pause']])
  await env.fireIntervals(1500)
  assert.deepEqual([reads(env), seen()], [times(1), ['5', '13', 'Pause']])
  await openTab(pane, 'board')
  await env.news()
  assert.deepEqual(reads(env), times(1, { page: 1 }), 'it waits in another tab')
  await openTab(pane, 'graph')
  await click(req(pane, '[data-replay-control="live"]'))
  env.clearCalls()
  await env.news()
  assert.deepEqual(reads(env), times(1))
})
