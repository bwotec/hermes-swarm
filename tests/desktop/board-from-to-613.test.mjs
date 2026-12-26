// Board filters: From and To at the same time, several muted senders, how many posts they hide, and one Clear filters.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  PLUGIN_PATH, absent, button, buttons, cleanup, click, member, memberRow, openPane, settle, setup, textOf, type,
} from './harness.mjs'

afterEach(cleanup)

const { boardChipCounts, boardScopeSplit, boardScopeWith } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const roster = [
  member('coordinator', { role: 'coordinator' }),
  member('coder-1', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'done' }),
  member('coder-2'),
  member('verifier', { role: 'verifier' }),
]
const NAMES = roster.map((m) => m.name)
const post = (author, text, mentions = [], mention_all = false) => ({ author, text, mentions, mention_all })
const FIXTURE = [
  post('coordinator', '@coder-1 start', ['coder-1']), // 1
  post('coder-1', '@verifier ready', ['verifier']), // 2
  post('verifier', '@coder-1 REJECT', ['coder-1']), // 3
  post('verifier', '@coder-2 ACCEPT', ['coder-2']), // 4
  post('verifier', '@all freeze', [], true), // 5
  post('verifier', 'checking, will tell @coder-1 in text only'), // 6
  post('coder-2', '@coder-1 @verifier rebased', ['coder-1', 'verifier']), // 7
  post('coordinator', '@all @coder-1 merge window', ['coder-1'], true), // 8
  post('coder-1', '@coder-1 note to self', ['coder-1']), // 9
  post('coordinator', 'standalone'), // 10
]

const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq'))).reverse()
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const openList = (pane, list) => click(el(pane, `[data-board-list="${list}"]`))
const listValue = (pane, list) => textOf(el(pane, `[data-board-list="${list}"] [data-board-list-value]`))
const listValues = (pane) => ['either', 'to', 'muted', 'from'].map((list) => listValue(pane, list))
const chip = (pane, name) => el(pane, `[data-member-chip="${name}"]`)
const chipNumber = (pane, name) => Number(textOf(chip(pane, name)).slice(name.length))
const pressed = (node) => node.getAttribute('aria-pressed') === 'true'
const hiddenText = (pane) => textOf(pane.querySelector('[data-board-scope-hidden]'))
const togglePanel = (pane) => click(el(pane, '[data-board-filter-toggle]'))

/** Sets the picks through the panel; a value is a Member, `broadcast`, `unaddressed` or null for anyone. */
async function pick(pane, list, value) {
  await openList(pane, list)
  const target =
    value === null
      ? '[data-board-anyone]'
      : value === 'broadcast' || value === 'unaddressed'
        ? `[data-board-category="${value}"]`
        : `[data-member-chip="${value}"]`
  if (!pressed(el(pane, target))) await click(el(pane, target))
}

async function openBoard({ posts = FIXTURE, language = 'en', members = roster, panel = true } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(el(pane, '[data-tab="board"]'))
  if (panel) await togglePanel(pane)
  return { env, pane }
}

