// The Board feed explains itself: a folded post opens on a click, a citation names its author, an empty result says
// why, Load earlier says how much it brings, and the text of a post keeps a reading measure.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, fakeFeedLayout, member, openPane, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}
const post = (pane, seq) => el(pane, `[data-seq="${seq}"]`)
const body = (pane, seq) => el(post(pane, seq), '[data-post-body]')
const folded = (pane, seq) => body(pane, seq).getAttribute('data-folded') === 'true'
const roster = [member('coordinator', { role: 'coordinator' }), member('coder-1', { option_hint: 'code' }), member('verifier', { role: 'verifier' })]

async function openBoard({ posts, language = 'en', members = roster }) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

// -- fold ----------------------------------------------------------------------------------------

const LONG = '@verifier see #1, then `#1`, and **the rest** with @verifier'
const foldLayout = () => fakeFeedLayout({ clientHeight: 600, clientWidth: 360, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq === 2 ? 400 : 40) })
const openFolded = async () => {
  foldLayout()
  const { pane } = await openBoard({
    posts: [
      { author: 'coordinator', text: 'start' },
      { author: 'coder-1', mentions: ['verifier'], text: LONG },
    ],
  })
  assert.equal(folded(pane, 2), true)
  return pane
}
const fire = (node, kind, at = {}) => act(async () => node.dispatchEvent(new window.MouseEvent(kind, { bubbles: true, clientX: 10, clientY: 10, ...at })))

test('a click on the folded text opens the post once, and Show less folds it again', async () => {
  const pane = await openFolded()
  await click(body(pane, 2))
  assert.equal(folded(pane, 2), false)
  assert.equal(el(post(pane, 2), '[data-post-fold]').getAttribute('aria-expanded'), 'true')
  await click(body(pane, 2))
  assert.equal(folded(pane, 2), false, 'an open post does not fold on a click')
  await click(el(post(pane, 2), '[data-post-fold]'))
  assert.equal(folded(pane, 2), true)
  await click(el(body(pane, 2), 'strong'))
  assert.equal(folded(pane, 2), false, 'formatted text is text')
})

test('a click on a #seq or a Mention, and a press that began on one, leave the post folded', async () => {
  const pane = await openFolded()
  await click(el(body(pane, 2), '[data-mention="verifier"]'))
  assert.equal(folded(pane, 2), true, 'Mention')
  await fire(el(body(pane, 2), '[data-seq-ref]'), 'pointerdown')
  await fire(body(pane, 2), 'click')
  assert.equal(folded(pane, 2), true, 'pressed on the #seq, released on the text')
  await click(el(body(pane, 2), '[data-seq-ref]'))
  assert.equal(folded(pane, 2), true, '#seq')
  for (const tag of ['a', 'button']) {
    const inside = document.createElement(tag)
    body(pane, 2).append(inside)
    await click(inside)
    assert.equal(folded(pane, 2), true, tag)
    inside.remove()
  }
})

test('a drag and the end of a text selection leave the post folded; the next plain click opens it', async () => {
  const pane = await openFolded()
  const text = body(pane, 2)
  await fire(text, 'pointerdown', { clientX: 10 })
  await fire(text, 'click', { clientX: 60 })
  assert.equal(folded(pane, 2), true, 'drag')
  const selection = window.getSelection()
  selection.selectAllChildren(text)
  await fire(text, 'pointerdown')
  await fire(text, 'click')
  assert.equal(folded(pane, 2), true, 'selection')
  selection.removeAllRanges()
  await fire(text, 'pointerdown', { clientX: 10 })
  await fire(text, 'click', { clientX: 12 })
  assert.equal(folded(pane, 2), false)
})

test('a post that is not long has no click of its own', async () => {
  const pane = await openFolded()
  await click(body(pane, 1))
  assert.equal(absent(post(pane, 1), '[data-post-fold]'), true)
  assert.equal(body(pane, 1).style.cursor, '')
})

// -- citations -----------------------------------------------------------------------------------

