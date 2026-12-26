// With the Board at its newest post an event is answered with the page of the newest posts, before the detail comes.
// Each answer is held as the engine made it, so the tests hold the order of answers, never a time.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { mockGraphWidth } from './colony-port.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'
import { act, button, click, fakeFeedLayout, httpError, member, openPane, readMarkKey, scrollFeed, settle, setup, textOf, type } from './harness.mjs'
import { READ_MARK_DELAY_MS, onTeardown, req, shownSeqs, teardown } from './seq-jump.mjs'

const envs = []
afterEach(async () => {
  await teardown()
  for (const env of envs.splice(0)) env.unload()
})

const LIST = /^\/swarms\?/
const DETAIL = /^\/swarms\/sw1(\?|$)/
const PAGE = /^\/swarms\/sw1\/messages\?limit=10$/
const swarm = (id = 'sw1', fields = {}) => ({
  id,
  title: `Title ${id}`,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ text: 'first' }],
  ...fields,
})

/** The pane with `sw1` on screen on the Board. From then on `held` has each request that `pattern` matches, until it is
 *  answered or failed; its answer is that of the moment in which it was asked. */
async function openBoard(swarms = [swarm()], options = {}) {
  const env = await setup({ swarms, ...options })
  envs.push(env)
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
    if (!pattern?.test(path)) return handle(path, opts)
    const answer = structuredClone(handle(path, opts))
    return new Promise((resolve, reject) => {
      const end = async (done) => {
        held.splice(held.indexOf(request), 1)
        await act(async () => done())
        await settle()
      }
      const request = { path, answer: (change = (res) => res) => end(() => resolve(change(answer))), fail: (error = new Error('gateway unreachable')) => end(() => reject(error)) }
      held.push(request)
    })
  }
  const first = (kind) => held.find(({ path }) => kind.test(path))
  return { env, pane, held, first, post: (text, fields) => env.backend.addPost('sw1', { text, ...fields }), hold: (next) => { pattern = next } }
}

/** The requests since the last look, in order. */
function asked(env) {
  const found = env.paths().map((path) => (LIST.test(path) || path === '/swarms' ? 'list' : DETAIL.test(path) ? 'detail' : PAGE.test(path) ? 'page' : path))
  env.clearCalls()
  return found
}

test('an event brings the post before the detail answers, and the detail draws it no second time', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  hold(DETAIL)
  post('news', { author: 'impl-1' })
  await env.news()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.match(textOf(pane), /news/)
  await first(DETAIL).answer()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.deepEqual(asked(env), ['page', 'detail', 'list'])
})

const row = (pane, seq) => req(pane, `[data-board-feed] article[data-seq="${seq}"]`)
const tabCount = (pane, tab) => textOf(req(pane, `[data-tab="${tab}"] [data-tab-count]`))
const goTab = (pane, tab) => click(req(pane, `[data-tab="${tab}"]`))
const many = (count) => Array.from({ length: count }, (_, i) => ({ author: i % 2 ? 'impl-1' : 'coordinator', text: `post ${i + 1}` }))

// == What the reader sees between the two answers ==================================================

test('the page moves no count and no read mark: the detail does, once', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  await env.advance(READ_MARK_DELAY_MS)
  const mark = () => env.ctx.storage.get(readMarkKey(), null)
  assert.equal(mark(), 1)
  hold(DETAIL)
  post('news')
  await env.news()
  await env.advance(10 * READ_MARK_DELAY_MS)
  assert.deepEqual([shownSeqs(pane), tabCount(pane, 'board'), mark()], [[2, 1], '1', 1])
  await first(DETAIL).answer()
  assert.deepEqual([tabCount(pane, 'board'), mark()], ['2', 1])
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(mark(), 2)
})