// Written by hand from the fixture. A post for @all reaches every Member; a name only in the text reaches nobody.
const PAIRS = [
  ['verifier', 'coder-1', [3, 5]],
  ['verifier', 'coder-2', [4, 5]],
  ['verifier', 'broadcast', [5]],
  ['verifier', 'unaddressed', [6]],
  ['verifier', null, [3, 4, 5, 6]],
  ['coordinator', 'coder-1', [1, 8]],
  ['coordinator', 'coder-2', [8]],
  ['coordinator', 'broadcast', []],
  ['coordinator', 'unaddressed', [10]],
  ['coder-1', 'coder-1', [9]],
  ['coder-2', 'verifier', [7]],
  [null, 'coder-1', [1, 3, 5, 7, 8, 9]],
  [null, 'broadcast', [5]],
  [null, null, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
]

test('From and To are two choices: each pair shows exactly the posts by the one that reach the other', async () => {
  const { pane } = await openBoard()
  for (const [from, to, seqs] of PAIRS) {
    await pick(pane, 'from', from)
    await pick(pane, 'to', to)
    assert.deepEqual(shownSeqs(pane), seqs, `From ${from}, To ${to}`)
  }
  // The other order gives the same posts.
  for (const [from, to, seqs] of [...PAIRS].reverse()) {
    await pick(pane, 'to', to)
    await pick(pane, 'from', from)
    assert.deepEqual(shownSeqs(pane), seqs, `To ${to}, From ${from}`)
  }
})

for (const [language, says] of [
  ['en', {
    lists: ['Anyone', '@coder-1', 'No one', '@verifier'],
    label: 'From @verifier · To @coder-1',
    count: '2 matching posts',
    chip: '1 post by @coordinator · To @coder-2',
    everyone: 'From @verifier · Broadcast only',
    group: 'From',
  }],
  ['pt-BR', {
    lists: ['Qualquer um', '@coder-1', 'Ninguém', '@verifier'],
    label: 'De @verifier · Para @coder-1',
    count: '2 posts encontrados',
    chip: '1 post de @coordinator · Para @coder-2',
    everyone: 'De @verifier · Só para todos',
    group: 'De',
  }],
]) {
  test(`${language}: the panel and the line under it name both choices, and a chip names the other one`, async () => {
    const { pane } = await openBoard({ language })
    await pick(pane, 'from', 'verifier')
    await pick(pane, 'to', 'coder-1')
    assert.deepEqual(listValues(pane), says.lists)
    assert.equal(textOf(el(pane, '[data-board-scope-label]')), says.label)
    assert.equal(el(pane, '[data-board-scope-bar]').getAttribute('aria-label'), says.label)
    assert.equal(textOf(el(pane, '[data-board-scope-count]')), says.count)
    await pick(pane, 'to', 'coder-2')
    await openList(pane, 'from')
    assert.equal(chip(pane, 'coordinator').parentElement.getAttribute('aria-label'), says.group)
    assert.deepEqual(['title', 'aria-label'].map((name) => chip(pane, 'coordinator').getAttribute(name).split('\n')[0]), [says.chip, says.chip])
    await pick(pane, 'to', 'broadcast')
    assert.equal(textOf(el(pane, '[data-board-scope-label]')), says.everyone)
  })
}

test('"From or to" replaces both choices, and a From or a To choice ends it', async () => {
  const { pane } = await openBoard()
  await pick(pane, 'from', 'verifier')
  await pick(pane, 'to', 'coder-1')
  await pick(pane, 'either', 'coder-2')
  assert.deepEqual(shownSeqs(pane), [4, 5, 7, 8])
  assert.deepEqual(listValues(pane), ['@coder-2', 'Anyone', 'No one', 'Anyone'])
  await pick(pane, 'to', 'verifier')
  assert.deepEqual(shownSeqs(pane), [2, 5, 7, 8])
  assert.deepEqual(listValues(pane), ['Anyone', '@verifier', 'No one', 'Anyone'])
  await pick(pane, 'either', 'unaddressed')
  assert.deepEqual(shownSeqs(pane), [6, 10])
  await click(el(pane, '[data-board-category="unaddressed"]'))
  assert.equal(shownSeqs(pane).length, 10, 'a second press takes the choice off')
})

// Every choice, mute and list over the fixture: what a press shows is compared with the number the chip had before it.
test('the number on a chip is what the press shows, and in Muted what it hides, for every list, choice and mute', () => {
  const messages = FIXTURE.map((m, i) => ({ ...m, seq: i + 1 }))
  const anyone = { either: null, to: null, muted: [], from: null }
  const whos = [null, ...NAMES]
  const scopes = [
    ...NAMES.map((name) => ({ ...anyone, either: name })),
    ...whos.flatMap((sender) => [...whos, '*broadcast', '*unaddressed'].map((to) => ({ ...anyone, to, from: sender }))),
  ].flatMap((scope) => [[], ['verifier'], ['coder-2', 'coordinator'], NAMES].map((names) => {
    const muted = names.filter((name) => name !== scope.either && name !== scope.from)
    return { ...scope, muted }
  }))
  let checked = 0
  for (const scope of scopes) {
    const before = boardScopeSplit(messages, scope)
    for (const list of ['either', 'to', 'muted', 'from']) {
      const { counts, all } = boardChipCounts(messages, scope, list)
      for (const name of NAMES) {
        const number = all + (counts.get(name) ?? 0)
        const after = boardScopeSplit(messages, boardScopeWith(scope, list, name))
        const where = JSON.stringify({ scope, list, name })
        if (list !== 'muted') assert.equal(number, after.shown.length, where)
        else if (scope.muted.includes(name)) assert.equal(number, after.shown.length - before.shown.length, where)
        else if (scope.either !== name && scope.from !== name) assert.equal(number, after.hidden - before.hidden, where)
        checked += 1
      }
    }
  }
  assert.equal(checked, scopes.length * 16)
})

test('with From, To and a mute on, each chip of the panel shows its number', async () => {
  const { pane } = await openBoard()
  const numbers = {}
  await pick(pane, 'muted', 'coder-2')
  await pick(pane, 'from', 'verifier')
  await pick(pane, 'to', 'coder-1')
  for (const list of ['either', 'to', 'muted', 'from']) {
    await openList(pane, list)
    numbers[list] = NAMES.map((name) => chipNumber(pane, name))
  }
  assert.deepEqual(numbers, { either: [4, 6, 4, 6], to: [1, 2, 2, 1], muted: [0, 0, 0, 2], from: [2, 1, 1, 2] })
})

for (const [language, says] of [
  ['en', { one: ['Muted: @coordinator', '3 posts hidden'], two: ['Muted: @coder-2, @coordinator', '4 posts hidden'], three: 'Muted: @coder-1, @coder-2 +1', single: '1 post hidden', noOne: 'No one' }],
  ['pt-BR', { one: ['Silenciados: @coordinator', '3 posts ocultos'], two: ['Silenciados: @coder-2, @coordinator', '4 posts ocultos'], three: 'Silenciados: @coder-1, @coder-2 +1', single: '1 post oculto', noOne: 'Ninguém' }],
]) {
  test(`${language}: two muted senders disappear, the line says who and how many, and both survive a poll and a tab round trip`, async () => {
    const { env, pane } = await openBoard({ language })
    await pick(pane, 'muted', 'coordinator')
    assert.deepEqual(shownSeqs(pane), [2, 3, 4, 5, 6, 7, 9])
    assert.equal(textOf(el(pane, '[data-board-scope-muted]')), says.one.join(' · '))
    await click(chip(pane, 'coder-2'))
    const quiet = [2, 3, 4, 5, 6, 9]
    assert.deepEqual(shownSeqs(pane), quiet)
    assert.equal(textOf(el(pane, '[data-board-scope-muted]')), says.two.join(' · '))
    assert.equal(listValue(pane, 'muted'), '2')
    assert.equal(absent(pane, '[data-board-scope-count]'), true, 'a mute alone claims no matching posts')

    env.backend.addPost('sw1', post('coder-2', 'noise'))
    env.backend.addPost('sw1', post('coder-1', 'signal'))
    await env.tick()
    assert.deepEqual(shownSeqs(pane), [...quiet, 12], 'the poll keeps the mutes')
    assert.match(hiddenText(pane), /^5 /)

    await click(el(pane, '[data-tab="overview"]'))
    await click(el(pane, '[data-tab="board"]'))
    assert.deepEqual(shownSeqs(pane), [...quiet, 12], 'the tab round trip keeps the mutes')
    assert.match(hiddenText(pane), /^5 /)
    assert.equal(pressed(el(pane, '[data-board-list="muted"]')), true, 'the open list stays too')

    await click(chip(pane, 'coder-1'))
    assert.equal(textOf(el(pane, '[data-board-scope-muted]')).split(' · ')[0], says.three)
    await click(el(pane, '[data-board-anyone]'))
    assert.deepEqual([shownSeqs(pane).length, listValue(pane, 'muted')], [12, says.noOne])
    assert.equal(absent(pane, '[data-board-scope-bar]'), true)

    // The hidden number counts only the posts the other choices would show.
    await pick(pane, 'muted', 'coordinator')
    await pick(pane, 'to', 'coder-2')
    assert.deepEqual([shownSeqs(pane), hiddenText(pane)], [[4, 5], says.single])
  })
}

test('a picked sender is never muted: the later choice wins', async () => {
  const { pane } = await openBoard()
  await pick(pane, 'muted', 'verifier')
  await pick(pane, 'from', 'verifier')
  assert.deepEqual([shownSeqs(pane), listValue(pane, 'muted')], [[3, 4, 5, 6], 'No one'])
  await pick(pane, 'muted', 'verifier')
  assert.deepEqual([shownSeqs(pane), listValue(pane, 'from')], [[1, 2, 7, 8, 9, 10], 'Anyone'])
})

test('a #seq jump shows a muted post, and Back to filter brings the mutes back; a visible target keeps them', async () => {
  const posts = [...FIXTURE, post('coder-1', 'see #4 and #2')]
  const { pane } = await openBoard({ posts })
  await pick(pane, 'muted', 'verifier')
  await pick(pane, 'muted', 'coder-2')

  await click(el(pane, '[data-seq="11"] [data-seq-ref="2"]'))
  assert.equal(el(pane, '[data-seq="2"]').getAttribute('data-focused'), 'true')
  assert.match(hiddenText(pane), /^5 /, 'a visible target keeps the mutes')

  await click(el(pane, '[data-seq="11"] [data-seq-ref="4"]'))
  assert.equal(el(pane, '[data-seq="4"]').getAttribute('data-focused'), 'true', 'the muted target is shown')
  assert.match(textOf(el(pane, '[data-board-jump-notice]')), /Filter cleared to show #4\./)
  await click(el(pane, '[data-board-jump-action="back"]'))
  assert.deepEqual([shownSeqs(pane), hiddenText(pane)], [[1, 2, 8, 9, 10, 11], '5 posts hidden'])
})

test('a jump from another tab shows a muted post, and keeps the mutes when they do not hide it', async () => {
  const { pane } = await openBoard()
  await pick(pane, 'muted', 'verifier')
  await pick(pane, 'from', 'coordinator')
  await type(el(pane, '[data-board-search]'), 'merge')
  await click(el(pane, '[data-tab="overview"]'))
  await click(el(pane, '[data-preview-seq="2"]'))
  assert.equal(el(pane, '[data-seq="2"]').getAttribute('data-focused'), 'true')
  assert.deepEqual(
    [el(pane, '[data-board-search]').value, absent(pane, '[data-board-scope-label]'), shownSeqs(pane), hiddenText(pane)],
    ['', true, [1, 2, 7, 8, 9, 10], '4 posts hidden'],
    'search and From are dropped as before, the mute stays',
  )

  await togglePanel(pane)
  await pick(pane, 'muted', 'coder-1')
  await click(el(pane, '[data-tab="overview"]'))
  await click(el(pane, '[data-preview-seq="2"]'))
  assert.equal(el(pane, '[data-seq="2"]').getAttribute('data-focused'), 'true')
  assert.match(textOf(el(pane, '[data-board-jump-notice]')), /Back to filter/)
})

test('Posts on a Members row shows every post by that Member: it lifts its mute and drops search and To, other mutes stay', async () => {
  const { pane } = await openBoard()
  await pick(pane, 'to', 'coder-2')
  await pick(pane, 'muted', 'verifier')
  await pick(pane, 'muted', 'coordinator')
  await type(el(pane, '[data-board-search]'), 'ACCEPT')
  await click(el(pane, '[data-tab="members"]'))
  await click(button(memberRow(pane, 'verifier'), 'Posts'))
  assert.deepEqual(shownSeqs(pane), [3, 4, 5, 6])
  assert.equal(textOf(el(pane, '[data-board-scope-label]')), 'From @verifier')
  assert.equal(textOf(el(pane, '[data-board-scope-muted]')), 'Muted: @coordinator · 0 posts hidden')
  assert.deepEqual([pressed(el(pane, '[data-board-list="from"]')), pressed(chip(pane, 'verifier'))], [true, true])
})

test('one Clear filters resets From, To, mutes and search, with posts on screen and without', async () => {
  const { pane } = await openBoard()
  for (const words of ['re', 'nothing-matches-this']) {
    await pick(pane, 'from', 'coder-2')
    await pick(pane, 'to', 'verifier')
    await pick(pane, 'muted', 'coordinator')
    await type(el(pane, '[data-board-search]'), words)
    assert.deepEqual(shownSeqs(pane), words === 're' ? [7] : [])
    assert.equal(absent(pane, '[data-board-no-match]'), words === 're')
    const clear = buttons(pane).filter((b) => textOf(b) === 'Clear filters')
    assert.equal(clear.length, 1, 'one control')
    await click(clear[0])
    assert.deepEqual(shownSeqs(pane), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    assert.equal(el(pane, '[data-board-search]').value, '')
    assert.deepEqual(listValues(pane), ['Anyone', 'Anyone', 'No one', 'Anyone'])
    assert.equal(absent(pane, '[data-board-scope-bar]'), true)
    assert.equal(absent(pane, '[data-filter-dot]'), true)
    assert.equal(document.activeElement === el(pane, '[data-board-filter-toggle]'), true)
  }
})

test('a mute alone loads no history and says that its number is partial; a choice loads it', async () => {
  const posts = Array.from({ length: 450 }, (_, i) => post(['coder-1', 'coder-2', 'verifier'][i % 3], `p ${i + 1}`, i % 3 === 2 ? ['coder-1'] : []))
  const { env, pane } = await openBoard({ posts })
  env.clearCalls()
  await pick(pane, 'muted', 'coder-2')
  assert.deepEqual(messagesCalls(env), [])
  assert.match(hiddenText(pane), /^67 posts hidden$/)
  assert.equal(textOf(el(pane, '[data-board-scope-partial]')), 'partial: 2 of 5 pages')

  const orig = env.backend.handle
  env.backend.handle = (p, o) => {
    if (p.includes('/messages')) throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'down' } } })
    return orig(p, o)
  }
  await pick(pane, 'to', 'coder-1')
  await openList(pane, 'from')
  assert.equal(textOf(chip(pane, 'verifier')), 'verifier 67+')
  assert.equal(chip(pane, 'verifier').title.split('\n')[0], 'At least 67 posts by @verifier · To @coder-1')
  env.backend.handle = orig
  await click(el(pane, '[data-board-resume-history]'))
  await settle()
  assert.equal(chip(pane, 'verifier').title.split('\n')[0], '150 posts by @verifier · To @coder-1')
  assert.equal(absent(pane, '[data-board-scope-partial]'), true)
  await pick(pane, 'to', null)
  assert.equal(hiddenText(pane), '150 posts hidden')
})

