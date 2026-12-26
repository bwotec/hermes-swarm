// The pane marks the same names and links the same posts as the engine stores: one table for both suites.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, REPO, click, member } from './harness.mjs'
import { openBoard, req, teardown } from './seq-jump.mjs'

const { formatPost, postSegments } = await import(pathToFileURL(PLUGIN_PATH).href)
const TABLE = JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'fixtures', 'post-references.json'), 'utf8'))
const EARLIER = 120

afterEach(teardown)

const unique = (list) => [...new Set(list)]
const walk = (nodes) => nodes.flatMap((node) => [node, ...walk(node.children ?? [])])
const attrs = (root, name) => unique([...root.querySelectorAll(`[${name}]`)].map((el) => el.getAttribute(name)))
const namesOf = (row) => row.names ?? [...row.calls, ...(row.unknown ?? [])]

test('the pane finds the names and numbers of the table, with and without formatting', () => {
  assert.equal(TABLE.cases.length > 80, true)
  for (const row of TABLE.cases) {
    const text = row.text.replaceAll('{self}', '900')
    for (const [name, segments] of Object.entries({ formatPost: walk(formatPost(text)), postSegments: postSegments(text) })) {
      const found = {
        names: unique(segments.flatMap((s) => s.mention ?? [])).sort(),
        numbers: unique(segments.flatMap((s) => s.seq ?? [])).sort((a, b) => a - b),
      }
      const later = (row.later ?? []).map((n) => (n === 'self' ? 900 : n))
      const wanted = { names: [...namesOf(row)].sort(), numbers: [...row.refs, ...later].sort((a, b) => a - b) }
      assert.deepEqual(found, wanted, `${name} of ${JSON.stringify(row.text)}`)
    }
    assert.equal(postSegments(text).map((s) => s.text).join(''), text, `text unchanged for ${JSON.stringify(row.text)}`)
  }
})

/** The Board with 120 ordinary posts and then the rows of the table, stored as the engine stores them. */
const tablePosts = () => [
  ...Array.from({ length: EARLIER }, () => ({ author: 'impl-2', text: 'ok' })),
  ...TABLE.cases.map((row, i) => ({
    author: 'coordinator',
    text: row.text.replaceAll('{self}', String(EARLIER + 1 + i)),
    mentions: row.calls.filter((name) => name !== 'all'),
    mention_all: row.calls.includes('all'),
    refs: row.refs,
  })),
]
const ROSTER = TABLE.roster.map((name) => member(name, name === 'coordinator' ? { role: 'coordinator' } : {}))

test('the Board links exactly the posts that the engine stored, and marks no other name', async () => {
  const { pane } = await openBoard({ members: ROSTER, posts: tablePosts() })
  TABLE.cases.forEach((row, i) => {
    const article = req(pane, `article[data-seq="${EARLIER + 1 + i}"]`)
    const body = req(article, '[data-post-body]')
    const numbers = (root) => attrs(root, 'data-seq-ref').map(Number).sort((a, b) => a - b)
    assert.deepEqual(numbers(body), row.refs, `links of ${JSON.stringify(row.text)}`)
    assert.deepEqual(numbers(article), row.refs, `no "Replies to" for ${JSON.stringify(row.text)}`)
    const called = namesOf(row).filter((name) => !row.unknown?.includes(name))
    assert.deepEqual(attrs(body, 'data-mention').filter((name) => !called.includes(name)), [], row.text)
  })
})

test('a post links neither itself nor a later post, on the Board and in the Replay caption', async () => {
  const posts = [
    { author: 'impl-1', text: 'one' },
    { author: 'impl-1', text: 'issue 3, see #1, #2 and #3', refs: [1] },
    { author: 'impl-1', text: 'three' },
  ]
  const { pane } = await openBoard({ members: ROSTER, posts })
  const article = req(pane, 'article[data-seq="2"]')
  assert.deepEqual(attrs(article, 'data-seq-ref'), ['1'])
  assert.equal(req(article, '[data-post-body]').textContent, 'issue 3, see #1, #2 and #3')

  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-replay-control="start"]'))
  await click(req(pane, '[data-replay-control="forward"]'))
  await click(req(pane, '[data-replay-control="forward"]'))
  const caption = req(pane, '[data-replay-caption]')
  assert.equal(caption.getAttribute('data-seq'), '2')
  assert.deepEqual(attrs(caption, 'data-seq-ref'), ['1'])
  assert.equal(caption.textContent.includes('issue 3, see #1, #2 and #3'), true)
})

