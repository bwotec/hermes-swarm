// The Retired group of the Members tab: most posts first, and what a reader had in hand when a poll changes it.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, member, memberRow, openMembers, textOf, type } from './harness.mjs'

let restoreLayout = null
afterEach(async () => {
  await cleanup()
  restoreLayout?.()
  restoreLayout = null
})

const gone = (name, post_count, fields = {}) =>
  member(name, { run_state: 'killed', killed_at: 1_800_000_000, status: 'done', rule: 'member_killed', ...(post_count === undefined ? {} : { post_count }), ...fields })
const lead = member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', post_count: 9 })

const groupEl = (pane, key) => pane.querySelector(`[data-member-group="${key}"]`)
const toggle = (pane) => groupEl(pane, 'retired').querySelector('button[aria-expanded]')
const namesIn = (pane, key) => [...groupEl(pane, key).querySelectorAll('[data-member-row]')].map((el) => el.getAttribute('data-member-row'))

/** The Members tab with the Retired group open. */
async function openRetired(members, swarm = {}) {
  const { env, pane } = await openMembers({ swarm: { state: 'active', members: [lead, ...members], ...swarm } })
  await click(toggle(pane))
  const poll = async (next) => {
    env.backend.setMembers('sw1', [lead, ...next])
    await env.tick()
  }
  return { pane, poll }
}

test('retired Members stand by their number of posts, most first', async () => {
  const { pane } = await openRetired([gone('a', 2), gone('b', 40), gone('c', 0), gone('d', 11)])
  assert.deepEqual(namesIn(pane, 'retired'), ['b', 'd', 'a', 'c'])
})

test('one row without a number leaves the whole list in the order of the roster', async () => {
  const { pane, poll } = await openRetired([gone('a', 2), gone('b', 40), gone('c'), gone('d', 11)])
  assert.deepEqual(namesIn(pane, 'retired'), ['a', 'b', 'c', 'd'])
  await poll([gone('a', 2), gone('b', 40), gone('c', null), gone('d', 11)])
  assert.deepEqual(namesIn(pane, 'retired'), ['a', 'b', 'c', 'd'], 'null is no number')
  await poll([gone('a', 2), gone('b', 40), gone('c', 0), gone('d', 11)])
  assert.deepEqual(namesIn(pane, 'retired'), ['b', 'd', 'a', 'c'], 'the newer engine answers')
})

test('equal numbers keep the order of the roster, also from one poll to the next', async () => {
  const roster = () => [gone('d', 3), gone('b', 3), gone('e', 7), gone('a', 3), gone('c', 7)]
  const { pane, poll } = await openRetired(roster())
  const expected = ['e', 'c', 'd', 'b', 'a']
  assert.deepEqual(namesIn(pane, 'retired'), expected)
  for (const text of ['one', 'two', 'three']) {
    await poll(roster().map((m) => ({ ...m, last_post_preview: text })))
    assert.deepEqual(namesIn(pane, 'retired'), expected, text)
  }
})

test('the number of posts moves nobody who is not retired', async () => {
  const { pane } = await openRetired([
    member('run-1', { run_state: 'running', status: 'working', post_count: 1 }),
    member('run-2', { run_state: 'running', status: 'working', post_count: 50 }),
    member('idle-1', { run_state: 'stopped', status: 'idle', last_post_seq: 9, post_count: 1 }),
    member('idle-2', { run_state: 'stopped', status: 'idle', last_post_seq: 4, post_count: 50 }),
    gone('a', 2),
    gone('b', 40),
  ])
  assert.deepEqual(namesIn(pane, 'active'), ['run-1', 'run-2'])
  assert.deepEqual(namesIn(pane, 'standingBy'), ['idle-1', 'idle-2'])
  assert.deepEqual(namesIn(pane, 'retired'), ['b', 'a'])
})

test('a search shows its matches in that order, and Hide and Show work as before', async () => {
  const { pane } = await openRetired([gone('coder-1', 2), gone('scout-1', 40), gone('coder-2', 11)])
  const input = pane.querySelector('[data-members-search] input')
  await type(input, 'coder')
  assert.deepEqual(namesIn(pane, 'retired'), ['coder-2', 'coder-1'])
  await type(input, '')
  assert.deepEqual(namesIn(pane, 'retired'), ['scout-1', 'coder-2', 'coder-1'])
  assert.match(textOf(toggle(pane)), /\b3\b/)
  await click(toggle(pane))
  assert.deepEqual(namesIn(pane, 'retired'), [])
  await click(toggle(pane))
  assert.deepEqual(namesIn(pane, 'retired'), ['scout-1', 'coder-2', 'coder-1'])
})

test('a row that moves up or down keeps the focus on its link', async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f']
  const roster = (counts) => names.map((name, i) => gone(name, counts?.[i], { last_post_seq: i + 1 }))
  for (const [name, place] of [['f', 0], ['a', 5]]) {
    const { pane, poll } = await openRetired(roster())
    const link = memberRow(pane, name).querySelector('[data-member-control="last-post"]')
    await act(async () => link.focus())
    await poll(roster([0, 1, 2, 3, 4, 5]))
    assert.equal(namesIn(pane, 'retired').indexOf(name), place, `${name} moved`)
    assert.equal(document.activeElement === link, true, `${name} keeps the focus on the same link`)
    await cleanup()
  }
})