for (const [language, says] of [
  ['en', { job: '#1 by Coder @coder-1', system: '#2 by @system', lead: '#3 by Coordinator @coordinator' }],
  ['pt-BR', { job: '#1 de Coder @coder-1', system: '#2 de @system', lead: '#3 de Coordenador @coordinator' }],
]) {
  test(`${language}: a #seq says the job and the handle of its author, in the text and in Replies to`, async () => {
    const { pane } = await openBoard({
      language,
      posts: [
        { author: 'coder-1', text: 'done' },
        { author: 'system', kind: 'system', text: 'Swarm opened' },
        { author: 'coordinator', text: 'ok' },
        { author: 'verifier', text: 'read #1 and #2, not `#3`', refs: [1, 2, 3] },
      ],
    })
    const refs = [...post(pane, 4).querySelectorAll('[data-seq-ref]')]
    assert.deepEqual(refs.map((n) => n.getAttribute('data-seq-ref')), ['1', '2', '3'])
    assert.deepEqual(refs.map((n) => n.getAttribute('title')), [says.job, says.system, says.lead])
    assert.deepEqual(refs.map((n) => n.getAttribute('aria-label')), refs.map((n) => n.getAttribute('title')))
    assert.deepEqual(refs.map(textOf), ['#1', '#2', '#3'])
    assert.equal(textOf(el(body(pane, 4), 'code')), '#3', 'code has no citation')
    assert.equal(body(pane, 4).querySelectorAll('[data-seq-ref]').length, 2)
  })
}

test('a citation of a post that is not loaded keeps its name, and gets the author when the post loads', async () => {
  const posts = Array.from({ length: 250 }, (_, i) => ({ author: i % 2 ? 'coder-1' : 'verifier', text: i === 249 ? 'see #40' : `p${i + 1}` }))
  const { pane } = await openBoard({ posts })
  const ref = () => el(post(pane, 250), '[data-seq-ref]')
  assert.deepEqual([ref().getAttribute('title'), ref().getAttribute('aria-label'), textOf(ref())], [null, null, '#40'])
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  assert.equal(ref().getAttribute('title'), '#40 by Coder @coder-1')
})

// -- empty results -------------------------------------------------------------------------------

const POSTS = [
  { author: 'coordinator', mentions: ['coder-1'], text: 'start' },
  { author: 'coder-1', text: 'draft' },
]
const EMPTY = {
  en: {
    none: ['No posts yet', 'Posts by the Lead and the Members appear here.'],
    search: ['No posts match this search', 'Try other words, or clear the filters above.'],
    filter: ['No posts match these filters', 'Choose another Member, or clear the filters above.'],
    clear: 'Clear filters',
  },
  'pt-BR': {
    none: ['Nenhum post ainda', 'Os posts do Lead e dos Membros aparecem aqui.'],
    search: ['Nenhum post corresponde a esta busca', 'Tente outras palavras ou limpe os filtros acima.'],
    filter: ['Nenhum post corresponde a estes filtros', 'Escolha outro Membro ou limpe os filtros acima.'],
    clear: 'Limpar filtros',
  },
}

for (const [language, words] of Object.entries(EMPTY)) {
  test(`${language}: an empty Board, a search and a filter without a match each show one card with a hint`, async () => {
    const card = (pane) => {
      const cards = [...pane.querySelectorAll('[data-board-empty]')]
      assert.equal(cards.length, 1)
      const icon = el(cards[0], 'svg')
      assert.equal(icon.getAttribute('aria-hidden'), 'true')
      assert.deepEqual([...new Set([...icon.querySelectorAll('[stroke]')].map((n) => n.getAttribute('stroke')))], ['currentColor'])
      return [cards[0].getAttribute('data-board-empty'), textOf(el(cards[0], '[data-board-empty-title]')), textOf(el(cards[0], '[data-board-empty-hint]'))]
    }
    const clears = (pane) => [...pane.querySelectorAll('button')].filter((b) => textOf(b) === words.clear).length

    const nothing = await openBoard({ language, posts: [] })
    assert.deepEqual([card(nothing.pane), clears(nothing.pane)], [['none', ...words.none], 0])
    await cleanup()

    const { pane } = await openBoard({ language, posts: POSTS })
    assert.equal(absent(pane, '[data-board-empty]'), true)
    await type(el(pane, '[data-board-search]'), 'zebra')
    assert.deepEqual([card(pane), clears(pane)], [['search', ...words.search], 1])
    await click(el(pane, '[data-board-filter-toggle]'))
    await click(el(pane, '[data-member-chip="verifier"]'))
    assert.deepEqual([card(pane), clears(pane)], [['search', ...words.search], 1])
    await type(el(pane, '[data-board-search]'), '')
    assert.deepEqual([card(pane), clears(pane)], [['filter', ...words.filter], 1])
    await click(el(pane, '[data-board-scope-clear]'))
    assert.deepEqual([absent(pane, '[data-board-empty]'), clears(pane)], [true, 0])
  })
}

// -- Load earlier --------------------------------------------------------------------------------

