// The route of a Board post: who it reached, without its author, names before @all, numbered handles as one group.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, click, member, textOf, type } from './harness.mjs'
import { cleanupHeader, el, openBoard, postOf } from './board-header.mjs'

afterEach(cleanupHeader)

const routeOf = (pane, seq) => textOf(postOf(pane, seq).querySelector('[data-post-routing]'))

test('groupHandles puts three or more numbers of one stem together, and nothing else', async () => {
  const { groupHandles } = await import(pathToFileURL(PLUGIN_PATH).href)
  for (const [what, names, expected] of [
    ['nothing', [], []],
    ['three of one stem', ['reviewer-1', 'reviewer-2', 'reviewer-3'], [['reviewer-1', 'reviewer-2', 'reviewer-3']]],
    ['two of one stem stay apart', ['reviewer-1', 'reviewer-2', 'coder-1'], ['reviewer-1', 'reviewer-2', 'coder-1']],
    [
      'a group stands where its first handle stood',
      ['coder-1', 'reviewer-1', 'qa', 'reviewer-2', 'reviewer-3'],
      ['coder-1', ['reviewer-1', 'reviewer-2', 'reviewer-3'], 'qa'],
    ],
    [
      'two stems, two groups',
      ['a-1', 'b-1', 'a-2', 'b-2', 'a-3', 'b-3'],
      [
        ['a-1', 'a-2', 'a-3'],
        ['b-1', 'b-2', 'b-3'],
      ],
    ],
    ['mixed case is one stem', ['Reviewer-1', 'reviewer-2', 'REVIEWER-3'], [['Reviewer-1', 'reviewer-2', 'REVIEWER-3']]],
    ['a handle that is only a number has no stem', ['1', '2', '3'], ['1', '2', '3']],
    ['no number, no group', ['ana', 'bia', 'caio'], ['ana', 'bia', 'caio']],
    ['a stem without a dash', ['rev1', 'rev2', 'rev3'], [['rev1', 'rev2', 'rev3']]],
    ['only the last number counts', ['v2-qa-1', 'v2-qa-2', 'v3-qa-3'], ['v2-qa-1', 'v2-qa-2', 'v3-qa-3']],
    ['one number written three ways is not three', ['m-1', 'm-01', 'm-001'], ['m-1', 'm-01', 'm-001']],
    ['the numbers of a group are in order', ['m-10', 'm-9', 'm-2'], [['m-2', 'm-9', 'm-10']]],
    ['the bare stem stays outside', ['reviewer', 'reviewer-1', 'reviewer-2', 'reviewer-3'], ['reviewer', ['reviewer-1', 'reviewer-2', 'reviewer-3']]],
  ]) {
    assert.deepEqual(groupHandles(names), expected, what)
  }
})

test('the route leaves out the author in any case, and @all comes last', async () => {
  const { pane } = await openBoard([
    { author: 'impl-1', mentions: ['impl-1', 'verifier'], mention_all: true, text: 'to all of us' },
    { author: 'Impl-1', mentions: ['IMPL-1', 'verifier'], text: 'case' },
    { author: 'impl-1', mentions: ['impl-1'], text: 'a note to myself' },
    { author: 'impl-1', mentions: ['verifier', 'coordinator'], text: 'the stored order stays' },
  ])
  assert.equal(routeOf(pane, 1), '→ @verifier, @all')
  assert.equal(routeOf(pane, 2), '→ @verifier')
  assert.equal(absent(postOf(pane, 3), '[data-post-routing]'), true)
  assert.equal(routeOf(pane, 4), '→ @verifier, @coordinator')
})

test('a group shows its numbers once; its hover and its accessible name list every handle, a retired one too', async () => {
  const reviewers = [1, 2, 3, 7].map((n) => `reviewer-${n}`)
  const members = [member('coordinator', { role: 'coordinator' }), member('coder-1'), ...reviewers.map((name, i) => member(name, i === 1 ? { killed_at: 5, run_state: 'killed' } : {}))]
  const { pane } = await openBoard([
    { author: 'coordinator', mentions: ['reviewer-1', 'reviewer-2', 'reviewer-3', 'coder-1'], text: 'three' },
    { author: 'coordinator', mentions: ['reviewer-1', 'reviewer-2', 'coder-1'], text: 'two' },
    { author: 'coordinator', mentions: ['reviewer-7', 'reviewer-3', 'reviewer-1', 'reviewer-2'], mention_all: true, text: 'a gap' },
    { author: 'reviewer-1', mentions: ['reviewer-1', 'reviewer-2', 'reviewer-3'], text: 'without its author two are left' },
  ], { members })

  assert.equal(routeOf(pane, 1), '→ @reviewer-1–3, @coder-1')
  const group = el(postOf(pane, 1), '[data-post-recipient-group]')
  assert.equal(group.getAttribute('title'), '@reviewer-1, @reviewer-2, @reviewer-3')
  assert.deepEqual([group.getAttribute('role'), group.getAttribute('aria-label')], ['img', '@reviewer-1, @reviewer-2, @reviewer-3'])

  assert.equal(routeOf(pane, 2), '→ @reviewer-1, @reviewer-2, @coder-1')
  assert.equal(absent(postOf(pane, 2), '[data-post-recipient-group]'), true)
  assert.equal(routeOf(pane, 3), '→ @reviewer-1–3, 7, @all')
  assert.equal(routeOf(pane, 4), '→ @reviewer-2, @reviewer-3')
})

