// Board routing wraps in pure CSS with every recipient shown and zero header-width measurement.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, textOf } from './harness.mjs'
import { cleanupHeader, el, namedRecipients, openBoard, postOf } from './board-header.mjs'

afterEach(cleanupHeader)

function boardSlices() {
  const source = readFileSync(PLUGIN_PATH, 'utf8')
  const start = source.search(/^\/\/ == Board =+$/m)
  assert.equal(start >= 0, true, 'Board section banner exists')
  const rest = source.slice(start + 1)
  const nextRel = rest.search(/^\/\/ == .+ =+$/m)
  const board = nextRel >= 0 ? source.slice(start, start + 1 + nextRel) : source.slice(start)
  const postStart = board.search(/^const Post = React\.memo\(function Post\(/m)
  assert.equal(postStart >= 0, true, 'Post component exists in Board section')
  const postRest = board.slice(postStart)
  const postEnd = postRest.search(/^\}\)$/m)
  assert.equal(postEnd >= 0, true, 'Post component closing line exists')
  return { board, post: postRest.slice(0, postEnd + 2) }
}

test('12-recipient, 8-recipient, 1-recipient, and @all + named posts render every handle in order with no count or button', async () => {
  const named12 = namedRecipients(12)
  const named8 = namedRecipients(8)
  const { pane } = await openBoard([
    { author: 'coordinator', mentions: named12, text: 'sync all twelve' },
    { author: 'coordinator', mentions: named8, text: 'sync live cap' },
    { author: 'coordinator', mentions: ['impl-1'], text: 'single recipient' },
    { author: 'coordinator', mention_all: true, mentions: ['worker-1', 'worker-2', 'verifier'], text: 'broadcast plus named' },
  ])

  const row1 = postOf(pane, 1)
  const routing1 = el(row1, '[data-post-routing]')
  const text1 = textOf(routing1)
  assert.equal(text1, `→ ${named12.map((n) => `@${n}`).join(', ')}`)
  assert.equal(/\b(?:Members?|Membros?)\b/i.test(text1), false)
  assert.equal(absent(row1, '[data-post-routing-toggle]'), true)
  assert.equal(absent(row1, '[data-post-recipients]'), true)
  assert.equal(absent(routing1, 'button'), true)

  const row2 = postOf(pane, 2)
  const routing2 = el(row2, '[data-post-routing]')
  assert.equal(textOf(routing2), `→ ${named8.map((n) => `@${n}`).join(', ')}`)
  assert.equal(absent(routing2, 'button'), true)

  const row3 = postOf(pane, 3)
  const routing3 = el(row3, '[data-post-routing]')
  assert.equal(textOf(routing3), '→ @impl-1')
  assert.equal(absent(routing3, 'button'), true)

  const row4 = postOf(pane, 4)
  const routing4 = el(row4, '[data-post-routing]')
  assert.equal(textOf(routing4), '→ @worker-1, @worker-2, @verifier, @all')
  assert.equal(absent(routing4, 'button'), true)
})

test('post head style contract lets author and routing wrap, and keeps the stamp whole on one line, below only when the name has under 5rem', async () => {
  const { pane } = await openBoard([
    { author: 'long-handle-reviewer-024', mentions: namedRecipients(12), text: 'style contract check' },
  ])

  const row = postOf(pane, 1)
  const head = el(row, '[data-post-head]')
  const who = el(head, '[data-post-who]')
  const author = el(who, '[data-post-author]')
  const routing = el(who, '[data-post-routing]')
  const stamp = el(head, '[data-post-stamp]')

  assert.equal(who.contains(stamp), false)

  assert.equal(head.style.display, 'flex')
  assert.equal(head.style.flexWrap, 'wrap')
  assert.equal(who.style.flexGrow, '1')
  assert.equal(who.style.flexBasis, '5rem')

  assert.equal(who.style.display, 'flex')
  assert.equal(who.style.flexWrap, 'wrap')
  assert.equal(['0', '0px'].includes(who.style.minWidth), true)

  assert.notEqual(author.style.overflow, 'hidden')
  assert.notEqual(author.style.textOverflow, 'ellipsis')
  assert.notEqual(author.style.whiteSpace, 'nowrap')
  assert.equal(['break-word', 'anywhere'].includes(author.style.overflowWrap), true)
  assert.equal(author.style.maxWidth, '100%')

  assert.notEqual(routing.style.whiteSpace, 'nowrap')
  assert.notEqual(routing.style.overflow, 'hidden')
  assert.equal(['break-word', 'anywhere'].includes(routing.style.overflowWrap), true)
  assert.equal(['0', '0px'].includes(routing.style.minWidth), true)

  assert.equal(stamp.style.flexShrink === '0' || ['none', '0 0 auto'].includes(stamp.style.flex), true)
  assert.equal(stamp.style.whiteSpace, 'nowrap')
})

