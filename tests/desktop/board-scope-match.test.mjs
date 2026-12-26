// Board scope matching: boardScopeSplit and DOM scope bar, one choice per list, i18n, and Clear filters.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, absent, button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'
import { openScopeList, setMemberScope } from './board-scope.mjs'

afterEach(cleanup)

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]

// Hand-counted fixture: text-only @impl-1 (#1), @all + named Mention (#2), author's own broadcast (#3).
const FIXTURE = [
  { seq: 1, author: 'coordinator', text: 'plain text @impl-1 ignored', mentions: [], mention_all: false },
  { seq: 2, author: 'coordinator', text: '@all @verifier check', mentions: ['verifier'], mention_all: true },
  { seq: 3, author: 'impl-1', text: '@all build green', mentions: [], mention_all: true },
  { seq: 4, author: 'impl-1', text: '@verifier ready', mentions: ['verifier'], mention_all: false },
  { seq: 5, author: 'verifier', text: '@impl-1 ship it', mentions: ['impl-1'], mention_all: false },
  { seq: 6, author: 'coordinator', text: 'standalone note', mentions: [], mention_all: false },
]

const SCOPE_TABLE = [
  { scope: { kind: 'either', member: 'impl-1' }, seqs: [2, 3, 4, 5], en: ['From or to @impl-1', '4 posts by or to @impl-1'], 'pt-BR': ['De ou para @impl-1', '4 posts de ou para @impl-1'] },
  { scope: { kind: 'from', member: 'impl-1' }, seqs: [3, 4], en: ['From @impl-1', '2 posts by @impl-1'], 'pt-BR': ['De @impl-1', '2 posts de @impl-1'] },
  { scope: { kind: 'to', member: 'impl-1' }, seqs: [2, 3, 5], en: ['To @impl-1', '3 posts to @impl-1'], 'pt-BR': ['Para @impl-1', '3 posts para @impl-1'] },
  { scope: { kind: 'broadcast' }, seqs: [3], en: ['Broadcast only', '1 post to everyone only'], 'pt-BR': ['Só para todos', '1 post só para todos'] },
  { scope: { kind: 'unaddressed' }, seqs: [1, 6], en: ['Unaddressed', '2 posts with no recipient'], 'pt-BR': ['Sem destinatário', '2 posts sem destinatário'] },
  { scope: { kind: 'from', member: 'verifier' }, seqs: [5], en: ['From @verifier', '1 post by @verifier'], 'pt-BR': ['De @verifier', '1 post de @verifier'] },
]

const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))

async function openBoard(language = 'en') {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts: FIXTURE }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  await click(el(pane, '[data-board-filter-toggle]'))
  return { env, pane }
}

async function applyScope(pane, scope) {
  if (scope.kind === 'broadcast' || scope.kind === 'unaddressed') {
    await openScopeList(pane, 'either')
    await click(el(pane, `[data-board-category="${scope.kind}"]`))
    return
  }
  await setMemberScope(pane, scope.member, scope.kind)
}

const ANYONE = { either: null, to: null, muted: [], from: null }
/** Each single choice in the type that holds From, To and the mutes. */
const asScope = ({ kind, member: name }) => (name ? { ...ANYONE, [kind]: name } : { ...ANYONE, to: `*${kind}` })

test('boardScopeSplit matches all 5 single choices using stored fields only', () => {
  assert.equal(typeof plugin.boardScopeSplit, 'function', 'boardScopeSplit must be exported')
  assert.deepEqual(plugin.boardScopeSplit(FIXTURE, ANYONE).shown.map((m) => m.seq), [1, 2, 3, 4, 5, 6])
  for (const row of SCOPE_TABLE) {
    const { shown, hidden } = plugin.boardScopeSplit(FIXTURE, asScope(row.scope))
    assert.deepEqual([shown.map((m) => m.seq), hidden], [row.seqs, 0], JSON.stringify(row.scope))
  }
})

