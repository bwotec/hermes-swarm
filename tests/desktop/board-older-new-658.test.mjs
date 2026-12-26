// New posts that lie before the loaded ones: what the Board says about them, the way to the first one, and the visit mark
// that waits until it was on the screen. Never pass a DOM node to an assert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, click, fakeFeedLayout, openPane, readMarkKey, scrollFeed, setup, textOf, type } from './harness.mjs'
import {
  READ_MARK_DELAY_MS,
  activeInfo,
  assertLanded,
  assertNotice,
  beforeSeqs,
  holdMessages,
  httpErr,
  jumpNotice,
  makePosts,
  messagesCalls,
  openBoard,
  openSwarm,
  req,
  teardown,
} from './seq-jump.mjs'

afterEach(teardown)

const LAYOUT = { clientHeight: 300, postHeight: 100 }
const DWELL = 2 * READ_MARK_DELAY_MS
const OLDER = '[data-board-older-new]'
const GO = '[data-board-first-new]'

const feedOf = (pane) => req(pane, '[data-board-feed]')
const markOf = (env) => env.ctx.storage.get(readMarkKey(), null)
/** The post that the divider names as the first new one. */
const dividerAt = (pane) => {
  const seq = pane.querySelector('[data-unread-divider]')?.previousElementSibling?.getAttribute('data-seq')
  return seq ? Number(seq) : null
}
const OLDER_WORDS = 'More new posts come before these. Go to the first new post'
const olderWords = (pane) => (absent(pane, OLDER) ? null : textOf(req(pane, OLDER)))
const offsetOf = (pane, seq) => {
  const post = pane.querySelector(`[data-board-feed] [data-seq="${seq}"]`)
  return post ? post.getBoundingClientRect().top - feedOf(pane).getBoundingClientRect().top : null
}

/** The Board of a Swarm with `count` posts, of which the reader saw the first `mark`. The pane loads the last 200. */
async function visit(mark, { count = 230, posts = makePosts(count), ...options } = {}) {
  const { env, pane } = await openSwarm({ posts }, { layout: LAYOUT, ...options })
  if (mark !== null) env.ctx.storage.set(readMarkKey(), mark)
  await click(req(pane, '[data-tab="board"]'))
  return { env, pane }
}

test('the divider stands only where the new posts are known to start; before that the Board says that more come', async () => {
  for (const [name, mark, divider, older] of [
    ['a first visit', null, null, null],
    ['the first new post is not loaded', 10, null, OLDER_WORDS],
    ['the last post that is not loaded is the first new one', 29, null, OLDER_WORDS],
    ['the post before the oldest loaded one is read', 30, 31, null],
    ['the first new post is far inside the loaded ones', 180, 181, null],
    ['nothing is new', 230, null, null],
  ]) {
    const { env, pane } = await visit(mark)
    assert.deepEqual([dividerAt(pane), olderWords(pane)], [divider, older], name)
    assert.equal(messagesCalls(env).length, 0, `${name}: nothing is loaded to say it`)
    await teardown()
  }
})

test('a Board that is loaded to its start shows the divider at the first new post', async () => {
  const { pane } = await visit(3, { count: 40 })
  assert.deepEqual([dividerAt(pane), olderWords(pane)], [4, null])
})

test('the line about older new posts speaks Portuguese, and gives no number', async () => {
  const { pane } = await visit(10, { language: 'pt-BR' })
  assert.equal(olderWords(pane), 'Há mais posts novos antes destes. Ir para o primeiro post novo')
})

