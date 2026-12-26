// What the operator sees of a formatted Board post: headings, lists, bold and code as elements, in the Board
// and in the Replay caption. Everything else is text, and no element comes from the post itself.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { click, fakeFeedLayout, member, textOf, type } from './harness.mjs'
import { ROSTER, openBoard, req, shownSeqs, teardown } from './seq-jump.mjs'

afterEach(teardown)

const REPORT = [
  '[done] Parser ready, see #2.',
  '',
  '## Result',
  '- **Goal** met in `file.py:12`',
  '  - nested @impl-1 and #2',
  '1. first',
  '3. third',
  '',
  '```js',
  'const at = "@impl-1" // #2',
  '```',
  'After the block.',
].join('\n')

const bodyOf = (pane, seq) => req(pane, `article[data-seq="${seq}"] [data-post-body]`)
const texts = (root, selector) => [...root.querySelectorAll(selector)].map((el) => el.textContent.trim())
const tags = (root) => [...new Set([...root.querySelectorAll('*')].map((el) => el.tagName.toLowerCase()))].sort()
/** The first post as the Replay caption shows it. */
async function captionOf(pane) {
  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-replay-control="start"]'))
  await click(req(pane, '[data-replay-control="forward"]'))
  return req(pane, '[data-replay-caption]')
}

/** What both places must draw for REPORT. */
function assertReport(root) {
  assert.deepEqual(texts(root, '[data-post-heading]'), ['Result'])
  assert.deepEqual(texts(root, 'strong'), ['Goal'])
  assert.deepEqual(texts(root, 'ul > li > ul > li'), ['nested @impl-1 and #2'])
  assert.deepEqual([...root.querySelectorAll('ol > li')].map((li) => [li.getAttribute('value'), li.textContent.trim()]), [['1', 'first'], ['3', 'third']])
  assert.deepEqual(texts(root, 'li code'), ['file.py:12'])
  assert.deepEqual(texts(root, 'pre'), ['const at = "@impl-1" // #2'])
  assert.deepEqual(texts(root, '[data-mention]'), ['@impl-1'], 'the name inside the block is text')
  assert.deepEqual(texts(root, '[data-seq-ref]'), ['#2', '#2'], 'the number inside the block is text')
}

test('the Board and the Replay caption draw a heading, a nested list, bold, inline code and a block as elements', async () => {
  const { pane } = await openBoard({ posts: [{ author: 'impl-1', text: REPORT, mentions: ['impl-1'] }, { author: 'coordinator', text: 'ok' }] })
  assertReport(bodyOf(pane, 1))
  assertReport(await captionOf(pane))
})

test('a heading of a post is styled text, not a heading of the page', async () => {
  const { pane } = await openBoard({ posts: [{ author: 'impl-1', text: '# One\n###### Six' }] })
  const body = bodyOf(pane, 1)
  assert.deepEqual(texts(body, '[data-post-heading]'), ['One', 'Six'])
  assert.equal(body.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]').length, 0)
})

test('HTML, links, images and tables of a post stay the text the author wrote', async () => {
  const text = [
    '<img src=x onerror="window.hacked = 1">',
    '<script>window.hacked = 1</script>',
    '[click](javascript:window.hacked=1) https://example.invalid/a',
    '![picture](https://example.invalid/a.png)',
    '| a | b |\n|---|---|\n| 1 | 2 |',
    '> quoted, *slanted*, ~~struck~~',
  ].join('\n')
  const { pane } = await openBoard({ posts: [{ author: 'impl-1', text: `# Safe\n${text}` }] })
  const body = bodyOf(pane, 1)
  assert.equal(body.textContent, `Safe\n${text}`)
  assert.deepEqual(tags(body), ['div'])
  assert.equal(window.hacked, undefined)
})

test('a post without marks keeps the content it had: text, the recorded Mention and the #seq, nothing around them', async () => {
  const { pane } = await openBoard({
    posts: [{ author: 'coordinator', text: 'ask @impl-1 or @ghost\n\nabout 2 * 3 * 4, see #1', mentions: ['impl-1'] }],
  })
  const body = bodyOf(pane, 1)
  assert.equal(body.textContent, 'ask @impl-1 or @ghost\n\nabout 2 * 3 * 4, see #1')
  assert.deepEqual([...body.children].map((el) => [el.tagName, el.textContent]), [['SPAN', '@impl-1'], ['BUTTON', '#1']])
})

test('inside bold a recorded Mention is marked and a #seq jumps; a name nobody recorded stays text', async () => {
  const { pane } = await openBoard({
    posts: [{ author: 'coordinator', text: 'first' }, { author: 'impl-1', text: 'Now **@impl-1 and @ghost read #1**', mentions: ['impl-1'] }],
  })
  const strong = req(bodyOf(pane, 2), 'strong')
  assert.deepEqual(texts(strong, '[data-mention]'), ['@impl-1'])
  assert.equal(strong.textContent, '@impl-1 and @ghost read #1')
  await click(req(strong, '[data-seq-ref="1"]'))
  assert.equal(req(pane, 'article[data-seq="1"]').getAttribute('data-focused'), 'true')
})

test('a recorded #seq that the body shows only as code is still offered under Replies to', async () => {
  const { pane } = await openBoard({ posts: [{ author: 'coordinator', text: 'first' }, { author: 'impl-1', text: 'see `#1`', refs: [1] }] })
  const post = req(pane, 'article[data-seq="2"]')
  assert.equal(bodyOf(pane, 2).querySelectorAll('button').length, 0)
  assert.deepEqual(texts(post, '[data-seq-ref]'), ['#1'])
})

test('a long formatted post folds, shows all and folds again with the same content', async () => {
  fakeFeedLayout({ clientHeight: 300, lineHeight: 20, bodyHeight: (_el, { text }) => text.split('\n').length * 20 })
  const { pane } = await openBoard({ posts: [{ author: 'impl-1', text: REPORT }] })
  const drawn = bodyOf(pane, 1).innerHTML
  for (const [pressed, folded] of [['more', null], ['less', 'true']]) {
    await click(req(pane, `[data-post-fold="${pressed}"]`))
    assert.equal(bodyOf(pane, 1).getAttribute('data-folded'), folded)
    assert.equal(bodyOf(pane, 1).innerHTML === drawn, true, 'only the box changes')
  }
})

test('search still reads the text as it was written, marks included', async () => {
  const { pane } = await openBoard({ posts: [{ author: 'impl-1', text: 'the **Goal** is met' }, { author: 'impl-1', text: 'the Goal is far' }] })
  await type(req(pane, '[data-board-search]'), '**Goal**')
  assert.deepEqual(shownSeqs(pane), [1])
})

test('previews in the Overview, the Members and the Colony keep the one-line text they had', async () => {
  const text = '## Goal\n- **met** in `one`\n- two'
  const { pane } = await openBoard({
    members: [ROSTER[0], member('impl-1', { last_post_seq: 1, last_post_preview: text })],
    plan: { goal: 'Ship', threads: [{ title: 'Parser', tasks: [{ title: 'Fix', owner: 'impl-1' }] }] },
    posts: [{ author: 'impl-1', text }],
  })
  const show = (selector) => click(req(pane, selector))
  for (const steps of [['[data-tab="overview"]'], ['[data-tab="members"]'], ['[data-tab="graph"]', '[data-colony-cell-btn="job:Worker"]']]) {
    for (const step of steps) await show(step)
    assert.equal(textOf(pane).includes('Goal - **met** in one - two'), true, `${steps.at(-1)}: ${textOf(pane)}`)
  }
})
