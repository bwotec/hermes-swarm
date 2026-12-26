// Members rows: the workspace tag, the assignment beside the handle of a parked row, the quiet hover, and
// the group titles as headings. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, cleanup, click, member, memberRow, openMembers, settle, textOf } from './harness.mjs'

const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) env.unload()
})

const PATHS = ['src/secret-area/a.py', 'docs/hidden.md', 'tests/']
const parked = { run_state: 'stopped', status: 'idle', rule: 'run_ended' }
const roster = () => [
  member('coordinator', { role: 'coordinator', workspace_policy: 'paths', owned_paths: PATHS }),
  member('run', { workspace_policy: 'worktree', owned_paths: PATHS, brief_title: 'Working brief' }),
  member('plain', { workspace_policy: 'inherit', owned_paths: PATHS }),
  member('stop', { ...parked, role: 'verifier', workspace_policy: 'paths', owned_paths: PATHS, last_post_seq: 1, last_post_preview: 'Stopped here' }),
  member('briefed', { ...parked, brief_title: 'Parked brief' }),
  member('bare', parked),
  member('gone', { run_state: 'killed', status: 'done', rule: 'member_killed', workspace_policy: 'paths', owned_paths: PATHS }),
]
const PLAN = { tasks: { run: 'Build it', stop: 'Check the totals', gone: 'Read the old code' } }

async function open(language = 'en', swarm = {}) {
  const { env, pane } = await openMembers({ language, swarm: { members: roster(), plan: PLAN, posts: [{ author: 'stop', text: 'Stopped here' }], ...swarm } })
  envs.push(env)
  const fold = pane.querySelector('[data-member-group="retired"] button[aria-expanded="false"]')
  if (fold) await click(fold)
  return pane
}
const tagOf = (pane, name) => textOf(memberRow(pane, name).querySelector('[data-member-workspace]'))

for (const [language, tag, worktree] of [
  ['en', 'paths · 3', 'declared worktree'],
  ['pt-BR', 'caminhos · 3', 'worktree declarado'],
]) {
  test(`${language}: the stamp says what the Member declared and never names a path`, async () => {
    const pane = await open(language)
    assert.deepEqual(['stop', 'run', 'plain', 'gone', 'coordinator'].map((name) => tagOf(pane, name)), [tag, worktree, '', '', ''])
    assert.equal(memberRow(pane, 'stop').querySelector('[data-member-stamp]').contains(memberRow(pane, 'stop').querySelector('[data-member-workspace]')), true)
    for (const path of PATHS) assert.equal(pane.outerHTML.includes(path), false, path)
  })
}

test('a parked row has the assignment on the line of the handle, before the state', async () => {
  const pane = await open()
  for (const [name, text] of [['stop', 'Check the totals'], ['briefed', 'Brief: Parked brief'], ['gone', 'Read the old code']]) {
    const row = memberRow(pane, name)
    const task = row.querySelector('[data-member-task]')
    assert.equal(textOf(task), text)
    assert.equal(task.title, text)
    assert.equal(row.querySelectorAll('[data-member-task]').length, 1)
    assert.equal(task.parentElement.contains(row.querySelector('[data-member-handle]')), true, `${name}: same line`)
    assert.deepEqual([task.parentElement.style.display, task.parentElement.style.flexWrap], ['flex', ''], `${name}: a line that never wraps`)
    assert.deepEqual([task.style.whiteSpace, task.style.textOverflow], ['nowrap', 'ellipsis'])
    assert.equal(Boolean(task.compareDocumentPosition(row.querySelector('[data-status]')) & 4), true, `${name}: the state follows`)
  }
  const preview = memberRow(pane, 'stop').querySelector('[data-last-post]')
  assert.deepEqual([preview.style.whiteSpace, preview.style.textOverflow], ['nowrap', 'ellipsis'])
  assert.equal(absent(memberRow(pane, 'bare'), '[data-member-task]'), true)
})

test('a working row and the Team of a closed Swarm keep the assignment under the stamp', async () => {
  const below = (row) => {
    const stamp = row.querySelector('[data-member-stamp]')
    const task = row.querySelector('[data-member-task]')
    return [row.querySelector('[data-member-head]').contains(task), Boolean(stamp.compareDocumentPosition(task) & 4)]
  }
  assert.deepEqual(below(memberRow(await open(), 'run')), [false, true])
  await cleanup()
  const closed = await open('en', { state: 'closed' })
  assert.deepEqual(below(memberRow(closed, 'stop')), [false, true])
})

for (const [language, titles] of [
  ['en', ['Active 2', 'Standing by 3', 'Retired 1']],
  ['pt-BR', ['Ativos 2', 'Em espera 3', 'Encerrados 1']],
]) {
  test(`${language}: every group title is a heading of one level, and the fold button is inside its own`, async () => {
    const pane = await open(language)
    const heads = [...pane.querySelectorAll('[data-member-group] [role="heading"]')]
    assert.deepEqual(heads.map(textOf), titles)
    assert.deepEqual([...new Set(heads.map((el) => el.getAttribute('aria-level')))], ['3'])
    const fold = heads[2].querySelector('button')
    assert.deepEqual([textOf(fold), fold.getAttribute('aria-expanded'), fold.disabled], [titles[2], 'true', false])
    await click(fold)
    assert.equal(memberRow(pane, 'gone') === null, true)
    assert.equal(pane.querySelector('[data-member-group="retired"] button').getAttribute('aria-expanded'), 'false')
    const input = pane.querySelector('[data-members-search] input')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'gone')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await settle()
    const searching = pane.querySelector('[data-member-group="retired"] [role="heading"] button')
    assert.deepEqual([searching.getAttribute('aria-expanded'), searching.disabled], ['true', true])
  })
}

test('a row has a quiet hover background and the pointer of something to click, and is no control itself', async () => {
  const pane = await open()
  const row = memberRow(pane, 'stop')
  const plain = row.getAttribute('style')
  const over = async (type) => act(async () => { row.dispatchEvent(new window.MouseEvent(type, { bubbles: true, relatedTarget: document.body })) })
  await over('mouseover')
  assert.equal(row.style.background, 'var(--ui-row-hover-background)')
  assert.deepEqual([row.style.cursor, row.hasAttribute('tabindex'), row.hasAttribute('role')], ['pointer', false, false])
  await over('mouseout')
  assert.equal(row.getAttribute('style'), plain)
})