test('the new post enters and is said once, in the same row', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  const entered = []
  const proto = window.Element.prototype
  const before = Object.getOwnPropertyDescriptor(proto, 'animate')
  proto.animate = function animate() {
    if (this.matches('article[data-seq]')) entered.push(this.getAttribute('data-seq'))
    return { cancel: () => {} }
  }
  onTeardown(() => (before ? Object.defineProperty(proto, 'animate', before) : delete proto.animate))
  hold(DETAIL)
  post('news')
  await env.news()
  const line = () => [...pane.querySelectorAll('[role="status"][aria-live="polite"] span')].find((el) => /new post/.test(el.textContent))
  const [said, drawn] = [line(), row(pane, 2)]
  assert.equal(said.textContent, '1 new post')
  await first(DETAIL).answer()
  assert.equal(line() === said, true, 'a new element would be said again')
  assert.equal(row(pane, 2) === drawn, true)
  assert.deepEqual(entered, ['2'])
})

test('each kind of post has the row that the detail gives it', async () => {
  const LONG = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')
  const posts = [
    { author: 'impl-1', text: LONG },
    { author: 'impl-1', text: '[checkpoint] the new header', picture: 'The header, narrow' },
    { author: 'impl-1', text: '[done] all of it, see #1. @coordinator' },
    { author: 'coordinator', text: '@impl-1 ACCEPT #4', refs: [4] },
    { author: 'coordinator', kind: 'brief', text: 'Look at the parser. @impl-1' },
    { author: 'system', kind: 'system', text: 'impl-1 ended its Run' },
  ]
  fakeFeedLayout({ clientHeight: 300, postHeight: 100, lineHeight: 20, bodyHeight: (_, { text }) => (text.startsWith('line 0') ? 1200 : 20) })
  const { env, pane, first, hold } = await openBoard([swarm('sw1', { posts: [{ text: 'first' }] })])
  const { detail } = env.backend
  // The engine sends which pictures it has; the one of an earlier post is not among those of the last detail.
  env.backend.detail = (one, query) => ({ ...detail(one, query), pictures: one.posts.filter((p) => p.picture).map(({ seq, picture }) => ({ seq, caption: picture, at: 1 })) })
  await env.fireIntervals(1500)
  for (const { picture, ...post } of posts) {
    const seq = env.backend.addPost('sw1', post)
    if (picture) env.backend.swarm('sw1').posts.at(-1).picture = picture
    hold(DETAIL)
    await env.news()
    const early = row(pane, seq).outerHTML
    hold(null)
    await first(DETAIL).answer()
    assert.equal(early, row(pane, seq).outerHTML, post.text.slice(0, 30))
  }
  assert.equal(row(pane, 2).querySelectorAll('[data-post-fold="more"]').length, 1)
  assert.doesNotMatch(textOf(row(pane, 3)), /no longer kept|gone/i)
})

test('the line above the new posts comes with the first of them', async () => {
  const { env, pane, post, hold } = await openBoard([swarm()], { storage: { [readMarkKey()]: 1 } })
  hold(DETAIL)
  post('news')
  await env.news()
  assert.equal(pane.querySelectorAll('[data-unread-divider]').length, 1)
  assert.equal(row(pane, 2).getAttribute('data-unread'), 'true')
})

test('a jump finds a post that came early, and a jump away from it does not count it as new', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const { env, pane, post, hold } = await openBoard([swarm('sw1', { posts: many(20) })])
  hold(DETAIL)
  post('one')
  post('see #21')
  post('see #2')
  await env.news()
  await click(req(row(pane, 22), '[data-seq-ref="21"]'))
  assert.equal(row(pane, 21).getAttribute('data-focused'), 'true')
  assert.equal(pane.querySelectorAll('[data-board-jump-action]').length, 0)
  await click(req(pane, '[data-board-resume], [data-jump-latest]'))
  await click(req(row(pane, 23), '[data-seq-ref="2"]'))
  assert.equal(row(pane, 2).getAttribute('data-focused'), 'true')
  assert.doesNotMatch(textOf(req(pane, '[data-board-resume], [data-jump-latest]')), /new/)
})

// == Posts that wait for the detail ================================================================