test('90 Members share one bounded list; the ones already picked come first when it opens, and "Anyone" is always at the top', async () => {
  const names = Array.from({ length: 89 }, (_, i) => `coder-${String(i + 1).padStart(2, '0')}`)
  const members = [member('coordinator', { role: 'coordinator' }), ...names.map((name) => member(name))]
  const { env, pane } = await openBoard({ members, posts: names.map((name) => post(name, '@coordinator hi', ['coordinator'])) })
  const order = () => [...pane.querySelectorAll('[data-member-chip]')].map((n) => n.getAttribute('data-member-chip'))
  const lists = () => new Set([...pane.querySelectorAll('[data-member-chip]')].map((n) => n.parentElement))
  await openList(pane, 'muted')
  await click(chip(pane, 'coder-70'))
  await click(chip(pane, 'coder-88'))
  await env.tick()
  assert.deepEqual(order(), ['coordinator', ...names], 'a press or a poll moves no chip')
  assert.equal(lists().size, 1)
  assert.match([...lists()][0].style.maxHeight, /^\d+(\.\d+)?rem$/)
  assert.equal([...lists()][0].firstElementChild === el(pane, '[data-board-anyone]'), true)

  await openList(pane, 'from')
  assert.equal(lists().size, 1, 'never a second list')
  await openList(pane, 'muted')
  assert.deepEqual(order().slice(0, 3), ['coder-70', 'coder-88', 'coordinator'])
  assert.equal(order().length, 90)
  await click(chip(pane, 'coder-40'))
  const scrolled = [...lists()][0]
  scrolled.scrollTop = 200
  await openList(pane, 'muted')
  assert.equal(order()[0], 'coder-40', 'pressing the open list again brings its picks to the front')
  assert.equal([...lists()][0].scrollTop, 0, 'and shows them: the list is back at its top')
  await togglePanel(pane)
  assert.equal(textOf(el(pane, '[data-board-scope-muted]')), 'Muted: @coder-40, @coder-70 +1 · 3 posts hidden', 'said with the panel closed too')
})
