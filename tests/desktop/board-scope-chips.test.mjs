// Member chip counts follow active Member kind + search in one pass, with count title/aria-label.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, member, openPane, select, settle, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const NAMES = ['coordinator', 'impl-1', 'verifier']
const FIXTURE = [
  { seq: 1, author: 'coordinator', text: 'plain text @impl-1 ignored', mentions: [], mention_all: false },
  { seq: 2, author: 'coordinator', text: '@all @verifier check', mentions: ['verifier'], mention_all: true },
  { seq: 3, author: 'impl-1', text: '@all build green', mentions: [], mention_all: true },
  { seq: 4, author: 'impl-1', text: '@verifier ready', mentions: ['verifier'], mention_all: false },
  { seq: 5, author: 'verifier', text: '@impl-1 ship it', mentions: ['impl-1'], mention_all: false },
  { seq: 6, author: 'coordinator', text: 'standalone note', mentions: [], mention_all: false },
]

const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const chipVal = (pane, name) => textOf(el(pane, `[data-member-chip="${name}"]`)).slice(name.length).trim()
const chipNums = (pane) => NAMES.map((n) => Number(chipVal(pane, n)))
const barNum = (pane) => Number(textOf(el(pane, '[data-board-scope-count]')).match(/^\d+/)?.[0])
const shownCount = (pane) => pane.querySelectorAll('[data-seq]').length
const setKind = async (pane, kind) => { await select(el(pane, 'select[data-board-scope-kind]'), kind); await settle() }

async function openBoard(posts, { language = 'en', members = roster, openPanel = true } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Board'))
  if (openPanel) await click(el(pane, '[data-board-filter-toggle]'))
  return { env, pane }
}

test('chip numbers match either with no scope, update on from/to, and equal the scope bar when pressed', async () => {
  const { pane } = await openBoard(FIXTURE)
  assert.deepEqual(chipNums(pane), [4, 4, 4], 'no scope shows either counts')
  for (const name of NAMES) {
    const shown = Number(chipVal(pane, name))
    await click(el(pane, `[data-member-chip="${name}"]`))
    assert.deepEqual([barNum(pane), shownCount(pane)], [shown, shown], `${name}: bar equals either chip`)
    await click(el(pane, `[data-member-chip="${name}"]`))
  }
  await click(el(pane, '[data-member-chip="impl-1"]')); await setKind(pane, 'from')
  assert.deepEqual([chipNums(pane), barNum(pane)], [[3, 2, 1], 2], 'from counts per member')
  await click(el(pane, '[data-member-chip="verifier"]'))
  assert.equal(barNum(pane), 1)
  await setKind(pane, 'to')
  assert.deepEqual([chipNums(pane), barNum(pane)], [[2, 3, 3], 3], 'to counts include broadcasts')
  await click(el(pane, '[data-member-chip="coordinator"]'))
  assert.equal(barNum(pane), 2)
})

test('with search typed, chip numbers equal the scope bar when pressed without a scope and across either, from, to', async () => {
  const { pane } = await openBoard(FIXTURE)
  await type(el(pane, '[data-board-search]'), '@all')
  assert.deepEqual(chipNums(pane), [2, 2, 2], 'search without scope uses either')
  await click(el(pane, '[data-member-chip="coordinator"]')); assert.equal(barNum(pane), 2)
  await setKind(pane, 'from'); assert.deepEqual([chipNums(pane), barNum(pane)], [[1, 1, 0], 1], 'search + from')
  await click(el(pane, '[data-member-chip="verifier"]')); assert.equal(barNum(pane), 0)
  await setKind(pane, 'to'); assert.deepEqual([chipNums(pane), barNum(pane)], [[2, 2, 2], 2], 'search + to')

  await click(el(pane, 'button[data-board-scope-clear]'))
  await type(el(pane, '[data-board-search]'), 'ready')
  assert.deepEqual(chipNums(pane), [0, 1, 1], 'narrow search without scope')
  await click(el(pane, '[data-member-chip="impl-1"]')); assert.equal(barNum(pane), 1)
  await setKind(pane, 'from'); assert.deepEqual([chipNums(pane), barNum(pane)], [[0, 1, 0], 1])
  await setKind(pane, 'to'); assert.deepEqual(chipNums(pane), [0, 0, 1])
  await click(el(pane, '[data-member-chip="verifier"]')); assert.equal(barNum(pane), 1)
})