test('one click goes to the first new post, and the mark waits until that post was on the screen', async () => {
  const { env, pane } = await visit(10)
  await env.advance(DWELL)
  assert.equal(markOf(env), 10, 'the newest post was on the screen, the first new one was not')

  const pages = holdMessages(env)
  await click(req(pane, GO))
  assert.deepEqual([pages.seqs(), olderWords(pane)], [[31], 'Loading earlier posts… Go to the first new post'])
  assert.equal(absent(pane, '[data-board-resume]'), false, 'Resume ends the jump on its way')
  await pages.releaseAll()
  assertLanded(pane, 11)
  assert.deepEqual([dividerAt(pane), olderWords(pane)], [11, null], 'now the place is known')
  await env.advance(DWELL)
  assert.equal(markOf(env), 10, 'the jump itself marks nothing')

  await click(req(pane, '[data-board-resume]'))
  await env.advance(DWELL)
  assert.equal(markOf(env), 230, 'back at the newest post the mark moves')
  await click(req(pane, '[data-tab="overview"]'))
  await click(req(pane, '[data-tab="board"]'))
  assert.deepEqual([dividerAt(pane), olderWords(pane)], [null, null], 'the next visit has nothing new')
})

test('older posts that were loaded without being shown leave the mark where it is', async () => {
  const { env, pane } = await visit(10)
  const search = req(pane, '[data-board-search]')
  await type(search, 'post 11')
  await env.advance(DWELL)
  await type(search, '')
  assert.deepEqual([dividerAt(pane), olderWords(pane), beforeSeqs(env)], [null, OLDER_WORDS, [31]], 'loaded, but not among the mounted posts')
  await env.advance(DWELL)
  assert.equal(markOf(env), 10, 'the search found it, the reader of the Board did not see it')
  await click(req(pane, '[data-tab="overview"]'))
  await click(req(pane, '[data-tab="board"]'))
  await env.advance(DWELL)
  assert.equal(markOf(env), 10, 'nor does a change of tab mark it')
})

test('a reader who scrolls to the first new post has seen it, also after a change of tab', async () => {
  const { env, pane } = await visit(25)
  await env.advance(DWELL)
  await scrollFeed(pane, 19_800)
  await click(req(pane, '[data-board-earlier] button'))
  assert.deepEqual([dividerAt(pane), olderWords(pane)], [26, OLDER_WORDS], 'the place is known, and the reader was not there')
  await click(req(pane, '[data-jump-latest]'))
  await env.advance(DWELL)
  assert.equal(markOf(env), 25, 'loaded, and not on the screen yet')

  await scrollFeed(pane, 19_800)
  await click(req(pane, '[data-board-earlier] button'))
  assert.equal(offsetOf(pane, 26) >= 300, true, 'post 26 is under the feed')
  assert.equal(olderWords(pane), OLDER_WORDS)
  await scrollFeed(pane, feedOf(pane).scrollTop + offsetOf(pane, 26) - 290)
  assert.deepEqual([offsetOf(pane, 26), olderWords(pane)], [290, null], 'its first line is in view')
  await scrollFeed(pane, 15_000)
  await click(req(pane, '[data-tab="overview"]'))
  await click(req(pane, '[data-tab="board"]'))
  await click(req(pane, '[data-jump-latest]'))
  await env.advance(DWELL)
  assert.equal(markOf(env), 230)
})

test('a jump to a post before the first new one, which stays above the screen, does not count as seen', async () => {
  const posts = makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null))
  const { env, pane } = await visit(25, { posts })
  await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
  assertLanded(pane, 3)
  assert.deepEqual([offsetOf(pane, 26) < -100, olderWords(pane)], [true, OLDER_WORDS])
  await click(req(pane, '[data-board-resume]'))
  await env.advance(DWELL)
  assert.equal(markOf(env), 25)
})