/** The page is answered and nothing of it is drawn, until the detail comes. */
async function waits({ env, pane, first, hold }, change, after) {
  const before = pane.innerHTML
  hold(/^\/swarms\//)
  await env.news()
  await first(PAGE).answer(change)
  assert.equal(pane.innerHTML === before, true)
  hold(null)
  await first(DETAIL).answer()
  assert.deepEqual(shownSeqs(pane), after)
}

test('more new posts than the page has: no gap', async () => {
  const board = await openBoard()
  for (let n = 0; n < 11; n += 1) board.post(`news ${n}`)
  await waits(board, undefined, [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
})

test('a page with a hole in it is not drawn', async () => {
  const board = await openBoard()
  for (let n = 0; n < 3; n += 1) board.post(`news ${n}`)
  await waits(board, (res) => ({ ...res, messages: res.messages.filter(({ seq }) => seq !== 3) }), [4, 3, 2, 1])
})

test('the first post of a Member that the pane does not know yet waits for its job name', async () => {
  const board = await openBoard()
  board.env.backend.setMembers('sw1', [...board.env.backend.swarm('sw1').members, member('late-1')])
  board.post('hello', { author: 'late-1' })
  await waits(board, undefined, [2, 1])
})

test('the post that closes the Swarm waits for its mark', async () => {
  const board = await openBoard()
  board.post('[done] Swarm closed: all merged', { author: 'system', kind: 'system' })
  board.env.backend.setState('sw1', 'closed')
  await waits(board, undefined, [2, 1])
  assert.equal(board.pane.querySelectorAll('[data-post-outcome]').length, 1)
})

test('a page of an older revision is dropped', async () => {
  const board = await openBoard()
  board.post('news')
  await waits(board, (res) => ({ ...res, rev: 0 }), [2, 1])
})

test('an engine without the page, or with another form of it, gives what it gave', async () => {
  const board = await openBoard()
  const forms = [() => null, () => ({}), (res) => ({ ...res, messages: { 2: 'x' } }), (res) => ({ ...res, messages: [null] }), (res) => ({ ...res, messages: ['x'] }), (res) => ({ ...res, messages: [] }), ({ rev: _rev, ...res }) => res]
  let seqs = [1]
  for (const form of forms) {
    seqs = [board.post('news'), ...seqs]
    await waits(board, form, seqs)
  }
})

for (const [name, error] of [['fails', () => new Error('gateway unreachable')], ['is refused', () => httpError(403, 'forbidden', 'no')], ['is not known', () => httpError(404, 'not_found', 'No route')]]) {
  test(`a page that ${name} is dropped without a word`, async () => {
    const { env, pane, first, hold, post } = await openBoard()
    const before = pane.innerHTML
    hold(/^\/swarms\//)
    post('news')
    await env.news()
    await first(PAGE).fail(error())
    assert.equal(pane.innerHTML === before, true)
    hold(null)
    await first(DETAIL).answer()
    assert.deepEqual(shownSeqs(pane), [2, 1])
    assert.doesNotMatch(textOf(pane), /Not updating since/)
  })
}

test('a page that is refused takes away nothing that the pane keeps of an earlier visit', async () => {
  const env = await setup({ swarms: [swarm(), swarm('sw2')] })
  envs.push(env)
  serveDecisions(env.backend, 'sw1', [decision(1)])
  await env.advance(0)
  const pane = await openPane(env)
  const goTo = async (id) => { await click(req(pane, `[data-swarm-row="${id}"]`)); await env.tick() }
  await goTo('sw1')
  await goTab(pane, 'decisions')
  await click(button(pane, 'Swarms'))
  await goTo('sw2')
  env.backend.addPost('sw1', { text: 'meanwhile' }) // what it keeps of the Decisions is then of an older revision
  await click(button(pane, 'Swarms'))
  await goTo('sw1')
  await goTab(pane, 'board')
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    if (PAGE.test(path)) throw httpError(404, 'not_found', 'No route')
    return path.includes('/decisions') ? new Promise(() => {}) : handle(path, opts)
  }
  await env.news()
  assert.equal(asked(env).includes('page'), true)
  await goTab(pane, 'decisions')
  assert.equal(pane.querySelectorAll('[data-decision="1"]').length, 1)
})

// == When it reads and draws nothing ===============================================================

const openFilter = (pane) => click(req(pane, '[data-board-filter-toggle]'))
const LEAVE = {
  'the reader scrolled up': ({ pane }) => scrollFeed(pane, 500),
  'the reader paused the feed': async ({ pane }) => { await openFilter(pane); await click(req(pane, '[data-board-follow]')) },
  'a search is on': ({ pane }) => type(req(pane, '[data-board-search]'), 'post'),
  'a filter is on': async ({ pane }) => { await openFilter(pane); await click(req(pane, '[data-member-chip="impl-1"]')) },
  'a sender is muted': async ({ pane }) => { await openFilter(pane); await click(req(pane, '[data-board-list="muted"]')); await click(req(pane, '[data-member-chip="impl-1"]')) },
  'another tab is in front': ({ pane }) => goTab(pane, 'members'),
  'a Replay is on screen': async ({ pane }) => {
    const undo = []
    const stage = mockGraphWidth(380, undo)
    onTeardown(() => undo.reverse().forEach((fn) => fn()))
    await goTab(pane, 'graph')
    await stage.resize(380)
    await type(req(pane, '[data-replay-slider]'), '5')
  },
  'the pane is behind another tab': async ({ env }) => { await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false)); await settle() },
}
for (const [name, leave] of Object.entries(LEAVE)) {
  test(`${name}: no page is asked for, and one on its way draws nothing`, async () => {
    fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
    const { env, pane, post, first, hold } = await openBoard([swarm('sw1', { posts: many(20) })])
    hold(/^\/swarms\//)
    post('news')
    await env.news()
    const page = first(PAGE)
    await leave({ env, pane })
    env.clearCalls()
    const before = pane.innerHTML
    await page.answer()
    assert.equal(pane.innerHTML === before, true)
    await env.news()
    assert.equal(asked(env).includes('page'), false)
  })
}

test('with no filter any more and at the newest post again, the next event brings the page', async () => {
  const { env, pane, post, hold } = await openBoard()
  await type(req(pane, '[data-board-search]'), 'first')
  await type(req(pane, '[data-board-search]'), '')
  hold(DETAIL)
  post('news')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [2, 1])
})

test('a page on its way draws nothing in another Swarm, nor when the reader comes back', async () => {
  const { env, pane, held, post, first, hold } = await openBoard([swarm(), swarm('sw2', { posts: [{ text: 'of the other' }] })])
  hold(/^\/swarms\//)
  post('news of sw1')
  await env.news()
  const page = first(PAGE)
  await click(button(pane, 'Swarms'))
  hold(null)
  await click(req(pane, '[data-swarm-row="sw2"]'))
  await goTab(pane, 'board')
  const before = pane.innerHTML
  await page.answer()
  assert.equal(pane.innerHTML === before, true)
  hold(DETAIL)
  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await goTab(pane, 'board')
  assert.deepEqual(shownSeqs(pane), [1])
  assert.equal(held.length > 0, true)
})

test('a page that hangs keeps no other Swarm from its own', async () => {
  const { env, pane, post, hold } = await openBoard([swarm(), swarm('sw2', { posts: [{ text: 'of the other' }] })])
  hold(PAGE)
  post('news of sw1')
  await env.news()
  await click(button(pane, 'Swarms'))
  await click(req(pane, '[data-swarm-row="sw2"]'))
  await goTab(pane, 'board')
  await env.fireIntervals(1500)
  hold(/^\/swarms\/sw2\?/)
  env.backend.addPost('sw2', { text: 'news of sw2' })
  await env.news()
  assert.deepEqual(shownSeqs(pane), [2, 1])
})

test('a page of an earlier visit draws nothing over a store that went back since', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  hold(PAGE)
  post('lost')
  await env.news()
  await click(button(pane, 'Swarms'))
  const one = env.backend.swarm('sw1')
  one.posts.splice(1)
  one.rev -= 1
  await env.fireIntervals(1500)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await goTab(pane, 'board')
  await env.fireIntervals(1500)
  assert.deepEqual(shownSeqs(pane), [1])
  await first(PAGE).answer()
  assert.deepEqual(shownSeqs(pane), [1])
})

test('a post that came early is not on screen in another Swarm, also one that the pane kept', async () => {
  const { env, pane, post, hold } = await openBoard([swarm(), swarm('sw2', { posts: [{ text: 'of the other' }] })])
  const goTo = async (id) => {
    await click(button(pane, 'Swarms'))
    await click(req(pane, `[data-swarm-row="${id}"]`))
    await goTab(pane, 'board')
  }
  await goTo('sw2')
  await goTo('sw1')
  await env.fireIntervals(1500)
  hold(/^\/swarms\/sw.\?/)
  post('news of sw1')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  await goTo('sw2')
  assert.deepEqual(shownSeqs(pane), [1])
  assert.match(textOf(pane), /of the other/)
  assert.doesNotMatch(textOf(pane), /news of sw1/)
})

test('a post that came early is not on screen in a Swarm of the same id in another profile', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  hold(DETAIL)
  post('of the old profile')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [2, 1])
  env.backend.swarm('sw1').posts.splice(0, 9, { ...env.backend.swarm('sw1').posts[0], text: 'of the new profile' })
  hold(null)
  await act(async () => env.fake.profile.set('other'))
  await first(DETAIL).answer()
  await env.tick()
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await goTab(pane, 'board')
  assert.deepEqual(shownSeqs(pane), [1])
  assert.doesNotMatch(textOf(pane), /old profile/)
})