const many = (n) => Array.from({ length: n }, (_, i) => ({ author: i % 2 ? 'coder-1' : 'coordinator', text: `p${i + 1}` }))
const earlierText = (pane) => textOf(el(pane, '[data-board-earlier] button'))
const spoken = (pane) => textOf(el(pane, '[data-board-earlier-status]'))
const pressEarlier = (pane) => click(el(pane, '[data-board-earlier] button'))
const loadAll = async (pane) => {
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  await click(el(pane, '[data-board-filter-toggle]'))
}

const EARLIER = {
  en: {
    whole: ['Load earlier · 100 posts, 101 stay older', '101 earlier posts not shown', 'Load earlier · 100 posts, 1 stays older', '1 earlier post not shown', 'Load earlier · 1 post, none stay older', 'No earlier posts'],
    page: ['Load earlier · up to 100 posts', 'Load earlier · up to 50 posts'],
    partial: ['Load earlier · 100 posts, at least 100 stay older', '100 earlier posts not shown', 'Load earlier · 100 posts, the rest is not loaded', 'All loaded earlier posts are shown'],
    failed: 'Earlier posts could not be loaded. Retry',
  },
  'pt-BR': {
    whole: ['Carregar anteriores · 100 posts, restam 101', '101 posts anteriores não exibidos', 'Carregar anteriores · 100 posts, resta 1', '1 post anterior não exibido', 'Carregar anteriores · 1 post, não resta nenhum', 'Nenhum post anterior'],
    page: ['Carregar anteriores · até 100 posts', 'Carregar anteriores · até 50 posts'],
    partial: ['Carregar anteriores · 100 posts, restam pelo menos 100', '100 posts anteriores não exibidos', 'Carregar anteriores · 100 posts, o resto não foi carregado', 'Todos os posts anteriores carregados estão exibidos'],
    failed: 'Não foi possível carregar os posts anteriores. Tentar novamente',
  },
}

for (const [language, words] of Object.entries(EARLIER)) {
  test(`${language}: Load earlier says how many posts come and how many stay older, and the live region says the same`, async () => {
    const { pane } = await openBoard({ language, posts: many(401) })
    await loadAll(pane)
    const said = []
    for (let i = 0; i < 3; i += 1) {
      said.push(earlierText(pane))
      await pressEarlier(pane)
      said.push(spoken(pane))
    }
    assert.deepEqual(said, words.whole)
    assert.equal(absent(pane, '[data-board-earlier]'), true)
  })

  test(`${language}: with partial history Load earlier names no total`, async () => {
    const { pane } = await openBoard({ language, posts: many(550) })
    assert.equal(earlierText(pane), words.page[0])
    await pressEarlier(pane)
    await pressEarlier(pane)
    await click(el(pane, '[data-jump-latest]'))
    const said = []
    for (let i = 0; i < 2; i += 1) {
      said.push(earlierText(pane))
      await pressEarlier(pane)
      said.push(spoken(pane))
    }
    assert.deepEqual(said, words.partial)
    await pressEarlier(pane)
    assert.equal(earlierText(pane), words.page[1])
  })

  test(`${language}: after a failure the same button says so, tells a screen reader, and retries`, async () => {
    const { env, pane } = await openBoard({ language, posts: many(401) })
    const { handle } = env.backend
    env.backend.handle = (url, opts) => {
      if (url.includes('/messages')) throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'down' } } })
      return handle(url, opts)
    }
    const control = el(pane, '[data-board-earlier] button')
    await click(control)
    assert.equal(el(pane, '[data-board-earlier] button') === control, true, 'one button')
    assert.equal(earlierText(pane), words.failed)
    assert.equal(pane.querySelectorAll('[data-board-earlier] button').length, 1)
    const status = el(pane, '[data-board-earlier] [role="status"]')
    assert.equal(words.failed.startsWith(textOf(status)), true)
    assert.equal(status.style.position, 'absolute', 'the words are on screen once')
    env.backend.handle = handle
    await click(control)
    assert.equal(el(pane, '[data-board-earlier]').getAttribute('data-state'), 'idle')
    assert.equal(Number([...pane.querySelectorAll('[data-seq]')].at(-1).getAttribute('data-seq')), 102)
  })
}

// -- measure -------------------------------------------------------------------------------------

test('the text of a post wraps at a reading measure, folded or open', async () => {
  const pane = await openFolded()
  assert.equal(body(pane, 1).style.maxWidth, '72ch')
  assert.equal(body(pane, 2).style.maxWidth, '72ch')
})
