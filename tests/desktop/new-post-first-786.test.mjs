// A new post is drawn before the list is read and beside an older poll, and no answer that comes late changes it.
// The engine here does not know the small page of the newest posts, so the read of the open Swarm brings each post;
// new-post-alone-818 has that page.
// Each answer is held as the engine made it, so the tests hold the order of answers, never a time.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { WALL_START_SECONDS, act, button, click, httpError, member, memberRow, openPane, setDocumentHidden, settle, setup, textOf, type } from './harness.mjs'
import { req, shownSeqs, teardown } from './seq-jump.mjs'

const envs = []
afterEach(async () => {
  await teardown()
  for (const env of envs.splice(0)) env.unload()
})

const LIST = /^\/swarms\?/
const OPEN = /^\/swarms\/sw1(\?|$)/
const PAGE = /\/messages\?limit=/
const pathsOf = (env) => env.paths().filter((path) => !PAGE.test(path))
const swarm = (id = 'sw1', fields = {}) => ({
  id,
  title: `Title ${id}`,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ text: 'first' }],
  ...fields,
})

/** The pane with `sw1` on screen on the Board. From then on `held` has each request that `pattern` matches, until it is
 *  answered or failed; its answer is that of the moment in which it was asked. */
async function openBoard(swarms = [swarm()], { parts = false } = {}) {
  const env = await setup({ swarms })
  envs.push(env)
  const { handle: plain } = env.backend
  if (parts) env.backend.handle = (path, opts) => (path === '/health' ? { ...plain(path, opts), detail_parts: true } : plain(path, opts))
  await env.advance(0)
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await click(req(pane, '[data-tab="board"]'))
  env.clearCalls()
  const { handle } = env.backend
  const held = []
  let pattern = null
  env.backend.handle = (path, opts) => {
    if (PAGE.test(path)) throw httpError(404, 'not_found', 'No route')
    if (!pattern?.test(path)) return handle(path, opts)
    const answer = structuredClone(handle(path, opts))
    return new Promise((resolve, reject) => {
      const end = async (act_) => {
        held.splice(held.indexOf(request), 1)
        await act(async () => act_())
        await settle()
      }
      const request = { path, answer: () => end(() => resolve(answer)), fail: (error = new Error('gateway unreachable')) => end(() => reject(error)) }
      held.push(request)
    })
  }
  const post = (text) => env.backend.addPost('sw1', { text })
  return { env, pane, held, post, hold: (next) => { pattern = next } }
}
const BESIDE_MS = 300 // how long the news wait for a read of the open Swarm that is on its way

/** The requests since the last look, in order. */
function asked(env) {
  const found = pathsOf(env).map((path) => (LIST.test(path) || path === '/swarms' ? 'list' : OPEN.test(path) ? 'swarm' : path))
  env.clearCalls()
  return found
}

test('an event brings the post before the list is read', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(LIST)
  post('news')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.deepEqual(asked(env), ['swarm', 'list'])
  await held[0].answer()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.deepEqual(asked(env), [], 'and nothing is read twice')
})

test('a post stored while the list is on its way is drawn beside it', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(LIST)
  await env.fireIntervals(1500)
  assert.deepEqual(asked(env), ['swarm', 'list'])
  post('news')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.deepEqual(asked(env), ['swarm'])
  hold(null)
  await held[0].answer()
  assert.deepEqual(asked(env), ['list'], 'the list once more, the open Swarm was read since')
})

test('a post stored while the open Swarm is on its way is drawn beside it, and the older answer changes nothing', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(OPEN)
  post('one')
  await env.news()
  assert.equal(held.length, 1)
  post('two')
  await env.news()
  await env.advance(BESIDE_MS - 1)
  assert.deepEqual(asked(env), ['swarm'], 'the read on its way has a moment to answer')
  await env.advance(1)
  assert.deepEqual(asked(env), ['swarm'])
  const [older, newer] = [...held]
  hold(null)
  await newer.answer()
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
  await older.answer()
  assert.deepEqual(shownSeqs(pane), [3, 2, 1], 'neither taken away nor drawn twice')
  assert.deepEqual(asked(env), ['list'])
  await env.fireIntervals(1500)
  const [path] = env.paths().filter((one) => OPEN.test(one))
  assert.match(path, /since=3/, 'the next poll goes on from the newest post')
})

test('the older answer first, then the newer one: each post once', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(OPEN)
  post('one')
  await env.news()
  post('two')
  await env.news()
  await env.advance(BESIDE_MS)
  const [older, newer] = [...held]
  await older.answer()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  await newer.answer()
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
})