for (const [language, labels] of [
  ['en', { either4: '4 posts by or to @impl-1', from2: '2 posts by @impl-1', from1: '1 post by @verifier', to2: '2 posts to @coordinator', to1: '1 post to @verifier', either1: '1 post by or to @impl-1' }],
  ['pt-BR', { either4: '4 posts de ou para @impl-1', from2: '2 posts de @impl-1', from1: '1 post de @verifier', to2: '2 posts para @coordinator', to1: '1 post para @verifier', either1: '1 post de ou para @impl-1' }],
]) {
  test(`${language}: chip title and aria-label match board.scope.count.<kind> (plural and .one)`, async () => {
    const { pane } = await openBoard(FIXTURE, { language })
    const check = (name, expected) => {
      const chip = el(pane, `[data-member-chip="${name}"]`)
      assert.deepEqual([chip.getAttribute('title'), chip.getAttribute('aria-label')], [expected, expected], `${language} ${name}`)
    }
    check('impl-1', labels.either4)
    await click(el(pane, '[data-member-chip="impl-1"]'))
    await setKind(pane, 'from')
    check('impl-1', labels.from2); check('verifier', labels.from1)
    await setKind(pane, 'to')
    check('coordinator', labels.to2)
    await type(el(pane, '[data-board-search]'), 'ready')
    check('verifier', labels.to1)
    await setKind(pane, 'either')
    check('impl-1', labels.either1)
  })
}

test('panel closed counts nothing (single-pass on open) and partial chip states stay intact', async () => {
  const five = [...roster, member('impl-2'), member('impl-3')]
  const posts250 = Array.from({ length: 250 }, (_, i) => ({ author: i % 2 === 0 ? 'coordinator' : 'impl-1', text: `p ${i + 1}`, mentions: [], mention_all: false }))
  const { env, pane } = await openBoard(posts250, { members: five, openPanel: false })
  let reads = 0
  const origRest = env.ctx.rest
  env.ctx.rest = async (reqPath, opts) => {
    const res = await origRest(reqPath, opts)
    const p1 = res?.messages?.find((m) => m.seq === 1)
    if (p1) Object.defineProperty(p1, 'mention_all', { enumerable: true, get() { reads += 1; return false } })
    return res
  }
  await click(button(pane, 'Load earlier')); await click(el(pane, '[data-jump-latest]'))
  assert.equal(absent(pane, '[data-seq="1"]'), true, '#1 is loaded and unmounted')
  reads = 0
  env.backend.addPost('sw1', { author: 'verifier', text: 'live 251', mentions: [], mention_all: false })
  await env.tick()
  assert.equal(reads, 0, '0 reads while panel is closed')
  await click(el(pane, '[data-board-filter-toggle]'))
  assert.equal(reads, 1, '1 single-pass read on open (not 0 and not roster.length=5)')
  await click(el(pane, '[data-board-filter-toggle]'))
  env.backend.addPost('sw1', { author: 'verifier', text: 'live 252', mentions: [], mention_all: false })
  await env.tick()
  assert.equal(reads, 1, '0 new reads after closing panel')
  await cleanup()

  const posts500 = Array.from({ length: 500 }, (_, i) => {
    const seq = i + 1
    if (seq === 12) return { author: 'verifier', text: 'early', mentions: [], mention_all: false }
    if (seq === 350) return { author: 'coordinator', text: '@all mid', mentions: [], mention_all: true }
    if (seq === 400) return { author: 'verifier', text: '@impl-1 check', mentions: ['impl-1'], mention_all: false }
    return { author: seq % 2 === 0 ? 'impl-1' : 'coordinator', text: `p ${seq}`, mentions: [], mention_all: false }
  })
  const { env: env2, pane: pane2 } = await openBoard(posts500, { openPanel: false })
  const orig = env2.backend.handle; const held = []; let holdMatch = null; let failMatch = null
  const err503 = () => Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'down' } } })
  env2.backend.handle = (p, o) => {
    if (p.includes('/messages') && failMatch && p.includes(failMatch)) throw err503()
    if (p.includes('/messages') && holdMatch && p.includes(holdMatch)) { const a = orig(p, o); return new Promise((r) => held.push(() => r(a))) }
    return orig(p, o)
  }
  try {
    await click(el(pane2, '[data-board-filter-toggle]'))
    assert.deepEqual([absent(pane2, '[data-member-chip="verifier"] [data-partial="true"]'), chipVal(pane2, 'verifier')], [false, '2+'])
    holdMatch = 'before_seq=301'
    await click(el(pane2, '[data-member-chip="verifier"]'))
    assert.deepEqual([absent(pane2, '[data-member-chip="verifier"] [data-partial="true"]'), chipVal(pane2, 'verifier')], [false, '…'])
    holdMatch = null; failMatch = 'before_seq=201'
    for (const go of held.splice(0)) go(); await settle()
    assert.deepEqual([absent(pane2, '[data-member-chip="verifier"] [data-partial="true"]'), chipVal(pane2, 'verifier')], [false, '2+'])
    failMatch = null
    await click(el(pane2, '[data-board-resume-history]'))
    assert.deepEqual([absent(pane2, '[data-member-chip] [data-partial="true"]'), chipVal(pane2, 'verifier')], [true, '3'])
  } finally {
    holdMatch = null; failMatch = null; env2.backend.handle = orig
    for (const go of held.splice(0)) go()
  }
})
