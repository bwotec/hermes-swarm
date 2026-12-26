// What a work link says once GitHub answered: icon, colour, name and card. The answers are in the shape of
// docs/operations.md. Never pass a DOM node to assert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, mount, textOf } from './harness.mjs'
import { commit, issue, linksOf, openWork, pull, shownOf } from './member-work-backend.mjs'
import { compositeOver, contrastRatio, DESKTOP_THEME_DATA, resolveCssColor, withDesktopTheme } from './theme-contrast.mjs'

afterEach(cleanup)

const NOW = 1_800_000_600
const swarm = { members: [member('coder-1')] }
const SHA = '9f1df0b27c1e4a5d8b3f6a7c9e0d1b2a3c4d5e6f'
const facts = { author: 'ana', at: NOW - 7 * 60 }
const flow = { ...facts, head: 'feat/empty-file', base: 'main', additions: 972, deletions: 132 }
const ITEMS = [
  pull(45, { state: 'open', title: 'P open', ...flow }),
  pull(44, { state: 'draft', title: 'P draft', ...flow }),
  pull(43, { state: 'merged', title: 'P merged', ...flow }),
  pull(42, { state: 'closed', title: 'P closed', ...flow }),
  issue(33, { state: 'open', title: 'I open', ...facts, pull_request: 45 }),
  issue(32, { state: 'closed', title: 'I closed', ...facts, pull_request: 43 }),
  issue(31, { state: 'not_planned', title: 'I not', ...facts, author: null, pull_request: null }),
  commit(SHA, { state: 'pushed', title: 'C one', confirmed: true, ...facts, pull_request: 43 }),
]

/** The links of coder-1, all of them, after GitHub answered with `items`. */
async function answered(items, options = {}) {
  const opened = await openWork({ now: NOW, swarm, plain: { 'coder-1': [issue(33)] }, github: { 'coder-1': items }, ...options })
  const more = opened.pane.querySelector('[data-work-more]')
  if (more) await click(more)
  return { ...opened, links: linksOf(opened.pane, 'coder-1') }
}

/** The card of each of `items`, mounted outside the pane as the host does. */
async function cardsOf(items, language = 'en') {
  const { env } = await answered(items, { language })
  const labels = new Map(env.fake.tipLabels.filter((label) => label?.props?.item).map((label) => [label.props.item.url, label]))
  const cards = []
  for (const { url } of items) cards.push(await mount(labels.get(url)))
  return cards
}

test('the answer of GitHub fills the line, and each state is told in the name of its link', async () => {
  const words = {
    en: ['Open', 'Draft', 'Merged', 'Closed', 'Open', 'Closed', 'Not planned'],
    'pt-BR': ['Aberto', 'Rascunho', 'Mesclado', 'Fechado', 'Aberta', 'Fechada', 'Não planejada'],
  }
  for (const [language, said] of Object.entries(words)) {
    const { env, pane, links } = await answered(ITEMS, { language })
    assert.deepEqual(shownOf(pane, 'coder-1'), ['45', '44', '43', '42', '33', '32', '31', '9f1df0b'])
    assert.deepEqual(links.map((link) => link.getAttribute('aria-label')), [
      `Pull request 45, ${said[0]}, P open`,
      `Pull request 44, ${said[1]}, P draft`,
      `Pull request 43, ${said[2]}, P merged`,
      `Pull request 42, ${said[3]}, P closed`,
      `Issue 33, ${said[4]}, I open`,
      `Issue 32, ${said[5]}, I closed`,
      `Issue 31, ${said[6]}, I not`,
      'Commit 9f1df0b, C one',
    ])
    await cleanup()
    env.unload()
  }
})

test('every state of a kind has a shape of its own, and the same shape without an answer is quiet', async () => {
  const { links } = await answered(ITEMS)
  const shape = (link) => link.querySelector('svg > path').getAttribute('d')
  assert.equal(new Set(links.map(shape)).size, links.length)
  await cleanup()
  const plain = await openWork({ swarm, plain: { 'coder-1': [issue(33), pull(45)] } })
  const inks = linksOf(plain.pane, 'coder-1').map((link) => link.querySelector('svg > path').style.stroke)
  assert.deepEqual(inks, Array(2).fill('var(--portal-pr-draft-ink, var(--ui-text-secondary))'))
})

