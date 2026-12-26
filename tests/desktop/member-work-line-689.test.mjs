// The last line of a Member row: the issues, pull requests and commits it worked on. Never pass a DOM node to assert.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, cleanup, click, member, memberRow, run, settle, textOf, type } from './harness.mjs'
import { commit, issue, lineOf, linksOf, openWork, pull, shownOf } from './member-work-backend.mjs'

afterEach(cleanup)

const swarm = { members: [member('coordinator', { role: 'coordinator' }), member('coder-1'), member('coder-2')] }

test('a Member shows what it worked on as the last line of its row, and one without references has no element more', async () => {
  const { pane } = await openWork({ swarm, plain: { 'coder-1': [issue(12), pull(40)] } })
  assert.deepEqual(shownOf(pane, 'coder-1'), ['40', '12'])
  const row = memberRow(pane, 'coder-1')
  assert.equal(row.lastElementChild.lastElementChild === lineOf(pane, 'coder-1'), true, 'the last line of the row')
  for (const name of ['coder-2', 'coordinator']) assert.equal(absent(memberRow(pane, name), '[data-member-work]'), true, name)
  assert.equal(memberRow(pane, 'coder-1').lastElementChild.childElementCount - memberRow(pane, 'coder-2').lastElementChild.childElementCount, 1)
})

test('without GitHub a commit is left out, because its address may not exist', async () => {
  const { pane } = await openWork({ swarm, plain: { 'coder-1': [issue(12), commit('1c95b77')], 'coder-2': [commit('9f1df0b')] } })
  assert.deepEqual(shownOf(pane, 'coder-1'), ['12'])
  assert.equal(lineOf(pane, 'coder-2') === null, true)
})

const many = [issue(591), commit('aaaaaaa', { confirmed: true, at: 1 }), pull(603), issue(604), commit('bbbbbbb', { confirmed: true, at: 2 }), pull(608)]

test('pull requests come first, then issues, then commits, the newest first in each kind', async () => {
  const { pane } = await openWork({ swarm, plain: { 'coder-1': many.slice(1, 5) } })
  assert.deepEqual(shownOf(pane, 'coder-1'), ['603', '604', 'bbbbbbb', 'aaaaaaa'])
})

for (const [language, more, less] of [['en', '2 more', 'Show less'], ['pt-BR', 'Mais 2', 'Mostrar menos']]) {
  test(`four links show, and +N opens the rest in place (${language})`, async () => {
    const { pane } = await openWork({ language, swarm, plain: { 'coder-1': many } })
    assert.deepEqual(shownOf(pane, 'coder-1'), ['608', '603', '604', '591'])
    const button = () => lineOf(pane, 'coder-1').querySelector('[data-work-more]')
    assert.equal(textOf(button()), '+2')
    assert.equal(button().getAttribute('aria-label'), more)
    assert.equal(button().getAttribute('aria-expanded'), 'false')
    await click(button())
    assert.deepEqual(shownOf(pane, 'coder-1'), ['608', '603', '604', '591', 'bbbbbbb', 'aaaaaaa'])
    assert.equal(textOf(button()), less)
    assert.equal(button().getAttribute('aria-expanded'), 'true')
    await click(button())
    assert.equal(shownOf(pane, 'coder-1').length, 4)
  })
}

test('exactly four links have no button', async () => {
  const { pane } = await openWork({ swarm, plain: { 'coder-1': many.slice(0, 4) } })
  assert.equal(shownOf(pane, 'coder-1').length, 4)
  assert.equal(absent(lineOf(pane, 'coder-1'), '[data-work-more]'), true)
})

test('the search finds the numbers and shas of the line, and shows a hidden one that it found', async () => {
  const { pane } = await openWork({ swarm, plain: { 'coder-1': many, 'coder-2': [issue(77)] } })
  const search = async (text) => {
    await type(pane.querySelector('[data-members-search] input'), text)
    return ['coder-1', 'coder-2'].filter((name) => memberRow(pane, name) !== null)
  }
  assert.deepEqual(await search('604'), ['coder-1'])
  assert.equal(shownOf(pane, 'coder-1').length, 4, 'a match on screen opens nothing')
  assert.deepEqual(await search('BBBB'), ['coder-1'])
  assert.equal(shownOf(pane, 'coder-1').includes('bbbbbbb'), true)
  assert.deepEqual(await search('77'), ['coder-2'])
  assert.deepEqual(await search(''), ['coder-1', 'coder-2'])
  assert.equal(shownOf(pane, 'coder-1').length, 4)
})

