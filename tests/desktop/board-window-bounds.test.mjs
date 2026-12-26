// Bounded <= 200 mounted Board rows on a 2,000-post Board, 1-row arrival renders, jump, chips, search.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, fakeFeedLayout, member, openPane, scrollFeed, setup, textOf, type } from './harness.mjs'
import { clearScopeByChip, setScopeFrom } from './board-scope.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const bottom = (feed) => feed.scrollHeight - feed.clientHeight
const pill = (pane) => textOf(el(pane, '[data-jump-latest]'))
const isContiguous = (seqs) => [...seqs].sort((a, b) => a - b).every((s, i, list) => i === 0 || s === list[i - 1] + 1)
const offsetInFeed = (pane, seq) =>
  el(pane, `[data-seq="${seq}"]`).getBoundingClientRect().top - el(pane, '[data-board-feed]').getBoundingClientRect().top

function twoThousandPosts() {
  return Array.from({ length: 2000 }, (_, i) => {
    const seq = i + 1
    if (seq === 12) return { author: 'verifier', text: 'ancient needle twelve' }
    if (seq === 1850) return { author: 'verifier', text: 'recent check' }
    if (seq === 2000) return { author: 'coordinator', text: 'see #500' }
    return seq % 2 === 1 ? { author: 'coordinator', text: `note ${seq}` } : { author: 'impl-1', text: `step ${seq}` }
  })
}

async function openBoard(posts, layout = null) {
  if (layout) fakeFeedLayout(layout)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane, feed: el(pane, '[data-board-feed]') }
}

/** Count `formatTime` calls via the shared `Intl.DateTimeFormat` formatter (as in transcript-v1.test.mjs). */
function spyFormatTime() {
  const proto = Intl.DateTimeFormat.prototype
  const origDesc = Object.getOwnPropertyDescriptor(proto, 'format')
  const isStamp = new WeakMap()
  let calls = 0
  Object.defineProperty(proto, 'format', {
    configurable: true,
    get() {
      const bound = origDesc.get.call(this)
      if (!isStamp.has(this)) isStamp.set(this, Boolean(this.resolvedOptions?.().dateStyle))
      const stamp = isStamp.get(this)
      return (...args) => { if (stamp) calls += 1; return bound(...args) }
    },
  })
  return { count: () => calls, reset: () => { calls = 0 }, restore: () => Object.defineProperty(proto, 'format', origDesc) }
}

test('2,000-post Board stays at <= 200 rows across open, full history, Load earlier, arrival, jump, chips, and search', async () => {
  const { env, pane } = await openBoard(twoThousandPosts())
  let seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 2000, 1801])

  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 2000, 1801])
  assert.match(textOf(el(pane, '[data-member-chip="coordinator"]')), /coordinator\s+1001/)
  assert.match(textOf(el(pane, '[data-member-chip="impl-1"]')), /impl-1\s+997/)
  assert.match(textOf(el(pane, '[data-member-chip="verifier"]')), /verifier\s+2/)

  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), messagesCalls(env).length], [200, 1900, 1701, 0])
  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), messagesCalls(env).length], [200, 1800, 1601, 0])

  await click(el(pane, '[data-jump-latest]'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 2000, 1801])

  env.backend.addPost('sw1', { author: 'impl-1', text: 'live 2001 see #500' })
  await env.tick()
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 2001, 1802])

  await click(button(el(pane, '[data-seq="2001"]'), '#500'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, isContiguous(seqs), seqs[0] > 500, seqs.at(-1) < 500], [200, true, true, true])
  assert.equal(el(pane, '[data-seq="500"]').getAttribute('data-focused'), 'true')

  const search = el(pane, '[data-board-search]')
  await type(search, 'ancient needle twelve')
  assert.deepEqual(shownSeqs(pane), [12])
  await type(search, '')
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs.includes(500)], [200, true], 'clearing the search returns to the reading post')
})

test('2,000-post Board renders only 1 row per arrival with Follow at end and slightly above it', async () => {
  const { env, pane, feed } = await openBoard(twoThousandPosts())
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))

  const spy = spyFormatTime()
  try {
    spy.reset()
    env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival at end' })
    await env.tick()
    assert.equal(spy.count(), 1, 'arrival at end renders only the 1 new row')
    let seqs = shownSeqs(pane)
    assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 2001, 1802])

    fakeFeedLayout({ clientHeight: 300, postHeight: 100, fast: true })
    await scrollFeed(pane, 0)
    spy.reset()
    env.backend.addPost('sw1', { author: 'impl-1', text: 'arrival pinned at end' })
    await env.tick()
    seqs = shownSeqs(pane)
    assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), feed.scrollTop], [200, 2002, 1803, 0])
    assert.equal(spy.count(), 1, 'pinned arrival renders only the 1 new row')

    await env.tick()
    assert.equal(spy.count(), 1, 'unchanged poll renders 0 rows')

    await scrollFeed(pane, feed.scrollTop + offsetInFeed(pane, 1995) - 20)
    assert.equal(offsetInFeed(pane, 1995), 20)
    spy.reset()
    env.backend.addPost('sw1', { author: 'verifier', text: 'arrival while slightly above end' })
    await env.tick()
    seqs = shownSeqs(pane)
    assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 2003, 1804])
    assert.deepEqual([offsetInFeed(pane, 1995), pill(pane)], [20, 'Latest · 1 new'])
    assert.equal(spy.count(), 1, 'arrival slightly above end renders only the 1 new row')
  } finally {
    spy.restore()
  }
})

test('filtered window holds at most 200 matching posts and ends at newest after filter change or Follow on', async () => {
  const posts = Array.from({ length: 350 }, (_, i) => ({ author: (i + 1) % 7 === 0 ? 'verifier' : 'impl-1', text: `post ${i + 1}` }))
  const implSeqs = posts.map((_, i) => i + 1).filter((seq) => seq % 7 !== 0)
  const { pane } = await openBoard(posts)
  await click(el(pane, '[data-board-filter-toggle]'))

  await setScopeFrom(pane, 'impl-1')
  assert.deepEqual(shownSeqs(pane), implSeqs.slice(-200).reverse())

  await click(button(pane, 'Load earlier'))
  assert.deepEqual(shownSeqs(pane), implSeqs.slice(0, 200).reverse())

  await click(el(pane, '[data-board-follow]'))
  await click(el(pane, '[data-board-follow]'))
  assert.deepEqual(shownSeqs(pane), implSeqs.slice(-200).reverse())
  assert.equal(absent(pane, '[data-jump-latest]'), true)

  await clearScopeByChip(pane, 'impl-1')
  const seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 350, 151])
})