test('a first new post that only a search or a filter shows does not count as seen', async () => {
  const posts = makePosts(230, (seq) => (seq === 11 ? { author: 'impl-1', text: 'the rare word' } : { author: 'coordinator' }))
  for (const [name, show, clear] of [
    ['a search', (pane) => type(req(pane, '[data-board-search]'), 'rare'), (pane) => type(req(pane, '[data-board-search]'), '')],
    ['a filter', async (pane) => {
      await click(req(pane, '[data-board-earlier] button'))
      await click(req(pane, '[data-jump-latest], [data-board-resume]'))
      await click(req(pane, '[data-board-filter-toggle]'))
      await click(req(pane, '[data-member-chip="impl-1"]'))
    }, (pane) => click(req(pane, '[data-board-scope-clear]'))],
  ]) {
    const { env, pane } = await visit(10, { posts })
    if (name === 'a filter') await scrollFeed(pane, 19_800)
    await show(pane)
    const shown = [...feedOf(pane).querySelectorAll('article[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
    assert.deepEqual([shown, offsetOf(pane, 11) < 300], [[11], true], `${name}: only the first new post is on the screen`)
    await env.advance(DWELL)
    await clear(pane)
    assert.deepEqual([olderWords(pane), dividerAt(pane)], [OLDER_WORDS, null], `${name}: the line and its button are back`)
    await env.advance(DWELL)
    assert.equal(markOf(env), 10, `${name}: the posts around it were not shown`)
    await click(req(pane, GO))
    assertLanded(pane, 11, name)
    assert.equal(olderWords(pane), null, `${name}: now it was`)
    await teardown()
  }
})

test('a first new post that is still on the screen when the search is gone counts then', async () => {
  const posts = makePosts(230, (seq) => (seq >= 11 && seq <= 40 ? { text: `rare ${seq}` } : null))
  const { env, pane } = await visit(25, { posts })
  const search = req(pane, '[data-board-search]')
  await type(search, 'rare')
  await scrollFeed(pane, 1400)
  assert.equal(offsetOf(pane, 26), 0, 'the reader is at post 26')
  await type(search, '')
  assert.deepEqual([offsetOf(pane, 26), olderWords(pane), markOf(env)], [0, null, 25])
  await click(req(pane, '[data-jump-latest], [data-board-resume]'))
  await env.advance(DWELL)
  assert.equal(markOf(env), 230)
})

test('a jump out of a search to the first new post shows it in the whole Board, and that counts', async () => {
  const posts = makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'rare, see #11' } : null))
  const { pane } = await visit(10, { posts })
  await type(req(pane, '[data-board-search]'), 'rare')
  await click(req(pane, '[data-seq="230"] [data-seq-ref="11"]'))
  assertLanded(pane, 11)
  assert.deepEqual([req(pane, '[data-board-search]').value, olderWords(pane), dividerAt(pane)], ['', null, 11])
})

test('with a filter the Board says nothing about all posts, and loads nothing for it', async () => {
  const { env, pane } = await visit(10)
  await click(req(pane, '[data-board-filter-toggle]'))
  await click(req(pane, '[data-board-list="muted"]'))
  await click(req(pane, '[data-member-chip="impl-1"]'))
  assert.deepEqual([dividerAt(pane), olderWords(pane), messagesCalls(env).length], [null, null, 0], 'a mute')
  await click(req(pane, '[data-board-scope-clear]'))
  assert.equal(absent(pane, OLDER), false, 'without it the line is back')

  const pages = holdMessages(env)
  await type(req(pane, '[data-board-search]'), 'post')
  assert.deepEqual([dividerAt(pane), olderWords(pane)], [null, null], 'a search, which loads the older posts by itself')
  await pages.releaseAll()
})

test('a jump to the first new post that fails keeps the place and the mark, and can be tried again', async () => {
  const { env, pane } = await visit(10)
  await scrollFeed(pane, 530)
  assert.equal(offsetOf(pane, 225), -30)
  const pages = holdMessages(env)
  req(pane, GO).focus()
  await click(req(pane, GO))
  await pages.rejectAll(httpErr(500))
  assertNotice(pane, 'Could not load post #11.', 'Retry')
  assert.deepEqual([olderWords(pane), activeInfo(pane).jumpAction], [null, true], 'one way to try again, and it has the focus')
  await env.advance(DWELL)
  assert.deepEqual([offsetOf(pane, 225), markOf(env), dividerAt(pane)], [-30, 10, null], 'the place and the mark stay')

  await click(req(pane, '[data-board-jump-action]'))
  await pages.releaseAll()
  assertLanded(pane, 11)
  assert.equal(jumpNotice(pane).present, false)
})

