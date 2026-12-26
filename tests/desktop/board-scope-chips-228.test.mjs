// A Member chip's title and accessible name carry the visible partial (N+) or loading (…) mark, and the counter counts a post once.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'
import { setScopeKind as setKind } from './board-scope.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const NAMES = ['coordinator', 'impl-1', 'verifier']
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const chip = (pane, name) => el(pane, `[data-member-chip="${name}"]`)
const chipVal = (pane, name) => textOf(chip(pane, name)).slice(name.length).trim()
const chipNums = (pane) => NAMES.map((n) => Number(chipVal(pane, n)))
const barNum = (pane) => Number(textOf(el(pane, '[data-board-scope-count]')).match(/^\d+/)?.[0])
/** The count of a chip as a screen reader and a pointer get it: [visible mark, first line of the title, aria-label]. */
const chipSays = (pane, name) => [chipVal(pane, name), chip(pane, name).getAttribute('title').split('\n')[0], chip(pane, name).getAttribute('aria-label')]

async function openBoard(posts, language = 'en') {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Board'))
  return { env, pane }
}

const posts500 = Array.from({ length: 500 }, (_, i) => {
  const seq = i + 1
  if (seq === 12) return { author: 'verifier', text: 'early', mentions: [], mention_all: false }
  if (seq === 350) return { author: 'coordinator', text: '@all mid', mentions: [], mention_all: true }
  if (seq === 400) return { author: 'verifier', text: '@impl-1 check', mentions: ['impl-1'], mention_all: false }
  return { author: seq % 2 === 0 ? 'impl-1' : 'coordinator', text: `p ${seq}`, mentions: [], mention_all: false }
})

const LOCALES = [
  ['en', {
    either2: 'At least 2 posts by or to @verifier',
    eitherLoading: 'Counting posts by or to @verifier…',
    from1: 'At least 1 post by @verifier',
    to1: 'At least 1 post to @verifier',
    toDone1: '1 post to @verifier',
    eitherDone3: '3 posts by or to @verifier',
  }],
  ['pt-BR', {
    either2: 'Pelo menos 2 posts de ou para @verifier',
    eitherLoading: 'Contando posts de ou para @verifier…',
    from1: 'Pelo menos 1 post de @verifier',
    to1: 'Pelo menos 1 post para @verifier',
    toDone1: '1 post para @verifier',
    eitherDone3: '3 posts de ou para @verifier',
  }],
]

for (const [language, says] of LOCALES) {
  test(`${language}: chip title and aria-label say loading, then at least N, then the exact count once history is complete`, async () => {
    const { env, pane } = await openBoard(posts500, language)
    const orig = env.backend.handle
    const held = []
    let holdMatch = null
    let failMatch = null
    const err503 = () => Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'down' } } })
    env.backend.handle = (p, o) => {
      if (p.includes('/messages') && failMatch && p.includes(failMatch)) throw err503()
      if (p.includes('/messages') && holdMatch && p.includes(holdMatch)) { const a = orig(p, o); return new Promise((r) => held.push(() => r(a))) }
      return orig(p, o)
    }
    try {
      await click(el(pane, '[data-board-filter-toggle]'))
      assert.deepEqual(chipSays(pane, 'verifier'), ['2+', says.either2, says.either2], 'incomplete history')

      holdMatch = 'before_seq=301'
      await click(chip(pane, 'verifier'))
      assert.deepEqual(chipSays(pane, 'verifier'), ['…', says.eitherLoading, says.eitherLoading], 'history still loading')

      holdMatch = null
      failMatch = 'before_seq=201'
      for (const go of held.splice(0)) go()
      await settle()
      assert.deepEqual(chipSays(pane, 'verifier'), ['2+', says.either2, says.either2], 'history stopped incomplete')
      await setKind(pane, 'from')
      assert.deepEqual(chipSays(pane, 'verifier'), ['1+', says.from1, says.from1], 'partial singular, from')
      await setKind(pane, 'to')
      assert.deepEqual(chipSays(pane, 'verifier'), ['1+', says.to1, says.to1], 'partial singular, to')

      failMatch = null
      await click(el(pane, '[data-board-resume-history]'))
      assert.deepEqual(chipSays(pane, 'verifier'), ['1', says.toDone1, says.toDone1], 'complete singular keeps the exact wording')
      await setKind(pane, 'either')
      assert.deepEqual(chipSays(pane, 'verifier'), ['3', says.eitherDone3, says.eitherDone3], 'complete plural keeps the exact wording')
    } finally {
      holdMatch = null
      failMatch = null
      env.backend.handle = orig
      for (const go of held.splice(0)) go()
    }
  })
}

const DEDUPE = [
  { seq: 1, author: 'impl-1', text: '@impl-1 @verifier @verifier self and repeat', mentions: ['impl-1', 'verifier', 'verifier'], mention_all: false },
  { seq: 2, author: 'coordinator', text: '@verifier @verifier repeat', mentions: ['verifier', 'verifier'], mention_all: false },
]

test('a self-Mention and a repeated stored Mention count the post once, and each chip equals the scope bar when pressed', async () => {
  const { pane } = await openBoard(DEDUPE)
  await click(el(pane, '[data-board-filter-toggle]'))
  assert.deepEqual(chipNums(pane), [1, 1, 2], 'either: self-Mention once for impl-1, repeated Mention once per post for verifier')
  for (const name of NAMES) {
    const shown = Number(chipVal(pane, name))
    await click(chip(pane, name))
    assert.equal(barNum(pane), shown, `${name}: either bar equals chip`)
    await click(chip(pane, name))
  }
  await click(chip(pane, 'impl-1'))
  await setKind(pane, 'from')
  assert.deepEqual(chipNums(pane), [1, 1, 0], 'from')
  await setKind(pane, 'to')
  assert.deepEqual([chipNums(pane), barNum(pane)], [[0, 1, 2], 1], 'to: the self-Mention is one post to impl-1')
  await click(chip(pane, 'verifier'))
  assert.equal(barNum(pane), 2, 'to: repeated Mentions are two posts to verifier, not four')
})