test('a page on its way draws nothing after a switch of the profile', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  hold(PAGE)
  post('news of the old profile')
  hold(/^\/swarms\//)
  await env.news()
  await act(async () => env.fake.profile.set('other'))
  await settle()
  await first(PAGE).answer()
  assert.doesNotMatch(textOf(pane), /news of the old profile/)
})

test('after a failed read the detail comes first again, alone', async () => {
  const { env, pane, post, held, hold } = await openBoard()
  const { handle } = env.backend
  env.backend.handle = () => { throw new Error('gateway unreachable') }
  await env.news()
  env.backend.handle = handle
  assert.match(textOf(pane), /Not updating since/)
  asked(env)
  hold(LIST)
  post('news')
  await env.news()
  assert.deepEqual(asked(env), ['list'])
  hold(null)
  await held[0].answer()
  assert.deepEqual(shownSeqs(pane), [2, 1])
})

// == The order of the answers ======================================================================

test('a page that comes after the detail changes nothing', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  hold(/^\/swarms\//)
  post('news')
  await env.news()
  await first(DETAIL).answer()
  const before = pane.innerHTML
  await first(PAGE).answer((res) => ({ ...res, messages: [...res.messages, { ...res.messages[0], seq: 3 }] }))
  assert.equal(pane.innerHTML === before, true)
})

