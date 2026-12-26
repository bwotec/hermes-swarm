// A polite status line says how many earlier posts stay hidden after a local Load earlier reveal, and nothing else moves it.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, fakeFeedLayout, member, openPane, scrollFeed, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const STATUS = '[data-board-earlier-status]'
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const statusText = (pane) => textOf(el(pane, STATUS))
const makePosts = (n) => Array.from({ length: n }, (_, i) => ({ author: i % 2 === 0 ? 'coordinator' : 'impl-1', text: `post ${i + 1}` }))

async function openBoard(posts, language = 'en') {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

async function loadFullHistory(pane) {
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  await click(el(pane, '[data-board-filter-toggle]'))
}

async function watch(pane, fn) {
  let fired = 0
  const observer = new window.MutationObserver(() => { fired += 1 })
  observer.observe(el(pane, STATUS), { childList: true, characterData: true, subtree: true })
  try { return await fn(() => fired) } finally { observer.disconnect() }
}

const earlierButton = (pane, load) => button(el(pane, '[data-board-earlier]'), load)

const LOCALES = [
  { language: 'en', load: 'Load earlier', many: '100 earlier posts not shown', one: '1 earlier post not shown', last: 'none stay older', none: 'No earlier posts', noneLoaded: 'All loaded earlier posts are shown' },
  { language: 'pt-BR', load: 'Carregar anteriores', many: '100 posts anteriores não exibidos', one: '1 post anterior não exibido', last: 'não resta nenhum', none: 'Nenhum post anterior', noneLoaded: 'Todos os posts anteriores carregados estão exibidos' },
]

for (const { language, load, many, one, last, none, noneLoaded } of LOCALES) {
  test(`${language}: a local reveal announces the hidden count, then that no loaded earlier post is left while history is incomplete`, async () => {
    const { env, pane } = await openBoard(makePosts(550), language)
    const status = el(pane, STATUS)
    assert.deepEqual([status.getAttribute('role'), status.getAttribute('aria-atomic'), statusText(pane)], ['status', 'true', ''])

    await click(earlierButton(pane, load))
    await click(earlierButton(pane, load))
    assert.equal(statusText(pane), '', 'pages fetched from the API do not use the reveal line')
    await click(el(pane, '[data-jump-latest]'))
    assert.equal(statusText(pane), '')

    env.clearCalls()
    await click(earlierButton(pane, load))
    assert.deepEqual([shownSeqs(pane)[0], statusText(pane)], [450, many])
    await click(earlierButton(pane, load))
    assert.deepEqual([shownSeqs(pane)[0], statusText(pane)], [350, noneLoaded])
    assert.equal(env.paths().filter((p) => p.includes('/messages')).length, 0, 'both reveals were local')

    await click(earlierButton(pane, load))
    assert.deepEqual([shownSeqs(pane)[0], statusText(pane)], [250, ''], 'an API page clears the reveal line')
  })

  test(`${language}: the reveal line says one post (singular) and then that none are left on a complete history`, async () => {
    const { pane } = await openBoard(makePosts(301), language)
    await loadFullHistory(pane)
    assert.equal(statusText(pane), '')
    await click(earlierButton(pane, load))
    assert.deepEqual([textOf(el(pane, '[data-board-earlier-count]')), statusText(pane)], [last, one])
    await click(earlierButton(pane, load))
    assert.deepEqual([shownSeqs(pane).at(-1), statusText(pane), pane.querySelector('[data-board-earlier]') === null], [1, none, true])
  })
}

test('arrivals and scroll-driven window moves never announce an earlier count', async () => {
  const posts = Array.from({ length: 350 }, (_, i) => ({ author: 'impl-1', text: `p${i + 1}` }))
  const { env, pane } = await openBoard(posts)
  await loadFullHistory(pane)

  await watch(pane, async (fired) => {
    env.backend.addPosts('sw1', 2, 'verifier')
    await env.tick()
    assert.deepEqual([fired(), statusText(pane)], [0, ''], 'arrivals at the newest edge stay silent')
  })

  await click(button(pane, 'Load earlier'))
  assert.deepEqual([shownSeqs(pane)[0], statusText(pane)], [252, '52 earlier posts not shown'])
  await watch(pane, async (fired) => {
    env.backend.addPosts('sw1', 3, 'verifier')
    await env.tick()
    assert.deepEqual([shownSeqs(pane)[0], fired(), statusText(pane)], [252, 0, '52 earlier posts not shown'], 'arrivals while reading leave the line alone')
  })

  fakeFeedLayout({ clientHeight: 300, postHeight: 100, fast: true })
  await click(button(pane, 'Load earlier'))
  assert.deepEqual([shownSeqs(pane).at(-1), statusText(pane)], [1, 'No earlier posts'])
  await scrollFeed(pane, 0)
  assert.equal(shownSeqs(pane)[0], 300, 'scrolling toward newer posts moved the window')
  assert.equal(statusText(pane), '', 'a scroll-driven move clears the line instead of announcing a new count')
  await scrollFeed(pane, 0)
  assert.equal(statusText(pane), '')
})
