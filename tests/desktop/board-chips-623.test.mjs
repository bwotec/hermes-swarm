// The sender chips of the Board filters: who the sender is, a retired sender, an author outside the roster, the hints.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'
import { openScopeList } from './board-scope.mjs'

afterEach(cleanup)

const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}
const chip = (pane, name) => el(pane, `[data-member-chip="${name}"]`)
const chipNames = (pane) => [...pane.querySelectorAll('[data-member-chip]')].map((n) => n.getAttribute('data-member-chip'))
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const said = (pane, name) => chip(pane, name).getAttribute('aria-description')
const nameOf = (pane, name) => chip(pane, name).getAttribute('aria-label')

const roster = [
  member('coordinator', { role: 'coordinator' }),
  member('coder-1', { option_hint: 'code', created_at: 1, state: 'working', run_state: 'running' }),
  member('coder-2', { option_hint: 'code', created_at: 2, killed_at: 5, run_state: 'killed' }),
  member('verifier', { role: 'verifier', run_state: 'pending', status: 'queued' }),
]
const POSTS = [
  { author: 'coordinator', mentions: ['coder-1', 'coder-2'], text: 'start' },
  { author: 'coder-1', mentions: ['verifier'], text: 'draft' },
  { author: 'coder-1', text: 'draft again' },
  { author: 'coder-2', mentions: ['coordinator'], text: 'gone soon' },
  { author: 'system', kind: 'system', text: 'Member retired' },
]

async function openFilters({ posts = POSTS, language = 'en', members = roster } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  await click(el(pane, '[data-board-filter-toggle]'))
  return { env, pane }
}

const WORDS = {
  en: {
    coder: 'Coder 1 · Working · wrote 2 of the loaded posts',
    retired: 'Coder 2 · Retired · wrote 1 of the loaded posts',
    none: 'Verifier · Not started · wrote 0 of the loaded posts',
    partial: 'Coder 1 · Working · wrote 200 of the loaded posts; older posts are not loaded',
    to: { count: '1 post to @coder-1', retired: '1 post to @coder-2, retired' },
    from: { count: '2 posts by @coder-1', retired: '1 post by @coder-2, retired', outsider: '1 post by @system, not on the roster' },
    mark: 'not on the roster',
    both: '1 post by @coder-2 · To @coordinator, retired',
  },
  'pt-BR': {
    coder: 'Coder 1 · Trabalhando · escreveu 2 dos posts carregados',
    retired: 'Coder 2 · Encerrado · escreveu 1 dos posts carregados',
    none: 'Verifier · Não iniciado · escreveu 0 dos posts carregados',
    partial: 'Coder 1 · Trabalhando · escreveu 200 dos posts carregados; os mais antigos não foram carregados',
    to: { count: '1 post para @coder-1', retired: '1 post para @coder-2, encerrado' },
    from: { count: '2 posts de @coder-1', retired: '1 post de @coder-2, encerrado', outsider: '1 post de @system, fora da equipe' },
    mark: 'fora da equipe',
    both: '1 post de @coder-2 · Para @coordinator, encerrado',
  },
}

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: a chip describes the job, the state and the loaded posts of a sender, apart from the count of the filter`, async () => {
    const { pane } = await openFilters({ language })
    await openScopeList(pane, 'to')
    assert.deepEqual([nameOf(pane, 'coder-1'), said(pane, 'coder-1')], [words.to.count, words.coder])
    assert.equal(chip(pane, 'coder-1').getAttribute('title'), `${words.to.count}\n${words.coder}`)
    await openScopeList(pane, 'from')
    assert.deepEqual([nameOf(pane, 'coder-1'), said(pane, 'coder-1')], [words.from.count, words.coder], 'the count changes with the list, the description does not')
    assert.equal(said(pane, 'verifier'), words.none)
  })

  test(`${language}: the state in the description is the one the Members tab shows`, async () => {
    const { pane } = await openFilters({ language })
    const states = roster.map(({ name }) => said(pane, name).split(' · ')[1])
    await click(el(pane, '[data-tab="members"]'))
    const retiredGroup = [...pane.querySelectorAll('button')].find((b) => b.getAttribute('aria-expanded') === 'false' && /Retired|Encerrados/.test(textOf(b)))
    if (retiredGroup) await click(retiredGroup)
    for (const [i, { name }] of roster.entries()) {
      assert.equal(textOf(el(pane, `[data-member-row="${name}"]`)).includes(states[i]), true, `${name}: ${states[i]}`)
    }
  })

  test(`${language}: with partial history the description says so`, async () => {
    const posts = Array.from({ length: 450 }, (_, i) => ({ author: 'coder-1', text: `p${i + 1}` }))
    const { pane } = await openFilters({ language, posts })
    assert.equal(said(pane, 'coder-1'), words.partial)
  })

  test(`${language}: the chip of a retired sender has a line through its name, says so at the end, and filters`, async () => {
    const { pane } = await openFilters({ language })
    await openScopeList(pane, 'to')
    assert.equal(nameOf(pane, 'coder-2'), words.to.retired)
    await openScopeList(pane, 'from')
    const lines = (name) => el(chip(pane, name), '[data-chip-name]').style.textDecoration
    assert.deepEqual([lines('coder-1'), lines('coder-2')], ['', 'line-through'])
    assert.deepEqual([nameOf(pane, 'coder-2'), said(pane, 'coder-2')], [words.from.retired, words.retired])
    assert.equal(chip(pane, 'coder-2').disabled, false)
    await click(chip(pane, 'coder-2'))
    assert.deepEqual(shownSeqs(pane), [4])
    await openScopeList(pane, 'to')
    await click(chip(pane, 'coordinator'))
    await openScopeList(pane, 'from')
    assert.equal(nameOf(pane, 'coder-2'), words.both, 'the other choice comes before the state')
  })

  test(`${language}: an author outside the roster has one marked chip in From, and it shows exactly that author's posts`, async () => {
    const { pane } = await openFilters({ language })
    for (const list of ['either', 'to', 'muted']) {
      await openScopeList(pane, list)
      assert.equal(chipNames(pane).includes('system'), false, list)
    }
    await openScopeList(pane, 'from')
    assert.deepEqual(chipNames(pane), ['coordinator', 'coder-1', 'coder-2', 'verifier', 'system'])
    assert.equal(nameOf(pane, 'system'), words.from.outsider)
    assert.equal(textOf(chip(pane, 'system')), `system ${words.mark} 1`)
    assert.match(chip(pane, 'system').style.border, /dashed/)
    await click(chip(pane, 'system'))
    assert.deepEqual(shownSeqs(pane), [5])
    assert.equal(chip(pane, 'system').getAttribute('aria-pressed'), 'true')
  })
}