test('an older detail takes no early post away, and the next one brings it', async () => {
  const { env, pane, post, held, first, hold } = await openBoard()
  hold(DETAIL)
  post('one')
  await env.fireIntervals(1500)
  post('two')
  await env.news()
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
  await first(DETAIL).answer()
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
  assert.equal(tabCount(pane, 'board'), '2')
  await held[0].answer()
  assert.deepEqual([shownSeqs(pane), tabCount(pane, 'board')], [[3, 2, 1], '3'])
})

test('a store that went back takes an early post away with the next detail', async () => {
  const { env, pane, post, first, hold } = await openBoard()
  hold(DETAIL)
  post('lost')
  await env.news()
  const one = env.backend.swarm('sw1')
  one.posts.splice(1)
  one.rev -= 1
  hold(null)
  await first(DETAIL).fail()
  assert.deepEqual(shownSeqs(pane), [1])
})

// == The number of reads ===========================================================================

test('events while a page is on its way: one page at a time, and one more after it', async () => {
  const { env, pane, post, held, first, hold } = await openBoard()
  hold(PAGE)
  for (let n = 0; n < 5; n += 1) {
    post(`news ${n}`)
    await env.news(3)
  }
  assert.equal(asked(env).filter((kind) => kind === 'page').length, 1)
  hold(/^\/swarms/)
  post('news 5')
  await env.news()
  await first(PAGE).answer()
  assert.equal(asked(env).filter((kind) => kind === 'page').length, 1)
  await first(PAGE).answer()
  assert.equal(held.some(({ path }) => PAGE.test(path)), false)
  assert.deepEqual(shownSeqs(pane), [7, 6, 5, 4, 3, 2, 1])
})

test('the poll asks for no page', async () => {
  const { env, pane, post } = await openBoard()
  post('news')
  await env.fireIntervals(1500)
  assert.deepEqual(asked(env), ['detail', 'list'])
  assert.deepEqual(shownSeqs(pane), [2, 1])
})

