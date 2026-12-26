// With a large roster the Member chips scroll inside a bounded list, so Broadcast only and Unaddressed
// stay right under it in the filter panel. Tab order and accessible names stay as they were.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const NAMES = ['coordinator', ...Array.from({ length: 29 }, (_, i) => `impl-${String(i + 1).padStart(2, '0')}`)]
const roster = NAMES.map((name, i) => member(name, i === 0 ? { role: 'coordinator' } : {}))
const posts = NAMES.map((name, i) => ({ author: name, text: `post ${i + 1}`, mentions: [], mention_all: false }))
const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}

const LOCALES = [
  ['en', 'Board', ['Broadcast only', 'Unaddressed']],
  ['pt-BR', 'Board', ['Só para todos', 'Sem destinatário']],
]

for (const [language, boardTab, categoryNames] of LOCALES) {
  test(`${language}: 30 Members scroll inside a bounded chip list; both category chips follow it, in tab order`, async () => {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, boardTab))
    await click(el(pane, '[data-board-filter-toggle]'))
    const panel = el(pane, '[data-board-filter-panel]')

    const chips = [...panel.querySelectorAll('[data-member-chip]')]
    assert.deepEqual(chips.map((c) => c.getAttribute('data-member-chip')), NAMES, 'every Member has a chip, in roster order')
    const list = chips[0].parentElement
    assert.equal(chips.every((c) => c.parentElement === list), true, 'the Member chips share one list')
    assert.equal(list.style.overflowY, 'auto', 'the Member chip list scrolls inside itself')
    assert.match(list.style.maxHeight, /^\d+(\.\d+)?rem$/, 'the Member chip list has a bounded height')

    const categories = [...panel.querySelectorAll('[data-board-category]')]
    assert.deepEqual(categories.map((c) => c.getAttribute('data-board-category')), ['broadcast', 'unaddressed'])
    assert.equal(categories.some((c) => list.contains(c)), false, 'the category chips sit outside the scrolling list')
    assert.deepEqual(categories.map((c) => [textOf(c), c.getAttribute('aria-label')]), categoryNames.map((n) => [n, null]), 'names unchanged')

    const order = [...panel.querySelectorAll('button, select')].map(
      (c) =>
        c.getAttribute('data-member-chip') ??
        c.getAttribute('data-board-category') ??
        c.getAttribute('data-board-list') ??
        (c.hasAttribute('data-board-follow') ? 'follow' : c.hasAttribute('data-board-anyone') ? 'anyone' : '?'),
    )
    assert.deepEqual(
      order,
      ['follow', 'from', 'to', 'either', 'muted', 'anyone', ...NAMES, 'broadcast', 'unaddressed'],
      'tab order: Follow, the four lists, Anyone, Member chips, then categories',
    )
    assert.equal(chips.concat(categories).every((c) => c.tabIndex === 0), true, 'every chip stays a Tab stop')
  })
}