test('the chip of an author outside the roster comes and goes with the loaded posts of that author', async () => {
  const { env, pane } = await openFilters({ posts: POSTS.slice(0, 4) })
  await openScopeList(pane, 'from')
  assert.equal(absent(pane, '[data-member-chip="system"]'), true)
  env.backend.addPost('sw1', { author: 'system', kind: 'system', text: 'hello', mentions: [], mention_all: false })
  await env.tick()
  assert.equal(absent(pane, '[data-member-chip="system"]'), false)
  // The same name joins the roster: one chip, and no longer a stranger.
  const swarm = env.backend.swarm('sw1')
  swarm.members.push(member('system'))
  env.backend.addPost('sw1', { author: 'coder-1', text: 'more', mentions: [], mention_all: false })
  await env.tick()
  assert.deepEqual(chipNames(pane).filter((name) => name === 'system'), ['system'])
  assert.equal(nameOf(pane, 'system'), '1 post by @system')
  swarm.members.pop()
  swarm.posts = swarm.posts.filter((post) => post.author !== 'system')
  await click(button(pane, 'Swarms'))
  // The pane keeps the posts of an active Swarm that it leaves, and reads a closed one anew.
  env.backend.setState('sw1', 'closed')
  await env.tick()
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  if (absent(pane, '[data-board-filter-panel]')) await click(el(pane, '[data-board-filter-toggle]'))
  await openScopeList(pane, 'from')
  assert.equal(absent(pane, '[data-member-chip="system"]'), true)
})

test('after To @x, the list "From or to" offers @x as not chosen, and a click switches to it', async () => {
  const { pane } = await openFilters()
  await openScopeList(pane, 'to')
  await click(chip(pane, 'coordinator'))
  assert.deepEqual(shownSeqs(pane), [4])
  await openScopeList(pane, 'either')
  assert.equal(chip(pane, 'coordinator').getAttribute('aria-pressed'), 'false')
  await click(chip(pane, 'coordinator'))
  assert.equal(textOf(el(pane, '[data-board-scope-label]')), 'From or to @coordinator')
  assert.deepEqual(shownSeqs(pane), [4, 1])
  assert.equal(chip(pane, 'coordinator').getAttribute('aria-pressed'), 'true')
})

test('Broadcast only and Unaddressed are one choice in To and in "From or to"', async () => {
  const { pane } = await openFilters()
  for (const category of ['broadcast', 'unaddressed']) {
    const pressed = () => el(pane, `[data-board-category="${category}"]`).getAttribute('aria-pressed')
    await openScopeList(pane, 'to')
    await click(el(pane, `[data-board-category="${category}"]`))
    await openScopeList(pane, 'either')
    assert.equal(pressed(), 'true', category)
    await click(el(pane, `[data-board-category="${category}"]`))
    assert.equal(pressed(), 'false', category)
    assert.equal(absent(pane, '[data-board-scope-bar]'), true, category)
  }
})

const HINTS = {
  en: { either: 'Posts a Member wrote or received', from: 'Posts a Member wrote', to: 'Posts that reach a Member', muted: 'Senders whose posts are hidden' },
  'pt-BR': { either: 'Posts que o Membro escreveu ou recebeu', from: 'Posts que o Membro escreveu', to: 'Posts que chegam ao Membro', muted: 'Quem está com os posts ocultos' },
}
const BUTTONS = { en: { from: 'From: Anyone', to: 'To: Anyone' }, 'pt-BR': { from: 'De: Qualquer um', to: 'Para: Qualquer um' } }

for (const [language, hints] of Object.entries(HINTS)) {
  test(`${language}: with no Member chosen every list has a hint, and the panel shows the one of the open list`, async () => {
    const { pane } = await openFilters({ language })
    for (const [list, hint] of Object.entries(hints)) {
      const control = el(pane, `[data-board-list="${list}"]`)
      assert.equal(control.getAttribute('aria-description'), hint)
      if (BUTTONS[language][list]) assert.equal(control.getAttribute('title'), `${BUTTONS[language][list]}\n${hint}`)
      await openScopeList(pane, list)
      const shown = [...pane.querySelectorAll('[data-board-list-hint]')]
      assert.deepEqual(shown.map(textOf), [hint], 'one hint, in the row of Follow')
      assert.equal(shown[0].parentElement.contains(el(pane, '[data-board-follow]')), true)
    }
    assert.equal(pane.querySelectorAll('[data-board-list]').length, 4)
    assert.equal(absent(pane, '[data-board-filter-panel] select'), true)
  })
}