for (const [language, kindAria, filtersAria, clearText, searchOne, searchMany] of [
  ['en', 'Scope', 'Filters', 'Clear filters', '1 matching post', '2 matching posts'],
  ['pt-BR', 'Escopo', 'Filtros', 'Limpar filtros', '1 post encontrado', '2 posts encontrados'],
]) {
  test(`${language}: DOM scopes, labels, counts (including .one), search-only bar, and Clear focus`, async () => {
    const { pane } = await openBoard(language)
    assert.equal(absent(pane, '[data-board-scope-bar]'), true, 'scope bar hidden initially')
    const lists = el(pane, '[data-board-list]').closest('[role="group"]')
    assert.deepEqual([lists.getAttribute('role'), lists.getAttribute('aria-label')], ['group', kindAria])

    for (const row of SCOPE_TABLE) {
      await applyScope(pane, row.scope)
      assert.deepEqual(shownSeqs(pane), [...row.seqs].reverse(), `${language} ${JSON.stringify(row.scope)}`)
      const bar = el(pane, '[data-board-scope-bar]')
      const count = el(bar, '[data-board-scope-count]')
      assert.equal(el(pane, '[data-board-feed]').contains(bar), false, 'scope bar outside feed')
      assert.equal(bar.getAttribute('role'), 'group')
      assert.equal(bar.tabIndex, -1)
      assert.equal(bar.getAttribute('aria-label'), row[language][0])
      assert.equal(textOf(el(bar, '[data-board-scope-label]')), row[language][0])
      assert.equal(count.getAttribute('role'), 'status')
      assert.equal(count.getAttribute('aria-live'), null)
      assert.equal(textOf(count), row[language][1])
      assert.equal(textOf(el(bar, 'button[data-board-scope-clear]')), clearText)
    }

    // Clear with scope + search active empties both and returns focus to [data-board-filter-toggle].
    await type(el(pane, '[data-board-search]'), 'ship')
    assert.deepEqual(shownSeqs(pane), [5])
    await click(el(pane, 'button[data-board-scope-clear]'))
    assert.equal(absent(pane, '[data-board-scope-bar]'), true)
    assert.equal(el(pane, '[data-board-search]').value, '')
    assert.deepEqual(shownSeqs(pane), [6, 5, 4, 3, 2, 1])
    assert.equal(document.activeElement === el(pane, '[data-board-filter-toggle]'), true)

    // Search alone omits scope label, uses Filters aria-label, and singular/plural search counts.
    await type(el(pane, '[data-board-search]'), 'standalone')
    assert.deepEqual(shownSeqs(pane), [6])
    assert.equal(absent(pane, '[data-board-scope-label]'), true)
    assert.equal(el(pane, '[data-board-scope-bar]').getAttribute('aria-label'), filtersAria)
    assert.equal(textOf(el(pane, '[data-board-scope-count]')), searchOne)
    await type(el(pane, '[data-board-search]'), '@all')
    assert.deepEqual(shownSeqs(pane), [3, 2])
    assert.equal(textOf(el(pane, '[data-board-scope-count]')), searchMany)
  })
}

test('pressing a second chip of a list replaces its choice, and a category in "From or to" replaces every choice', async () => {
  const { pane } = await openBoard('en')
  await openScopeList(pane, 'from')
  await click(el(pane, '[data-member-chip="impl-1"]'))
  assert.deepEqual(shownSeqs(pane), [4, 3])

  await click(el(pane, '[data-member-chip="verifier"]'))
  assert.equal(el(pane, '[data-member-chip="impl-1"]').getAttribute('aria-pressed'), 'false')
  assert.equal(el(pane, '[data-member-chip="verifier"]').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(shownSeqs(pane), [5])

  await openScopeList(pane, 'either')
  await click(el(pane, '[data-board-category="broadcast"]'))
  assert.equal(el(pane, '[data-board-category="broadcast"]').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(shownSeqs(pane), [3])

  await click(el(pane, '[data-board-category="unaddressed"]'))
  assert.equal(el(pane, '[data-board-category="broadcast"]').getAttribute('aria-pressed'), 'false')
  assert.equal(el(pane, '[data-board-category="unaddressed"]').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(shownSeqs(pane), [6, 1])

  await click(el(pane, '[data-board-category="unaddressed"]'))
  assert.equal(absent(pane, '[data-board-scope-bar]'), true)
  assert.deepEqual(shownSeqs(pane), [6, 5, 4, 3, 2, 1])
})