test('a Member that retires between two others leaves the focus where it was', async () => {
  const live = member('late', { run_state: 'stopped', status: 'idle', post_count: 20 })
  const { pane, poll } = await openRetired([live, gone('a', 2), gone('b', 40), gone('c', 11)])
  const link = button(memberRow(pane, 'c'), 'Transcript')
  await act(async () => link.focus())
  await poll([gone('late', 20), gone('a', 2), gone('b', 40), gone('c', 11)])
  assert.deepEqual(namesIn(pane, 'retired'), ['b', 'late', 'c', 'a'])
  assert.equal(document.activeElement === link, true)
})

for (const state of ['closed', 'abandoned']) {
  test(`${state} Swarm: the same order, and Team keeps the order of the roster`, async () => {
    const team = [member('idle-1', { run_state: 'stopped', post_count: 1 }), member('idle-2', { run_state: 'stopped', post_count: 50 })]
    const { pane } = await openRetired([...team, gone('a', 2), gone('b', 40), gone('c', 11)], { state })
    assert.deepEqual(namesIn(pane, 'retired'), ['b', 'c', 'a'])
    assert.deepEqual(namesIn(pane, 'team'), ['idle-1', 'idle-2'])
  })
}

// -- the reader's place, on a fake layout: each row is ROW px high in the scrolling tab body --------------------------

const ROW = 100
const VIEW = 300
const bodyOf = (pane) => pane.querySelector('[role="tabpanel"]')
const topOf = (pane, name) => memberRow(pane, name).getBoundingClientRect().top
const linkOf = (pane, name) => memberRow(pane, name).querySelector('[data-member-control="last-post"]')

function fakeRosterLayout() {
  const proto = window.HTMLElement.prototype
  const saved = ['scrollTop', 'getBoundingClientRect'].map((key) => [key, Object.getOwnPropertyDescriptor(proto, key)])
  const tops = new WeakMap()
  const isBody = (el) => el.getAttribute('role') === 'tabpanel'
  const rowsOf = (body) => [...body.querySelectorAll('[data-member-row]')]
  const rect = (top, height) => ({ top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get() {
      return isBody(this) ? Math.min(Math.max(0, rowsOf(this).length * ROW - VIEW), tops.get(this) ?? 0) : 0
    },
    set(value) {
      tops.set(this, Math.max(0, value))
    },
  })
  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (isBody(this)) return rect(0, VIEW)
    const body = this.hasAttribute('data-member-row') ? this.closest('[role="tabpanel"]') : null
    return body ? rect(rowsOf(body).indexOf(this) * ROW - body.scrollTop, ROW) : rect(0, 0)
  }
  restoreLayout = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, key, descriptor)
      else delete proto[key]
    }
  }
}

const letters = [...'abcdefghijkl']
const numbered = (countOf) => letters.map((name, i) => gone(name, countOf?.(i), { last_post_seq: i + 1 }))

test('a new order keeps the row that a reader in the middle of the list is reading', async () => {
  fakeRosterLayout()
  const { pane, poll } = await openRetired(numbered())
  bodyOf(pane).scrollTop = 450 // under the row of the Lead: `d` is cut at the top
  assert.equal(topOf(pane, 'd'), -50)
  await poll(numbered((i) => i))
  assert.equal(namesIn(pane, 'retired').join(''), 'lkjihgfedcba')
  assert.equal(topOf(pane, 'd'), -50, '`d` is where it was')
})

test('a new order keeps the row with the focus in place, not the first one in view', async () => {
  fakeRosterLayout()
  const { pane, poll } = await openRetired(numbered())
  bodyOf(pane).scrollTop = 450
  const link = linkOf(pane, 'f')
  await act(async () => link.focus())
  await poll(numbered((i) => i))
  assert.equal(topOf(pane, 'f'), 150)
  assert.equal(document.activeElement === link, true)
})

test('a row whose focus is out of view does not pull the reader to it', async () => {
  fakeRosterLayout()
  const { pane, poll } = await openRetired(numbered())
  await act(async () => linkOf(pane, 'l').focus())
  bodyOf(pane).scrollTop = 450
  await poll(numbered((i) => i))
  assert.equal(topOf(pane, 'd'), -50)
})

test('a reader at the top stays at the top', async () => {
  fakeRosterLayout()
  const { pane, poll } = await openRetired(numbered())
  await poll(numbered((i) => i))
  assert.equal(bodyOf(pane).scrollTop, 0)
})

test('a search moves no scroll place of its own', async () => {
  fakeRosterLayout()
  const { pane } = await openRetired(numbered((i) => i).map((m, i) => ({ ...m, role: i < 6 ? 'scout' : 'worker' })))
  bodyOf(pane).scrollTop = 450 // `i` is cut at the top
  await type(pane.querySelector('[data-members-search] input'), 'scout')
  assert.equal(namesIn(pane, 'retired').join(''), 'fedcba')
  await type(pane.querySelector('[data-members-search] input'), '')
  assert.equal(bodyOf(pane).scrollTop, 450)
})