test('a click opens the address of the link, and the line has a name', async () => {
  for (const [language, name] of [['en', 'Work of @coder-1'], ['pt-BR', 'Trabalho de @coder-1']]) {
    const { env, pane, opened } = await openWork({ language, swarm, plain: { 'coder-1': [issue(12), pull(40)] } })
    assert.equal(lineOf(pane, 'coder-1').getAttribute('aria-label'), name)
    for (const link of linksOf(pane, 'coder-1')) await click(link)
    assert.deepEqual(opened, ['https://github.com/acme/app/pull/40', 'https://github.com/acme/app/issues/12'])
    await cleanup()
    env.unload()
  }
})

// A Member name follows the rule of core/models.py. A plain object answers some of those names with a function it
// inherits: `constructor` always, and any other that a script of the host page adds to Object.prototype.
const LENT = 'lent-by-the-page'
function lend(t) {
  Object.defineProperty(Object.prototype, LENT, { value: () => null, configurable: true })
  t.after(() => delete Object.prototype[LENT])
}
for (const name of ['constructor', LENT]) {
  const swarm = { members: [member(name), member('coder-1')], posts: [{}] }
  const plain = { 'coder-1': [issue(12)] }

  for (const [what, options] of [
    ['the setting off', { enabled: false }],
    ['an older backend', { isKnown: false }],
    ['an empty answer', {}],
    ['work of another Member only', { plain, github: { 'coder-1': [issue(12, { state: 'open' })] } }],
  ]) {
    test(`a Member called ${name} has a row and no line with ${what}`, async (t) => {
      lend(t)
      const { env, pane } = await openWork({ swarm, ...options })
      await env.tick()
      assert.equal(memberRow(pane, name) !== null, true)
      assert.equal(lineOf(pane, name) === null, true)
      assert.deepEqual(shownOf(pane, 'coder-1'), options.plain ? ['12'] : [])
    })
  }

  test(`a Member called ${name} has a line of its own, also for what came up after GitHub was asked`, async (t) => {
    lend(t)
    const { env, pane, backend } = await openWork({ swarm, plain, github: { 'coder-1': [issue(12, { state: 'open' })] } })
    backend.hold()
    backend.work.plain = { ...plain, [name]: [issue(77)] }
    backend.work.github = { [name]: [issue(77, { state: 'closed' })] }
    backend.addPost('sw1', { author: name })
    await env.tick()
    assert.deepEqual([shownOf(pane, name), shownOf(pane, 'coder-1')], [['77'], ['12']])
    await act(async () => backend.release())
    await settle()
    assert.deepEqual(linksOf(pane, name).map((link) => link.getAttribute('data-work-state')), ['closed'])
  })
}

// The other facts of a row stand beside its links.
const INTERRUPTED = { run_state: 'running', status: 'idle', rule: 'run_interrupted', state: 'interrupted', state_reason: null }
const NO_SIGN = { run_state: 'running', status: 'needs_attention', rule: 'run_unconfirmed', state: 'must_act', state_reason: 'interrupted' }
for (const [language, calm, warning, word] of [
  ['en', 'Interrupted by a restart', 'Must act · interrupted by a restart', 'requested'],
  ['pt-BR', 'Interrompido por uma reinicialização', 'Precisa agir · interrompido por uma reinicialização', 'solicitado'],
]) {
  test(`a Member that a restart interrupted says so in the row of its links (${language})`, async () => {
    const members = [member('coder-1', INTERRUPTED), member('coder-2', NO_SIGN)]
    const runs = ['coder-1', 'coder-2'].map((name) => run(name, { ended_at: null }))
    const { pane } = await openWork({ language, swarm: { members, runs }, plain: { 'coder-1': [issue(12)], 'coder-2': [issue(13)] } })
    const stateOf = (name) => textOf(memberRow(pane, name).querySelector('[data-member-control="status"]'))
    assert.deepEqual([stateOf('coder-1'), shownOf(pane, 'coder-1')], [calm, ['12']])
    assert.deepEqual([stateOf('coder-2'), shownOf(pane, 'coder-2')], [warning, ['13']])
  })

  test(`a model that was only asked for says so in the row of the links (${language})`, async () => {
    const asked = run('coder-1', { model: 'some-model', models: { requested: 'some-model' } })
    const { pane } = await openWork({ language, swarm: { members: [member('coder-1')], runs: [asked] }, plain: { 'coder-1': [issue(12)] } })
    assert.equal(textOf(memberRow(pane, 'coder-1').querySelector('[data-member-model]')), `some-model ${word}`)
    assert.deepEqual(shownOf(pane, 'coder-1'), ['12'])
  })
}