test('Resume ends the jump on its way, and the line stays for another try', async () => {
  const { env, pane } = await visit(10)
  const pages = holdMessages(env)
  await click(req(pane, GO))
  await click(req(pane, '[data-board-resume]'))
  await pages.releaseAll()
  await env.advance(DWELL)
  assert.deepEqual([feedOf(pane).scrollTop, markOf(env), absent(pane, OLDER)], [0, 10, false])
})

/** The Board of `Title sw1` with the mark at `mark`, opened from its chat; `chat` goes to the chat of a Swarm. */
async function followed(mark, count) {
  const swarms = ['sw1', 'sw2'].map((id) => ({ id, title: `Title ${id}`, lead_session_id: `lead-${id}`, posts: makePosts(id === 'sw1' ? count : 2) }))
  const env = await setup({ swarms })
  fakeFeedLayout(LAYOUT)
  const pane = await openPane(env)
  env.ctx.storage.set(readMarkKey(), mark)
  const chat = async (id) => {
    await act(async () => env.fake.focusChat(`lead-${id}`))
    await env.advance(0)
  }
  await chat('sw1')
  await click(req(pane, '[data-tab="board"]'))
  return { env, pane, chat }
}
/** Holds the reads of sw1 until the returned function runs. */
function holdSwarm(env) {
  const handle = env.backend.handle.bind(env.backend)
  const waiting = []
  env.backend.handle = (path, opts) =>
    path.split('?')[0] === '/swarms/sw1' ? new Promise((resolve) => waiting.push(() => resolve(handle(path, opts)))) : handle(path, opts)
  return async () => {
    env.backend.handle = handle
    await act(async () => { for (const go of waiting.splice(0)) go() })
    await env.tick()
  }
}

test('kept posts of an earlier visit move no mark, also when the first new one is among them', async () => {
  for (const [mark, older, after] of [[10, OLDER_WORDS, 10], [50, null, 230]]) {
    const { env, pane, chat } = await followed(mark, 230)
    await chat('sw2')
    const answer = holdSwarm(env)
    await chat('sw1')
    assert.equal(olderWords(pane), older, `mark ${mark}`)
    await env.advance(DWELL)
    assert.equal(markOf(env), mark, `mark ${mark}: nothing confirmed the kept posts yet`)
    await answer()
    await env.advance(DWELL)
    assert.deepEqual([olderWords(pane), markOf(env)], [older, after], `mark ${mark}: after the fresh read`)
    await teardown()
  }
})

test('a Swarm that comes back more than a window behind says that more new posts come, and keeps the mark', async () => {
  const { env, pane, chat } = await followed(3, 3)
  await chat('sw2')
  env.backend.addPosts('sw1', 250, 'impl-1')
  await env.tick() // the list says how far the kept posts are behind, so the pane reads the newest 200 only
  const answer = holdSwarm(env)
  await chat('sw1')
  assert.deepEqual([olderWords(pane), dividerAt(pane)], [null, null], 'the kept posts are all read')
  await answer()
  assert.deepEqual([olderWords(pane), dividerAt(pane)], [OLDER_WORDS, null], 'the fresh read has posts 54 to 253')
  await env.advance(DWELL)
  assert.equal(markOf(env), 3)
  await click(req(pane, GO))
  await env.tick()
  assertLanded(pane, 4)
  assert.deepEqual([olderWords(pane), dividerAt(pane)], [null, 4])
})

test('a jump to another post that is missing leaves the way to the first new post', async () => {
  const posts = makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #900', refs: [900] } : null))
  const { pane } = await visit(10, { posts })
  await click(req(pane, '[data-seq="230"] [data-seq-ref="900"]'))
  assertNotice(pane, 'Post #900 is not on this Board.')
  assert.equal(absent(pane, OLDER), false)
})
