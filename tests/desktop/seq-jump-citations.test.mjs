// postSegments citation rules (1-9 digits, boundaries, code fences) on Board and Replay caption.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, REPO, click } from './harness.mjs'
import { openBoard, postSegments, req, teardown } from './seq-jump.mjs'

const { stripLeadingMentions } = await import(pathToFileURL(PLUGIN_PATH).href)

afterEach(teardown)

const seqsOf = (text) => postSegments(text).filter((s) => s.seq !== undefined).map((s) => s.seq)
const joinedOf = (text) => postSegments(text).map((s) => s.text).join('')
const refAttrs = (root) => [...root.querySelectorAll('[data-seq-ref]')].map((el) => el.getAttribute('data-seq-ref'))

function loadSharedSeqRefCases() {
  const source = fs.readFileSync(path.join(REPO, 'tests', 'core', 'test_mentions.py'), 'utf8')
  const match = source.match(/^SHARED_SEQ_REF_CASES_JSON\s*=\s*r"""([\s\S]*?)"""/m)
  assert.equal(match !== null, true, 'SHARED_SEQ_REF_CASES_JSON block must exist in tests/core/test_mentions.py')
  const raw = match[1].trim()
  assert.equal(raw.length > 0, true, 'SHARED_SEQ_REF_CASES_JSON block must not be empty')
  const cases = JSON.parse(raw)
  assert.equal(Array.isArray(cases) && cases.length > 0, true, 'SHARED_SEQ_REF_CASES_JSON must be a non-empty array')
  return cases
}

test('postSegments parses only valid 1-9 digit #seq citations outside words, paths, entities, and code fences', () => {
  const cases = loadSharedSeqRefCases()
  for (const [input, expected, recipients = [], desktopExpected = expected] of cases) {
    const body =
      recipients.length > 0
        ? stripLeadingMentions(input, {
            mention_all: recipients.includes('all'),
            mentions: recipients.filter((r) => r !== 'all'),
          })
        : input
    assert.deepEqual(seqsOf(body), desktopExpected, `seqs for ${JSON.stringify(input)}`)
    assert.equal(joinedOf(body), body, `text unchanged for ${JSON.stringify(input)}`)
  }
})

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
