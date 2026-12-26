// The floating Latest button never covers the oldest post: while it shows, the feed keeps a clear strip at its end
// built from the button's own height and bottom offset; at the newest post there is neither button nor strip.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, fakeFeedLayout, member, openPane, scrollFeed, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ROSTER = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const makePosts = (n) => Array.from({ length: n }, (_, i) => ({ author: i % 2 === 0 ? 'coordinator' : 'impl-1', text: `post ${i + 1}` }))
const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing ${sel}`)
  return el
}

/** A CSS length from an inline style, in px (1rem = 16px); an unset or unparsable value reads as 0. */
function lengthPx(raw) {
  const text = String(raw ?? '').trim()
  const value = parseFloat(text)
  if (!Number.isFinite(value)) return 0
  return text.endsWith('rem') ? value * 16 : value
}

/** The feed's end clearance and what the shown Latest button needs, both read from the rendered inline styles. */
function clearance(pane) {
  const feed = req(pane, '[data-board-feed]')
  const latest = pane.querySelector('[data-jump-latest]')
  return {
    shown: latest !== null,
    feedEnd: lengthPx(feed.style.paddingBottom),
    buttonHeight: latest ? lengthPx(latest.style.height) : 0,
    buttonBottom: latest ? lengthPx(latest.style.bottom) : 0,
  }
}

async function openBoard(posts, layout = {}) {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100, ...layout })
  const env = await setup({ language: 'en', swarms: [{ id: 'sw1', title: 'Ship', members: ROSTER, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, '[data-tab="board"]'))
  return { env, pane, feed: req(pane, '[data-board-feed]') }
}

test('away from the newest post, the feed end clears the Latest button height plus its bottom offset', async () => {
  const { pane, feed } = await openBoard(makePosts(10))
  await scrollFeed(pane, feed.scrollHeight - feed.clientHeight)
  const c = clearance(pane)
  assert.deepEqual(
    { shown: c.shown, sized: c.buttonHeight > 0, offset: c.buttonBottom > 0, clears: c.feedEnd >= c.buttonHeight + c.buttonBottom },
    { shown: true, sized: true, offset: true, clears: true },
    `feed end ${c.feedEnd}px against button ${c.buttonHeight}px + offset ${c.buttonBottom}px`,
  )
})

test('at the newest post with no newer posts there is no Latest button and no end clearance', async () => {
  const { pane, feed } = await openBoard(makePosts(10))
  await scrollFeed(pane, 120)
  await scrollFeed(pane, 0)
  assert.deepEqual(
    { top: feed.scrollTop, shown: !!pane.querySelector('[data-jump-latest]'), paddingBottom: feed.style.paddingBottom, padding: feed.style.padding },
    { top: 0, shown: false, paddingBottom: '', padding: '' },
  )
})

test('showing or hiding the Latest button keeps scrollTop where the reader left it', async () => {
  const { pane, feed } = await openBoard(makePosts(10))
  const seen = []
  for (const top of [120, 700, 81, 80, 0, 300]) {
    await scrollFeed(pane, top)
    seen.push([feed.scrollTop, !!pane.querySelector('[data-jump-latest]')])
  }
  assert.deepEqual(seen, [
    [120, true],
    [700, true],
    [81, true],
    [80, false],
    [0, false],
    [300, true],
  ])
})

test('the earlier-history row keeps its place as the last row of the feed and its text while the Latest button shows', async () => {
  const { pane, feed } = await openBoard(makePosts(550), { fast: true })
  const row = () => {
    const earlier = req(pane, '[data-board-earlier]')
    return {
      last: feed.lastElementChild?.hasAttribute('data-board-earlier') === true,
      state: earlier.getAttribute('data-state'),
      action: textOf(earlier.querySelector('button')),
      count: textOf(earlier.querySelector('[data-board-earlier-count]')),
    }
  }
  const atNewest = row()
  await scrollFeed(pane, feed.scrollHeight - feed.clientHeight)
  const c = clearance(pane)
  assert.deepEqual(
    { ...row(), shown: c.shown, clears: c.feedEnd >= c.buttonHeight + c.buttonBottom },
    { ...atNewest, shown: true, clears: true },
  )
  assert.deepEqual(atNewest, { last: true, state: 'idle', action: 'Load earlier · up to 100 posts', count: '' })

  // Two chunks back, then Latest: the row now also counts the hidden posts; at the oldest shown post it stays last.
  await click(button(pane, 'Load earlier'))
  await click(button(pane, 'Load earlier'))
  await click(req(pane, '[data-jump-latest]'))
  await scrollFeed(pane, feed.scrollHeight - feed.clientHeight)
  const counted = clearance(pane)
  assert.deepEqual(
    { ...row(), shown: counted.shown, clears: counted.feedEnd >= counted.buttonHeight + counted.buttonBottom },
    { last: true, state: 'idle', action: 'Load earlier · 100 posts, at least 100 stay older', count: 'at least 100 stay older', shown: true, clears: true },
  )
})