test('an older read that fails late says nothing over a newer good one', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(OPEN)
  await env.fireIntervals(1500)
  post('news')
  await env.news()
  await env.advance(BESIDE_MS)
  const [older, newer] = [...held]
  hold(null)
  await newer.answer()
  asked(env)
  await older.fail()
  assert.deepEqual(asked(env), ['list'], 'the poll goes on as after a good read')
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.doesNotMatch(textOf(pane), /Not updating since/)
})

test('a read beside the poll that fails leaves the post to the poll after it', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(LIST)
  await env.fireIntervals(1500)
  hold(/^\/swarms/)
  post('news')
  await env.news()
  await held.find(({ path }) => OPEN.test(path)).fail()
  assert.deepEqual(shownSeqs(pane), [1])
  hold(null)
  asked(env)
  await held[0].answer()
  assert.deepEqual(asked(env), ['list', 'swarm'])
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.doesNotMatch(textOf(pane), /Not updating since/)
})

test('events during a poll that hangs: one read of the open Swarm at a time, and one more after it', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(/^\/swarms/)
  await env.fireIntervals(1500)
  for (let n = 0; n < 5; n += 1) {
    post(`news ${n}`)
    await env.news(3)
    await env.advance(BESIDE_MS)
  }
  assert.deepEqual(asked(env), ['swarm', 'swarm'], 'the poll, and one beside it')
  await held[1].answer()
  assert.deepEqual(asked(env), ['swarm'], 'the events that came meanwhile cost one')
  await held[1].answer()
  assert.deepEqual(shownSeqs(pane), [6, 5, 4, 3, 2, 1])
  assert.deepEqual(asked(env), [])
  hold(null)
  await held[0].answer()
  assert.deepEqual(asked(env), ['list'])
})

test('what a Member does now changes without a write, and an older answer never brings the earlier one back', async () => {
  const { env, pane, held, hold } = await openBoard()
  const { detail } = env.backend
  let kind = 'run'
  env.backend.detail = (...args) => {
    const answer = detail.apply(env.backend, args)
    return { ...answer, overview: { ...answer.overview, actions: true }, live_actions: { 'impl-1': { running: { kind, since: WALL_START_SECONDS - 60 } } } }
  }
  await click(req(pane, '[data-tab="members"]'))
  await env.news()
  const line = () => textOf(memberRow(pane, 'impl-1').querySelector('[data-member-activity]'))
  assert.match(line(), /command$/)
  hold(LIST)
  await env.fireIntervals(1500)
  kind = 'edit'
  await env.news()
  assert.match(line(), /edit$/, 'it does not wait for the list')
  hold(OPEN)
  const list = held[0]
  kind = 'read'
  await env.news()
  const older = held.find(({ path }) => OPEN.test(path))
  await list.answer()
  kind = 'search'
  hold(null)
  await env.fireIntervals(1500)
  await env.news()
  await older.answer()
  assert.match(line(), /search$/)
})

test('a burst costs less than the two polls that it could', async () => {
  const { env, pane, post } = await openBoard()
  post('news')
  await env.news(25)
  assert.deepEqual(asked(env), ['swarm', 'swarm', 'list'])
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.deepEqual(env.liveTimeouts().filter(({ ms }) => ms === BESIDE_MS).length, 0)
})

test('a read on its way draws nothing in another Swarm', async () => {
  const { env, pane, held, post, hold } = await openBoard([swarm(), swarm('sw2', { posts: [{ text: 'of the other' }] })])
  hold(LIST)
  await env.fireIntervals(1500)
  hold(OPEN)
  post('news of sw1')
  await env.news()
  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw2"]'))
  const before = textOf(pane)
  await held.find(({ path }) => OPEN.test(path)).answer()
  assert.equal(textOf(pane), before)
  assert.doesNotMatch(before, /news of sw1/)
})

test('a refusal that comes late still takes away what is kept of the Swarm left behind', async () => {
  const { env, pane, held, hold } = await openBoard([swarm(), swarm('sw2', { posts: [{ text: 'of the other' }] })])
  hold(OPEN)
  await env.fireIntervals(1500)
  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw2"]'))
  await held[0].fail(Object.assign(new Error('403: Forbidden'), { status: 403 }))
  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await click(req(pane, '[data-tab="board"]'))
  assert.deepEqual(shownSeqs(pane), [], 'nothing of the earlier visit')
  assert.equal(held.length, 1, 'its read is on its way')
})

test('a read on its way draws nothing after a switch of the profile', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(LIST)
  await env.fireIntervals(1500)
  hold(OPEN)
  post('news of the old profile')
  await env.news()
  await act(async () => env.fake.profile.set('other'))
  await settle()
  await held.find(({ path }) => OPEN.test(path)).answer()
  assert.doesNotMatch(textOf(pane), /news of the old profile/)
})

