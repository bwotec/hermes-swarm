// Board scope matching: boardScopeMatches and DOM scope bar, non-stacking scopes, i18n, and Clear.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, absent, button, cleanup, click, member, openPane, select, settle, setup, textOf, type } from './harness.mjs'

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
    await click(el(pane, `[data-board-category="${scope.kind}"]`))
    return
  }
  const chip = el(pane, `[data-member-chip="${scope.member}"]`)
  if (chip.getAttribute('aria-pressed') !== 'true') await click(chip)
  const kindSelect = el(pane, 'select[data-board-scope-kind]')
  if (kindSelect.value !== scope.kind) {
    await select(kindSelect, scope.kind)
    await settle()
  }
}

test('boardScopeMatches matches all 5 scopes using stored fields only', () => {
  assert.equal(typeof plugin.boardScopeMatches, 'function', 'boardScopeMatches must be exported')
  assert.deepEqual(FIXTURE.filter((m) => plugin.boardScopeMatches(m, null)).map((m) => m.seq), [1, 2, 3, 4, 5, 6])
  for (const row of SCOPE_TABLE) {
    const matched = FIXTURE.filter((m) => plugin.boardScopeMatches(m, row.scope)).map((m) => m.seq)
    assert.deepEqual(matched, row.seqs, JSON.stringify(row.scope))
  }
})

for (const [language, kindAria, filtersAria, clearText, searchOne, searchMany] of [
  ['en', 'Scope', 'Filters', 'Clear', '1 matching post', '2 matching posts'],
  ['pt-BR', 'Escopo', 'Filtros', 'Limpar', '1 post encontrado', '2 posts encontrados'],
]) {
  test(`${language}: DOM scopes, labels, counts (including .one), search-only bar, and Clear focus`, async () => {
    const { pane } = await openBoard(language)
    assert.equal(absent(pane, '[data-board-scope-bar]'), true, 'scope bar hidden initially')
    assert.equal(absent(pane, 'select[data-board-scope-kind]'), true, 'scope kind hidden without Member scope')

    for (const row of SCOPE_TABLE) {
      await applyScope(pane, row.scope)
      assert.deepEqual(shownSeqs(pane), row.seqs, `${language} ${JSON.stringify(row.scope)}`)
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
      const isMember = Boolean(row.scope.member)
      assert.equal(absent(pane, 'select[data-board-scope-kind]'), !isMember)
      if (isMember) assert.equal(el(pane, 'select[data-board-scope-kind]').getAttribute('aria-label'), kindAria)
    }

    // Clear with scope + search active empties both and returns focus to [data-board-filter-toggle].
    await type(el(pane, '[data-board-search]'), 'ship')
    assert.deepEqual(shownSeqs(pane), [5])
    await click(el(pane, 'button[data-board-scope-clear]'))
    assert.equal(absent(pane, '[data-board-scope-bar]'), true)
    assert.equal(el(pane, '[data-board-search]').value, '')
    assert.deepEqual(shownSeqs(pane), [1, 2, 3, 4, 5, 6])
    assert.equal(document.activeElement === el(pane, '[data-board-filter-toggle]'), true)

    // Search alone omits scope label, uses Filters aria-label, and singular/plural search counts.
    await type(el(pane, '[data-board-search]'), 'standalone')
    assert.deepEqual(shownSeqs(pane), [6])
    assert.equal(absent(pane, '[data-board-scope-label]'), true)
    assert.equal(el(pane, '[data-board-scope-bar]').getAttribute('aria-label'), filtersAria)
    assert.equal(textOf(el(pane, '[data-board-scope-count]')), searchOne)
    await type(el(pane, '[data-board-search]'), '@all')
    assert.deepEqual(shownSeqs(pane), [2, 3])
    assert.equal(textOf(el(pane, '[data-board-scope-count]')), searchMany)
  })
}

test('pressing a second chip or a category replaces the active scope without stacking', async () => {
  const { pane } = await openBoard('en')
  await click(el(pane, '[data-member-chip="impl-1"]'))
  await select(el(pane, 'select[data-board-scope-kind]'), 'from')
  await settle()
  assert.deepEqual(shownSeqs(pane), [3, 4])

  await click(el(pane, '[data-member-chip="verifier"]'))
  assert.equal(el(pane, '[data-member-chip="impl-1"]').getAttribute('aria-pressed'), 'false')
  assert.equal(el(pane, '[data-member-chip="verifier"]').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(shownSeqs(pane), [5])

  await click(el(pane, '[data-board-category="broadcast"]'))
  assert.equal(el(pane, '[data-member-chip="verifier"]').getAttribute('aria-pressed'), 'false')
  assert.equal(el(pane, '[data-board-category="broadcast"]').getAttribute('aria-pressed'), 'true')
  assert.equal(absent(pane, 'select[data-board-scope-kind]'), true)
  assert.deepEqual(shownSeqs(pane), [3])

  await click(el(pane, '[data-board-category="unaddressed"]'))
  assert.equal(el(pane, '[data-board-category="broadcast"]').getAttribute('aria-pressed'), 'false')
  assert.equal(el(pane, '[data-board-category="unaddressed"]').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(shownSeqs(pane), [1, 6])

  await click(el(pane, '[data-board-category="unaddressed"]'))
  assert.equal(absent(pane, '[data-board-scope-bar]'), true)
  assert.deepEqual(shownSeqs(pane), [1, 2, 3, 4, 5, 6])
})
