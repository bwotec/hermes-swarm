// Board post article names, machine-readable <time> stamps, and filter aria-controls.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, click, textOf } from './harness.mjs'
import { cleanupHeader, el, openBoard, postOf } from './board-header.mjs'

afterEach(cleanupHeader)

const { formatClock, formatTime } = await import(new URL(`file://${PLUGIN_PATH}`).href)

test('article aria-label names Board posts in en and pt-BR, including system posts and empty or missing authors', async () => {
  const { pane } = await openBoard(
    [
      { author: 'coordinator', text: 'plan ready' },
      { author: 'impl-1', text: 'working' },
      { author: '', text: 'empty author' },
      { author: 'impl-1', text: 'missing author' },
      { author: 'system', kind: 'system', text: 'Swarm opened' },
    ],
    {
      mutatePosts: (posts) => {
        posts[3].author = null
      },
    },
  )

  for (const [seq, expected] of [
    [1, 'Post #1 by @coordinator'],
    [2, 'Post #2 by @impl-1'],
    [3, 'Post #3'],
    [4, 'Post #4'],
    [5, 'Post #5 by @system'],
  ]) {
    const article = postOf(pane, seq)
    assert.equal(article.tagName, 'ARTICLE')
    assert.equal(article.getAttribute('aria-label'), expected)
  }

  await cleanupHeader()

  const { pane: ptPane } = await openBoard(
    [
      { author: 'coordinator', text: 'plano pronto' },
      { author: '', text: 'sem autor' },
      { author: 'impl-1', text: 'autor ausente' },
      { author: 'system', kind: 'system', text: 'Swarm aberto' },
    ],
    {
      language: 'pt-BR',
      mutatePosts: (posts) => {
        posts[2].author = undefined
      },
    },
  )

  for (const [seq, expected] of [
    [1, 'Post #1 de @coordinator'],
    [2, 'Post #2'],
    [3, 'Post #3'],
    [4, 'Post #4 de @system'],
  ]) {
    const article = postOf(ptPane, seq)
    assert.equal(article.tagName, 'ARTICLE')
    assert.equal(article.getAttribute('aria-label'), expected)
  }
})

test('post author carries its printed text as title, and no title when the author is empty or missing', async () => {
  const { pane } = await openBoard(
    [
      { author: 'impl-1', text: 'short author' },
      { author: 'workroom-watchdog-member', text: 'long author' },
      { author: '', text: 'empty author' },
      { author: 'impl-1', text: 'missing author' },
    ],
    {
      mutatePosts: (posts) => {
        posts[3].author = null
      },
    },
  )

  for (const [seq, expected] of [
    [1, '@impl-1'],
    [2, '@workroom-watchdog-member'],
  ]) {
    const author = el(postOf(pane, seq), '[data-post-author]')
    assert.equal(author.textContent, expected)
    assert.equal(author.getAttribute('title'), expected)
  }

  for (const seq of [3, 4]) {
    assert.equal(el(postOf(pane, seq), '[data-post-author]').hasAttribute('title'), false)
  }
})

test('post stamp renders <time> with ISO dateTime and clock text, and bare #seq for invalid or out-of-range dates', async () => {
  const validTs = 1_800_000_001
  const { pane } = await openBoard(
    [
      { author: 'impl-1', text: 'valid time' },
      { author: 'impl-1', text: 'out-of-range time' },
      { author: 'impl-1', text: 'null time' },
    ],
    {
      mutatePosts: (posts) => {
        posts[0].created_at = validTs
        posts[1].created_at = 1e13
        posts[2].created_at = null
      },
    },
  )

  const stamp1 = el(postOf(pane, 1), '[data-post-stamp]')
  const expectedClock = formatClock(validTs, 'en')
  const expectedTitle = formatTime(validTs, 'en')
  const clockSpan = el(stamp1, '[data-post-clock]')
  const timeEl = el(clockSpan, 'time')
  assert.equal(clockSpan.textContent, ` · ${expectedClock}`)
  assert.equal(timeEl.getAttribute('datetime'), new Date(validTs * 1000).toISOString())
  assert.equal(textOf(timeEl), expectedClock)
  assert.equal(textOf(stamp1), `#1 · ${expectedClock}`)
  assert.equal(stamp1.getAttribute('title'), expectedTitle)

  for (const seq of [2, 3]) {
    const stamp = el(postOf(pane, seq), '[data-post-stamp]')
    assert.equal(absent(stamp, '[data-post-clock]'), true)
    assert.equal(absent(stamp, 'time'), true)
    assert.equal(stamp.getAttribute('title'), null)
    assert.equal(textOf(stamp), `#${seq}`)
  }
})

test('filter toggle exposes aria-controls matching [data-board-filter-panel] id only while open', async () => {
  const { pane } = await openBoard([{ author: 'coordinator', text: 'hello Board' }])
  const toggle = el(pane, '[data-board-filter-toggle]')

  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(toggle.getAttribute('aria-controls'), null)
  assert.equal(absent(pane, '[data-board-filter-panel]'), true)

  await click(toggle)

  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  const controlsId = toggle.getAttribute('aria-controls')
  assert.equal(typeof controlsId === 'string' && controlsId.length > 0, true)
  const panel = el(pane, '[data-board-filter-panel]')
  assert.equal(panel.id, controlsId)
  assert.equal(document.getElementById(controlsId) === panel, true)

  await click(toggle)

  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(toggle.getAttribute('aria-controls'), null)
  assert.equal(absent(pane, '[data-board-filter-panel]'), true)
  assert.equal(document.getElementById(controlsId) === null, true)
})