test('a store that went back shows its own posts, whatever an older read brings after it', async () => {
  const { env, pane, held, post, hold } = await openBoard([swarm('sw1', { posts: [{ text: 'first' }, { text: 'second' }, { text: 'lost' }] })])
  hold(OPEN)
  post('lost too')
  await env.news()
  env.backend.swarm('sw1').posts.splice(2)
  env.backend.swarm('sw1').rev += 5
  await env.news()
  await env.advance(BESIDE_MS)
  const [older, newer] = [...held]
  hold(null)
  await newer.answer()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  await older.answer()
  assert.deepEqual(shownSeqs(pane), [2, 1])
})

test('more posts than one answer has come in order, without a gap', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  hold(LIST)
  await env.fireIntervals(1500)
  for (let n = 0; n < 230; n += 1) post(`news ${n}`)
  await env.news()
  assert.deepEqual(asked(env), ['swarm', 'list', 'swarm', 'swarm'])
  const seqs = shownSeqs(pane)
  assert.equal(seqs[0], 231)
  assert.equal(seqs.every((seq, i) => i === 0 || seq === seqs[i - 1] - 1), true)
  await held[0].answer()
})

test('the list goes first while the pane cannot trust what it shows', async () => {
  const { env, held, hold } = await openBoard()
  hold(OPEN)
  await env.news()
  await held[0].fail()
  assert.deepEqual(asked(env), ['swarm', 'list', 'swarm'], 'the list says whether a Swarm that did not answer is still there')
  await held[0].fail()
  hold(null)
  await env.news()
  assert.deepEqual(asked(env), ['list', 'swarm'], 'after a failed read')
  await env.news()
  assert.deepEqual(asked(env), ['swarm', 'list'], 'and the open Swarm again after a good one')
  await setDocumentHidden(true)
  await settle()
  asked(env)
  await setDocumentHidden(false)
  await settle()
  assert.deepEqual(asked(env).slice(0, 2), ['list', 'swarm'], 'when it comes on screen')
})

test('a Swarm that ends between the two reads is read again in the same poll', async () => {
  const { env, pane } = await openBoard()
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    if (LIST.test(path)) Object.assign(env.backend.swarm('sw1'), { state: 'closed', rev: 50 })
    return handle(path, opts)
  }
  await env.fireIntervals(1500)
  assert.deepEqual(asked(env), ['swarm', 'list', 'list', 'swarm'])
  assert.match(textOf(pane), /Closed/)
})

test('a pane that was out of sight during the read reads the open Swarm once more', async () => {
  const { env, held, hold } = await openBoard()
  hold(OPEN)
  await env.fireIntervals(1500)
  await setDocumentHidden(true)
  await setDocumentHidden(false)
  await settle()
  hold(null)
  asked(env)
  await held[0].answer()
  assert.deepEqual(asked(env).slice(0, 2), ['list', 'swarm'])
})

test('out of sight nothing is read beside a poll', async () => {
  const { env, held, post, hold } = await openBoard()
  hold(LIST)
  await env.fireIntervals(1500)
  await setDocumentHidden(true)
  await settle()
  asked(env)
  post('news')
  await env.news(3)
  assert.deepEqual(asked(env), [])
  await held[0].answer()
})

test('with a filter a post that does not fit it stays out, and its search and focus stay', async () => {
  const { env, pane, held, post, hold } = await openBoard()
  await click(req(pane, '[data-board-filter-toggle]'))
  const search = req(pane, '[data-board-search]')
  await type(search, 'first')
  await act(async () => search.focus())
  hold(LIST)
  post('something else')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [1])
  assert.equal(document.activeElement === search, true)
  post('the first again')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [3, 1])
  await held[0].answer()
})

const round = (path) => new URL(path, 'http://plugin.invalid').searchParams.get('round')

test('an engine without parts is asked as before', async () => {
  const { env } = await openBoard()
  await env.news()
  assert.deepEqual(pathsOf(env).map(round), [null, null])
})

test('both requests of a poll name one round, and each other read one of its own', async () => {
  const { env, held, post, hold } = await openBoard([swarm()], { parts: true })
  const rounds = async () => {
    env.clearCalls()
    await env.news()
    return pathsOf(env).map(round)
  }
  const [one, two] = [await rounds(), await rounds()]
  assert.deepEqual([one.length, two.length], [2, 2])
  assert.equal(one[0] !== null && one[0] === one[1], true)
  assert.match(one[0], /^[a-z0-9]{0,8}\.[0-9]{1,12}$/, 'the form that the engine takes')
  assert.equal(two[0] === two[1] && two[0] !== one[0], true)
  hold(LIST)
  const own = await rounds()
  post('news')
  const beside = await rounds()
  assert.equal(own[0] === own[1] && beside[0] !== own[0], true, 'a read beside the poll must not take what the poll compared')
  hold(null)
  env.clearCalls()
  await held[0].answer()
  assert.deepEqual(pathsOf(env).map(round), beside, 'the list after it goes with that read')
})
