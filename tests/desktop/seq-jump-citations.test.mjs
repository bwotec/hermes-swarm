// The Board and the Replay caption link the same numbers. The rules are in one-address-rule-634.test.mjs.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { click } from './harness.mjs'
import { openBoard, req, teardown } from './seq-jump.mjs'

afterEach(teardown)

const refAttrs = (root) => [...root.querySelectorAll('[data-seq-ref]')].map((el) => el.getAttribute('data-seq-ref'))

test('rendered Board post and Replay caption produce the exact same [data-seq-ref] set and leave non-citations unchanged', async () => {
  const nonCitations = [
    '#0',
    '#012',
    '#1234567890',
    '#12345678901234567890',
    'abc#7',
    'a/#7',
    '&#39;',
    'x-#7',
    '#7abc',
    '#7-x',
    '#6',
  ]
  const body = [
    'see #7. (#7) #123456789',
    '#0 #012 #1234567890 #12345678901234567890 abc#7 a/#7 &#39; x-#7 #7abc #7-x',
    '```',
    '#6',
    '```',
    '#7',
  ].join('\n')

  const { pane } = await openBoard({
    posts: [
      { author: 'coordinator', text: `@impl-1 ${body}`, refs: [7, 123456789, 1234567890, 12345678901234567000] },
      { author: 'impl-1', text: '@coordinator ok' },
    ],
  })

  const postArticle = req(pane, 'article[data-seq="1"]')
  const postBody = req(postArticle, '[data-post-body]')
  const boardRefs = refAttrs(postArticle)
  assert.deepEqual(boardRefs, ['7', '7', '123456789', '7'], 'Board post (body + Replies to) renders only valid 1-9 digit citations')
  for (const literal of nonCitations) {
    assert.equal(postBody.textContent.includes(literal), true, `Board preserves ${literal} verbatim`)
  }

  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-replay-control="start"]'))
  await click(req(pane, '[data-replay-control="forward"]'))
  const caption = req(pane, '[data-replay-caption]')
  assert.equal(caption.getAttribute('data-seq'), '1', 'Replay caption shows post #1')
  assert.deepEqual(refAttrs(caption), boardRefs, 'Replay caption has identical [data-seq-ref] set to Board post')
  for (const literal of nonCitations) {
    assert.equal(caption.textContent.includes(literal), true, `Replay caption preserves ${literal} verbatim`)
  }
})