test('a group writes a range only where it stands for exactly those handles', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', mentions: ['coder-1', 'coder-2', 'coder-3'], text: 'a plain range' },
    { author: 'coordinator', mentions: ['coder-1', 'coder-02', 'coder-3'], text: 'another Member in the middle' },
    { author: 'coordinator', mentions: ['m-08', 'm-09', 'm-10', 'm-11'], text: 'one width' },
    { author: 'coordinator', mentions: ['m-8', 'm-9', 'm-10'], text: 'one digit more' },
  ])
  assert.equal(routeOf(pane, 1), '→ @coder-1–3')
  assert.equal(routeOf(pane, 2), '→ @coder-1, 02, 3')
  assert.equal(routeOf(pane, 3), '→ @m-08–11')
  assert.equal(routeOf(pane, 4), '→ @m-8–10')
})

test('the Replay caption shows the same route as the Board', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: 'first' },
    { author: 'impl-1', mentions: ['impl-1', 'r-1', 'r-2', 'r-3'], mention_all: true, text: 'second' },
  ])
  assert.equal(routeOf(pane, 2), '→ @r-1–3, @all')
  await click(el(pane, '[data-tab="graph"]'))
  await click(el(pane, '[data-replay-control="start"]'))
  await type(el(pane, '[data-replay-slider]'), '2')
  const caption = el(pane, '[data-replay-caption]')
  assert.equal(textOf(el(caption, '[data-post-routing]')), '→ @r-1–3, @all')
  assert.equal(caption.getAttribute('aria-label'), 'Post #2 by @impl-1')
})

const AT = 1_800_000_001 // 2027-01-15 05:00:01 in the harness zone
const NAMES = {
  en: [
    'Post #1 by @impl-1 to @verifier, everyone, Jan 15, 2027, 5:00:01 AM',
    'Post #2 by @impl-1 to everyone, Jan 15, 2027, 5:00:01 AM',
    'Post #3 by @impl-1, no one addressed, Jan 15, 2027, 5:00:01 AM',
    'Post #4 by @coordinator to @m-1, @m-2, @m-3, Jan 15, 2027, 5:00:01 AM',
    'Post #5 to @verifier',
  ],
  'pt-BR': [
    'Post #1 de @impl-1 para @verifier, todos, 15 de jan. de 2027, 05:00:01',
    'Post #2 de @impl-1 para todos, 15 de jan. de 2027, 05:00:01',
    'Post #3 de @impl-1, sem destinatário, 15 de jan. de 2027, 05:00:01',
    'Post #4 de @coordinator para @m-1, @m-2, @m-3, 15 de jan. de 2027, 05:00:01',
    'Post #5 para @verifier',
  ],
}

for (const [language, names] of Object.entries(NAMES)) {
  test(`${language}: the accessible name of a post has its number, author, recipients and exact time`, async () => {
    const { pane } = await openBoard(
      [
        { author: 'impl-1', mentions: ['impl-1', 'verifier'], mention_all: true, text: 'a' },
        { author: 'impl-1', mention_all: true, text: 'b' },
        { author: 'impl-1', mentions: ['impl-1'], text: 'c' },
        { author: 'coordinator', mentions: ['m-1', 'm-2', 'm-3'], text: 'd' },
        { author: '', mentions: ['verifier'], text: 'no author and no time' },
      ],
      {
        language,
        mutatePosts: (posts) => {
          for (const post of posts) post.created_at = AT
          posts[4].created_at = null
        },
      },
    )
    assert.deepEqual(names.map((_, i) => postOf(pane, i + 1).getAttribute('aria-label')), names)
  })
}