/** Plays `steps` on a fresh pane, without the page when `isOld`. Answers what was asked and what was shown. */
async function play(steps, isOld) {
  const board = await openBoard([swarm('sw1', { posts: many(3) })])
  const { env, pane, held, first, hold } = board
  const { handle } = env.backend
  if (isOld) env.backend.handle = (path, opts) => { if (PAGE.test(path)) throw httpError(404, 'not_found', 'No route'); return handle(path, opts) }
  const reads = []
  const shown = []
  const act_ = {
    post: () => board.post(`post ${env.backend.swarm('sw1').posts.length + 1}`, { author: 'impl-1' }),
    event: () => env.news(),
    burst: () => env.news(4),
    poll: () => env.fireIntervals(1500),
    wait: () => env.advance(400),
    page: () => first(PAGE)?.answer(),
    detail: () => first(DETAIL)?.answer(),
    newest: () => held.filter(({ path }) => DETAIL.test(path)).at(-1)?.answer(),
    list: () => first(LIST)?.answer(),
    losePage: () => first(PAGE)?.fail(),
    loseDetail: () => first(DETAIL)?.fail(),
    restore: () => { env.backend.swarm('sw1').posts.splice(2); env.backend.swarm('sw1').rev += 5 },
  }
  hold(/^\/swarms/)
  for (const step of steps) {
    await act_[step]()
    const pages = held.filter(({ path }) => PAGE.test(path)).length
    assert.equal(pages <= 1, true, `${pages} pages at a time`)
    reads.push(env.paths().filter((path) => !PAGE.test(path)))
    env.clearCalls()
    const seqs = shownSeqs(pane)
    assert.equal(seqs.every((seq, i) => seq === seqs.length - i), true, `${step}: ${seqs}`)
    shown.push(seqs.length)
  }
  hold(null)
  while (held.length) await held[0].answer()
  for (let n = 0; n < 2; n += 1) await env.fireIntervals(1500)
  await env.advance(READ_MARK_DELAY_MS)
  reads.push(env.paths().filter((path) => !PAGE.test(path)))
  // How many posts one answer brought is the one thing that may differ, and only in the words for a screen reader.
  for (const el of pane.querySelectorAll('[aria-live="polite"]')) el.textContent = ''
  const html = pane.innerHTML.replace(/_r_[0-9a-z]+_/g, '_r_') // React numbers its ids over all panes of this file
  const end = { html, mark: env.ctx.storage.get(readMarkKey(), null) }
  await teardown()
  for (const one of envs.splice(0)) one.unload()
  return { reads, shown, end }
}

test('a story with events, polls and a burst asks for the same lists and details as without the page', async () => {
  const steps = ['post', 'event', 'page', 'detail', 'list', 'poll', 'detail', 'post', 'event', 'list', 'page', 'wait', 'detail', 'list', 'post', 'burst', 'page', 'page', 'detail', 'detail', 'list', 'event', 'detail', 'page', 'list']
  const [now, old] = [await play(steps, false), await play(steps, true)]
  assert.deepEqual(now.reads, old.reads)
  assert.equal(now.end.html === old.end.html, true)
  assert.equal(now.end.mark, old.end.mark)
  assert.equal(now.shown.some((count, i) => count > old.shown[i]), true)
})

test('any order of answers, late and lost ones too, ends as without the page', async () => {
  const KINDS = ['post', 'post', 'event', 'event', 'event', 'burst', 'poll', 'wait', 'page', 'page', 'page', 'detail', 'detail', 'newest', 'list', 'list', 'losePage', 'loseDetail', 'restore']
  let seed = 818
  const next = (n) => { seed = (seed * 48271) % 2147483647; return seed % n }
  for (let round = 0; round < 12; round += 1) {
    const steps = Array.from({ length: 30 }, () => KINDS[next(KINDS.length)])
    const [now, old] = [await play(steps, false), await play(steps, true)]
    assert.deepEqual(now.reads, old.reads, steps.join(' '))
    assert.equal(now.end.html === old.end.html, true, steps.join(' '))
    assert.equal(now.end.mark, old.end.mark, steps.join(' '))
  }
})