test('Board section and Post component perform zero header-width measurement or routing collapse', () => {
  const { board, post } = boardSlices()
  for (const token of ['fitPostHead', 'routingCollapsed', 'clockHidden', 'data-post-routing-toggle', 'data-post-recipients']) {
    assert.equal(board.includes(token), false, `Board section must not contain ${token}`)
  }
  for (const prop of ['clientWidth', 'scrollWidth', 'offsetWidth', 'getBoundingClientRect']) {
    assert.equal(new RegExp(`\\b${prop}\\b`).test(post), false, `Post component must not read ${prop}`)
  }
})

// Every rectangle or width the Board reads, by exact line. The Board measures only the feed: its
// width (post folding) and the vertical place of posts in it (the reading position, a post's height
// after it unfolds). None of these is a recipient or header width; a new read anywhere in the section,
// a header helper included, adds a line and fails, whether it calls the rectangle, reads a width
// property or destructures one.
const BOARD_MEASUREMENTS = [
  // reading position: vertical place of one post, or of the first visible post
  'top: node.getBoundingClientRect().top - el.getBoundingClientRect().top,',
  'const feedTop = el.getBoundingClientRect().top',
  'const rect = node.getBoundingClientRect()',
  // the reading post is put back: its height and its distance from the top of the feed
  'const rect = node.getBoundingClientRect()',
  'const delta = rect.top - el.getBoundingClientRect().top - (top - moving)',
  // feed width for folding
  'const width = el.clientWidth || entries?.[0]?.contentRect?.width || el.getBoundingClientRect?.().width || 0',
  // height of a post that unfolded
  'const rectHeight = node.getBoundingClientRect().height',
]

const MEASURE =
  /\b(?:getBoundingClientRect|getClientRects|clientWidth|scrollWidth|offsetWidth|offsetLeft|contentRect|inlineSize)\b|\.(?:width|left|right|x)\b|\{[^}]*\b(?:width|left|right|x)\b[^}]*\}\s*=/

/** Every code line of the Board section that reads a rectangle or a width. */
function boardMeasurements(board) {
  return board
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('//') && !line.startsWith('*') && MEASURE.test(line))
}

test('the whole Board section reads no rectangle or width outside the listed feed measurements', () => {
  assert.deepEqual(boardMeasurements(boardSlices().board), BOARD_MEASUREMENTS)
})

test('a rectangle or width read added to a Board helper fails the guard, destructured or not', () => {
  const { board } = boardSlices()
  const anchorLine = '    const rect = node.getBoundingClientRect()\n'
  assert.equal(board.includes(anchorLine), true, 'the reading-anchor helper line exists')
  for (const added of [
    'const {width} = node.getBoundingClientRect()',
    'const { width: w } = rect',
    'const { left, right } = node.getBoundingClientRect()',
    'const box = node.getBoundingClientRect()',
    'const w = node.clientWidth',
    'const w = node.offsetWidth',
    'const w = node.scrollWidth',
    'const w = rect.width',
  ]) {
    const mutated = board.replace(anchorLine, `    ${added}\n${anchorLine}`)
    assert.notDeepEqual(boardMeasurements(mutated), BOARD_MEASUREMENTS, `guard misses: ${added}`)
  }
})