for (const mode of DESKTOP_THEME_DATA.modes) {
  test(`every icon and every word of a state is readable on its surface (${mode.id})`, async () => {
    const { links } = await answered(ITEMS)
    const icons = links.map((link) => [...link.querySelectorAll('svg > path')].map((path) => [path.style.stroke, Number(path.style.opacity || 1)]))
    await cleanup()
    const words = []
    for (const [i, card] of (await cardsOf(ITEMS)).entries()) {
      const item = ITEMS[i]
      const word = card.querySelector('[data-work-word]')
      const tint = word.querySelector('span')
      if (tint) words.push([item.state, word.style.color, tint.style.background, Number(tint.style.opacity)])
      for (const el of card.querySelectorAll('[data-work-facts] > span')) if (/^[+−]/.test(textOf(el))) words.push([textOf(el), el.style.color, null, 0])
    }
    assert.equal(words.length, 7 + 8)
    withDesktopTheme(mode, () => {
      const color = (value) => resolveCssColor(value, document.body)
      const page = color('var(--ui-bg-chrome)')
      const surface = (value) => compositeOver(color(value), page)
      const thin = ([r, g, b, a], opacity) => [r, g, b, a * opacity]
      const card = surface('var(--portal-surface-elevated, var(--ui-bg-elevated))')
      for (const [i, layers] of icons.entries()) {
        for (const ground of [page, surface('var(--ui-row-hover-background)'), card]) {
          const drawn = layers.reduce((under, [stroke, opacity]) => compositeOver(thin(color(stroke), opacity), under), ground)
          assert.ok(contrastRatio(drawn, ground) >= 3, `${ITEMS[i].kind} ${ITEMS[i].state}: ${contrastRatio(drawn, ground).toFixed(2)}`)
        }
      }
      for (const [what, ink, tint, opacity] of words) {
        const ground = tint ? compositeOver(thin(color(tint), opacity), card) : card
        const ratio = contrastRatio(compositeOver(color(ink), ground), ground)
        assert.ok(ratio >= 4.5, `${what}: ${ratio.toFixed(2)}`)
      }
    })
  })
}

test('the card says state, number, repository, title, author and time, and the facts of each kind', async () => {
  const cards = await cardsOf(ITEMS)
  assert.equal(textOf(cards[2]), 'Merged 43 acme/appP mergedfeat/empty-file → main@ana · 7 min. ago +972 −132')
  assert.equal(textOf(cards[4]), `Open 33 acme/appI open@ana · 7 min. ago · PR ${45}`)
  assert.equal(textOf(cards[5]), `Closed 32 acme/appI closed@ana · 7 min. ago · closed by PR ${43}`)
  assert.equal(textOf(cards[6]), 'Not planned 31 acme/appI not7 min. ago')
  assert.equal(textOf(cards[7]), `Commit 9f1df0b acme/appC one@ana · 7 min. ago · in PR ${43}`)
})

test('the card speaks Portuguese and names its language, because the host shows it outside the pane', async () => {
  const cards = await cardsOf(ITEMS, 'pt-BR')
  assert.equal(textOf(cards[5]), `Fechada 32 acme/appI closed@ana · há 7 min. · fechada pelo PR ${43}`)
  assert.equal(textOf(cards[7]).endsWith(`no PR ${43}`), true)
  assert.equal(cards[5].firstElementChild.getAttribute('lang'), 'pt-BR')
})

test('a link that GitHub said nothing about has a card with its address and no state', async () => {
  const [card] = await cardsOf([issue(9)])
  assert.equal(textOf(card), 'Issue 9 acme/apphttps://github.com/acme/app/issues/9')
})

test('a title is only text, and a fact that is missing leaves nothing behind', async () => {
  const [card] = await cardsOf([pull(7, { state: 'open', title: '<img src=x onerror=alert(1)> **bold**', author: null, at: null, head: null, base: null, additions: null, deletions: null })])
  assert.equal(textOf(card.querySelector('[data-work-title]')), '<img src=x onerror=alert(1)> **bold**')
  assert.equal(absent(card, 'img'), true)
  assert.equal(textOf(card), 'Open 7 acme/app<img src=x onerror=alert(1)> **bold**')
})

test('commits are ordered by the time that GitHub gives', async () => {
  const at = (sha, seconds) => commit(sha.repeat(40), { state: 'pushed', title: sha, confirmed: true, at: seconds })
  const { pane } = await answered([at('b', NOW - 50), at('a', NOW - 10), at('c', NOW - 99)])
  assert.deepEqual(shownOf(pane, 'coder-1'), ['aaaaaaa', 'bbbbbbb', 'ccccccc'])
})
