// A long author name continues on the next line of the post header, in the Board and in the Replay caption,
// so nobody needs a mouse hover to read it. jsdom has no layout: this pins the rules that make the name wrap.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { click, member, textOf, type } from './harness.mjs'
import { cleanupHeader, el, openBoard, postOf } from './board-header.mjs'

afterEach(cleanupHeader)

const HYPHENS = 'auditor-pagamentos-e-nfe'
const ONE_WORD = 'auditordepagamentosenfes' // 24 characters, the longest allowed, with no place to break
const NO_JOB = 'workroom-watchdog-member' // not in the roster, so the header shows the handle alone
const members = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member(HYPHENS, { role: 'verifier' }),
  member(ONE_WORD, { role: 'verifier' }),
]
const COPY = {
  en: {
    system: 'System event',
    name: (seq, author) => `Post #${seq} by @${author}`,
    reached: ['to @impl-1', 'to @impl-1, @coordinator, everyone', 'to @impl-1'],
    time: (seq) => `Jan 15, 2027, 5:00:0${seq} AM`,
  },
  'pt-BR': {
    system: 'Evento do sistema',
    name: (seq, author) => `Post #${seq} de @${author}`,
    reached: ['para @impl-1', 'para @impl-1, @coordinator, todos', 'para @impl-1'],
    time: (seq) => `15 de jan. de 2027, 05:00:0${seq}`,
  },
}

/** How the header treats its author: what would cut the name, and what lets it continue below. */
function authorRules(scope) {
  const author = el(scope, '[data-post-author]')
  const clipped = []
  for (let node = author; node !== scope; node = node.parentElement) {
    if (!['', 'visible'].includes(node.style.overflow) || node.style.textOverflow) clipped.push(node.getAttributeNames().join(' '))
  }
  return {
    clipped,
    oneLine: author.style.whiteSpace === 'nowrap',
    breaksLongWord: ['anywhere', 'break-word'].includes(author.style.overflowWrap),
    maxWidth: author.style.maxWidth,
  }
}
const WRAPS = { clipped: [], oneLine: false, breaksLongWord: true, maxWidth: '100%' }

/** The stamp keeps its one line and its width. It leaves the name's line only when the name would get
 *  less than 5rem, so a long stamp (a post from another day) cannot squeeze the name letter by letter. */
function stampRules(scope) {
  const { whiteSpace, flex } = el(scope, '[data-post-stamp]').style
  return {
    whiteSpace,
    fixed: ['none', '0 0 auto'].includes(flex),
    canMoveBelow: el(scope, '[data-post-head]').style.flexWrap === 'wrap',
    nameKeeps: el(scope, '[data-post-who]').style.flexBasis,
  }
}
const STAMP = { whiteSpace: 'nowrap', fixed: true, canMoveBelow: true, nameKeeps: '5rem' }

async function openLongNames(language) {
  const { pane } = await openBoard(
    [
      { author: HYPHENS, mentions: ['impl-1'], text: 'one' },
      { author: ONE_WORD, mention_all: true, mentions: ['impl-1', 'coordinator'], text: 'two' },
      { author: NO_JOB, mentions: ['impl-1'], text: 'three' },
      { author: 'system', kind: 'system', text: 'four' },
    ],
    { language, members },
  )
  return pane
}

async function captionOf(pane, seq) {
  if (!pane.querySelector('[data-replay-slider]')) {
    await click(el(pane, '[data-tab="graph"]'))
    await click(el(pane, '[data-replay-control="start"]'))
  }
  await type(el(pane, '[data-replay-slider]'), String(seq))
  const caption = el(pane, '[data-replay-caption]')
  assert.equal(caption.getAttribute('data-seq'), String(seq))
  return caption
}

for (const language of ['en', 'pt-BR']) {
  test(`a long author name wraps in the Board and in the Replay caption, with its text, hover and name kept (${language})`, async () => {
    const pane = await openLongNames(language)
    const expected = [
      [1, HYPHENS, `Verifier 1 @${HYPHENS}`],
      [2, ONE_WORD, `Verifier 2 @${ONE_WORD}`],
      [3, NO_JOB, `@${NO_JOB}`],
    ]
    const check = (scope, view, [seq, author, shown]) => {
      const where = `${view} #${seq}`
      assert.deepEqual(authorRules(scope), WRAPS, where)
      assert.deepEqual(stampRules(scope), STAMP, where)
      const node = el(scope, '[data-post-author]')
      assert.equal(textOf(node), shown, where)
      assert.equal(node.getAttribute('title'), shown, where)
      const copy = COPY[language]
      const name = copy.name(seq, author)
      const whole = view === 'Board' ? `${name} ${copy.reached[seq - 1]}, ${copy.time(seq)}` : name
      assert.equal(scope.getAttribute('aria-label'), whole, where)
    }
    for (const row of expected) check(postOf(pane, row[0]), 'Board', row)
    for (const row of expected) check(await captionOf(pane, row[0]), 'Replay', row)
  })

  test(`a system post's words wrap in the Replay caption (${language})`, async () => {
    const caption = await captionOf(await openLongNames(language), 4)
    assert.equal(textOf(el(caption, '[data-post-author]')), COPY[language].system)
    assert.deepEqual(authorRules(caption), WRAPS)
  })
}