test('a later number that an older version stored as a citation keeps its link', async () => {
  const { pane } = await openBoard({ members: ROSTER, posts: [{ text: 'see #2 and #3', refs: [2] }, { text: 'two' }, { text: 'three' }] })
  assert.deepEqual(attrs(req(pane, 'article[data-seq="1"]'), 'data-seq-ref'), ['2'])
})

test('an explicit entry that the text calls an issue stays under "Replies to"', async () => {
  const posts = [{ text: 'one' }, { text: 'two' }, { text: 'issue \x231 is settled, see #2', refs: [2, 1] }]
  const { pane } = await openBoard({ members: ROSTER, posts })
  const article = req(pane, 'article[data-seq="3"]')
  assert.deepEqual(attrs(req(article, '[data-post-body]'), 'data-seq-ref'), ['2'])
  assert.deepEqual(attrs(article, 'data-seq-ref'), ['2', '1'])
})

test('a name that calls a group is marked like a name that calls one Member, and an unknown name is text', async () => {
  const text = 'ready, @impl and @impl-2 and @ghost and @verifier'
  const { pane } = await openBoard({ members: ROSTER, posts: [{ text, mentions: ['impl-1', 'impl-2'] }] })
  assert.deepEqual(attrs(req(pane, 'article[data-seq="1"] [data-post-body]'), 'data-mention'), ['impl', 'impl-2'])
})

test('a block between tildes, or right after a leading name, is drawn as a code block', () => {
  const blocks = (text) => formatPost(text).filter((node) => node.kind === 'block').map((node) => [node.lang, node.text])
  assert.deepEqual(blocks('~~~py\n@cache #1\n~~~\nafter'), [['py', '@cache #1\n']])
  assert.deepEqual(blocks('@ghost ```py\n@cache #1\n```\nafter'), [['py', '@cache #1\n']])
  assert.deepEqual(blocks('```\r\na\r\n```\r\nb'), [['', 'a\r\n']])
  assert.deepEqual(blocks('~~~\nnever closed #3'), [['', 'never closed #3']])
})

test('the header and the body show each call and each link once when an indented line follows the names', async () => {
  const rest = '\n    ## ~~~sh\n@impl-1 #1\n~~~\n@impl-2 #2'
  const posts = [
    { text: 'one' },
    { text: 'two' },
    { text: `@ghost${rest}`, mentions: ['impl-1'], refs: [1] },
    { text: `@verifier${rest}`, mentions: ['verifier', 'impl-1'], refs: [1] },
  ]
  const { pane } = await openBoard({ members: ROSTER, posts })
  for (const seq of [3, 4]) {
    const article = req(pane, `article[data-seq="${seq}"]`)
    const all = (name) => [...article.querySelectorAll(`[${name}]`)].map((el) => el.getAttribute(name))
    assert.deepEqual(all('data-seq-ref'), ['1'], `links of ${seq}`)
    assert.deepEqual(attrs(req(article, '[data-post-body]'), 'data-mention'), ['impl-1'], `names of ${seq}`)
    assert.deepEqual([...article.querySelectorAll('[data-post-block]')].map((el) => el.textContent), ['@impl-2 #2'])
  }
})

test('a sample with inline code stays inside its block', () => {
  for (const mark of ['```', '~~~']) {
    const [block, after] = formatPost(`${mark}md\n${mark}sample${mark}\n@impl-1 #1\n${mark}\nafter`)
    assert.deepEqual([block.kind, block.text, after.text], ['block', `${mark}sample${mark}\n@impl-1 #1\n`, 'after'])
  }
})

test('an asterisk inside a URL is text, and bold text may still end with a URL', () => {
  const bolds = (text) => walk(formatPost(text)).filter((node) => node.kind === 'bold').map((node) => node.children.map((s) => s.text).join(''))
  assert.deepEqual(bolds('https://example.com/?q=**a** b'), [])
  assert.deepEqual(bolds('**https://example.com/?q=*&n=1**, then'), ['https://example.com/?q=*&n=1'])
  assert.deepEqual(bolds('**over\nhttps://example.com/a**'), ['over\nhttps://example.com/a'])
  assert.deepEqual(bolds('**over\nhttps://example.com/a**. Then'), ['over\nhttps://example.com/a'])
})
