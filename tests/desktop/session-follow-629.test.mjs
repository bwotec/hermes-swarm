// The open pane shows the Swarm of the session in focus: what makes it change, what the reader chose by hand,
// and what it never does by itself. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, act, button, cleanup, click, fakeBackend, member, mount, openPane as openCommand, settle, setup, textOf, unmount } from './harness.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'

const { swarmOfSession } = await import(pathToFileURL(PLUGIN_PATH).href)

const PANE_ID = 'plugin-workspace:swarm-board'
const TABS = ['overview', 'board', 'decisions', 'members', 'graph', 'history']
const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) env.unload()
  for (const el of [...document.querySelectorAll('[data-host-control]')]) el.remove()
})

const swarm = (id, lead, fields = {}) => ({
  id,
  title: `Title ${id}`,
  lead_session_id: lead,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ text: `first post of ${id}` }],
  ...fields,
})
/** Session A leads `a`, session B leads `b`, and session C leads none. */
const TWO = () => [swarm('a', 'A'), swarm('b', 'B')]

async function start(swarms, { focus = null, ...options } = {}) {
  const env = await setup({ swarms, ...options })
  envs.push(env)
  if (focus) env.fake.focusChat(focus)
  return env
}
/** The pane, opened by the command. */
async function open(swarms, options) {
  const env = await start(swarms, options)
  return { env, pane: await openCommand(env) }
}
const focus = async (env, session) => {
  await act(async () => env.fake.focusChat(session))
  await settle()
}
/** The Swarm on screen, or `list`. */
const shown = (pane) => (pane.querySelector('[data-swarm-title]') ? textOf(pane.querySelector('[data-swarm-title]')).replace('Title ', '') : 'list')
const tabOf = (pane) => pane.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab') ?? null
const openTab = (pane, tab) => click(pane.querySelector(`[data-tab="${tab}"]`))
const openRow = (pane, id) => click(pane.querySelector(`[data-swarm-row="${id}"]`))
const back = (pane) => click(button(pane, 'Swarms'))
const command = (env) => act(async () => env.contribution('palette').data.run())
const link = async (env, id) => click((await mount(env.contribution('transcript.directives').data.render({ attrs: { id } }))).querySelector('button'))
const chip = async (env) => click((await mount(env.contribution('statusBar.right').render())).querySelector('button'))
/** Mount what the last open call gave the host. */
const mountPane = async (env) => mount(env.fake.lastWorkspace().options.render())
/** The host closes the pane: it unmounts the content and says so. */
async function close(env, pane) {
  await unmount(pane)
  await act(async () => env.fake.lastWorkspace().options.onClose())
}

/** Hold the next answer to `route`, as the backend gives it now; the returned function lets it go. */
function hold(env, route) {
  const handle = env.backend.handle
  let finish
  env.backend.handle = (path, opts) => {
    const answer = handle(path, opts)
    if (path.split('?')[0] !== route) return answer
    env.backend.handle = handle
    return new Promise((resolve) => {
      finish = () => resolve(answer)
    })
  }
  return async () => {
    assert.equal(typeof finish, 'function', `${route} was in flight`)
    await act(async () => finish())
    await settle()
  }
}

// == The choice ===================================================================================

test('the Swarm of a session is its active one, else the one created last, else none', () => {
  const row = (id, lead, state, created) => ({ id, lead_session_id: lead, state, created_at: created })
  const rows = [row('old', 'A', 'closed', 10), row('live', 'A', 'active', 20), row('new', 'A', 'closed', 30), row('b1', 'B', 'closed', 5), row('b2', 'B', 'abandoned', 7), row('b3', 'B', 'closed', 6)]
  assert.equal(swarmOfSession(rows, 'A')?.id, 'live')
  assert.equal(swarmOfSession(rows, 'B')?.id, 'b2')
  assert.equal(swarmOfSession(rows, 'C'), null)
  assert.equal(swarmOfSession([], 'A'), null)
  for (const none of [null, undefined, '']) assert.equal(swarmOfSession([{ id: 'x', state: 'active', created_at: 1 }, row('y', '', 'active', 1)], none), null)
})

test('the pane goes to the Swarm of the session in focus, the active one first, else the one created last', async () => {
  const { env, pane } = await open([
    swarm('a-new-closed', 'A', { state: 'closed', created_at: 1_800_000_300 }),
    swarm('a-live', 'A', { created_at: 1_800_000_200 }),
    swarm('b-old', 'B', { state: 'closed', created_at: 1_800_000_100 }),
    swarm('b-last', 'B', { state: 'closed', created_at: 1_800_000_200 }),
  ])
  assert.equal(shown(pane), 'list', 'no session is in focus')
  await focus(env, 'A')
  assert.equal(shown(pane), 'a-live')
  await focus(env, 'B')
  assert.equal(shown(pane), 'b-last')
  await env.tick()
  assert.match(textOf(pane), /b-last/)
  assert.equal(pane.querySelector('[data-loading-placeholder]') === null, true, 'and its content was read')
})

test('a session without a Swarm, a new chat without an id and an id that nobody leads leave the pane as it is', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  assert.equal(shown(pane), 'a')
  await openTab(pane, 'members')
  for (const session of ['C', null, 'A-after-a-compression']) {
    await focus(env, session)
    await env.tick()
    assert.deepEqual([shown(pane), tabOf(pane)], ['a', 'members'], `focus on ${session}`)
  }
  await back(pane)
  await focus(env, 'C')
  assert.equal(shown(pane), 'list')
})

// == Never by itself ==============================================================================

test('with the pane closed a change of session asks the backend nothing and opens nothing', async () => {
  const env = await start(TWO(), { focus: 'A' })
  await env.tick()
  for (const when of ['before the first open', 'after a close']) {
    const { length } = env.fake.workspaces
    env.clearCalls()
    await focus(env, 'B')
    await focus(env, 'A')
    await env.advance(0)
    assert.deepEqual([env.paths(), env.fake.workspaces.length - length], [[], 0], when)
    if (when === 'after a close') break
    const pane = await openCommand(env)
    assert.equal(shown(pane), 'a')
    await close(env, pane)
    await env.tick()
  }
})

test('behind another tab the pane changes quietly: it is neither opened nor brought to the front', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  const { length } = env.fake.workspaces
  await act(async () => env.fake.pane(PANE_ID).set(false))
  await focus(env, 'B')
  await env.tick()
  assert.equal(shown(pane), 'b')
  assert.deepEqual([env.fake.workspaces.length - length, env.fake.pane(PANE_ID).get(), env.fake.openedSessions.length], [0, false, 0])
})

test('the keyboard focus stays where it was, on every tab and whatever has it', async () => {
  const composer = document.createElement('textarea')
  composer.setAttribute('data-host-control', '')
  document.body.append(composer)
  const { env, pane } = await open(TWO(), { focus: 'A' })
  for (const el of [composer, null]) {
    for (const tab of TABS) {
      await openTab(pane, tab)
      await act(async () => (el ? el.focus() : document.activeElement?.blur()))
      const before = document.activeElement === composer
      for (const [session, id] of [['B', 'b'], ['A', 'a']]) {
        await focus(env, session)
        await env.tick()
        assert.equal(shown(pane), id)
        assert.deepEqual([document.activeElement === composer, pane.contains(document.activeElement)], [before, false], `${tab}: ${el ? 'the chat' : 'nothing'} had the focus`)
      }
    }
  }
})

// == What the reader chose ========================================================================

test('a Swarm chosen by hand and Back to the list stay through every poll, until the focus reaches another session', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  const ways = {
    'a row of the list': [async () => { await back(pane); await openRow(pane, 'b') }, 'b'],
    'Back to the list': [() => back(pane), 'list'],
    'a link that names a Swarm': [() => link(env, 'b'), 'b'],
  }
  for (const [way, [choose, expected]] of Object.entries(ways)) {
    assert.equal(shown(pane), 'a', `before ${way}`)
    await choose()
    for (let poll = 0; poll < 3; poll += 1) {
      env.backend.addPost('a', { author: 'impl-1', text: `poll ${poll}` })
      await env.tick()
      assert.equal(shown(pane), expected, `${way}, poll ${poll}`)
    }
    await focus(env, 'C')
    assert.equal(shown(pane), expected, `${way}: C has no Swarm`)
    await focus(env, 'A')
    assert.equal(shown(pane), 'a', `${way}: the focus came back to A`)
  }
})

test('the chip that names a Swarm wins over the session, and stays', async () => {
  const swarms = [swarm('a', 'A'), swarm('b', 'B', { stall: { stalled: true, reason: 'silent', needs_you: true, last_activity_at: 1 } })]
  const env = await start(swarms, { focus: 'A' })
  await env.tick()
  await chip(env)
  const pane = await mountPane(env)
  await env.tick()
  await env.tick()
  assert.equal(shown(pane), 'b')
  await focus(env, 'B')
  await focus(env, 'A')
  assert.equal(shown(pane), 'a')
})

test('using the pane is no change of session, nor is a visit to a new chat', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  await link(env, 'b')
  await env.tick()
  await openTab(pane, 'board')
  await openTab(pane, 'graph')
  await focus(env, 'A') // the host says the same session again
  assert.deepEqual([shown(pane), tabOf(pane)], ['b', 'graph'])
  await focus(env, null)
  await focus(env, 'A')
  assert.deepEqual([shown(pane), tabOf(pane)], ['b', 'graph'])
})

test('the host may unmount a hidden pane: a choice by hand is still there when it returns, and ends when the pane is closed', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  await link(env, 'b')
  await unmount(pane)
  const again = await mountPane(env)
  await env.tick()
  assert.equal(shown(again), 'b')
  await close(env, again)
  const reopened = await mountPane(env)
  assert.equal(shown(reopened), 'a')
})

test('a hidden pane that was unmounted meanwhile shows the Swarm of the session it returns to', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  await unmount(pane)
  await focus(env, 'B')
  const again = await mountPane(env)
  assert.equal(shown(again), 'b')
})

// == A Swarm that starts ==========================================================================

test('a Swarm that starts in the session in focus is shown when it reaches the list, from the list or from another Swarm', async () => {
  const { env, pane } = await open([swarm('a', 'A')], { focus: 'C' })
  assert.equal(shown(pane), 'list')
  env.backend.addSwarm(swarm('c', 'C', { created_at: 1_800_000_400 }))
  await env.tick()
  assert.equal(shown(pane), 'c')
  await focus(env, 'A')
  await focus(env, 'D')
  await openTab(pane, 'graph')
  env.backend.addSwarm(swarm('d', 'D', { created_at: 1_800_000_500 }))
  await env.tick()
  assert.deepEqual([shown(pane), tabOf(pane)], ['d', 'graph'])
  env.backend.addSwarm(swarm('e', 'E', { created_at: 1_800_000_600 }))
  await env.tick()
  assert.equal(shown(pane), 'd', 'a Swarm of another session changes nothing')
})

test('the next Swarm of the session replaces its closed one, but never a Swarm chosen by hand', async () => {
  const { env, pane } = await open([swarm('a1', 'A'), swarm('b', 'B')], { focus: 'A' })
  assert.equal(shown(pane), 'a1')
  env.backend.setState('a1', 'closed')
  await env.tick()
  assert.equal(shown(pane), 'a1')
  env.backend.addSwarm(swarm('a2', 'A', { created_at: 1_800_000_400 }))
  await env.tick()
  assert.equal(shown(pane), 'a2')
  await link(env, 'b')
  env.backend.setState('a2', 'closed')
  env.backend.addSwarm(swarm('a3', 'A', { created_at: 1_800_000_500 }))
  await env.tick()
  await env.tick()
  assert.equal(shown(pane), 'b')
})

// == Opening ======================================================================================

test('the command opens the Swarm of the session, without a flash of the list, also when the list comes later', async () => {
  const env = await start(TWO(), { focus: 'B' })
  await command(env)
  const pane = await mountPane(env)
  assert.equal(shown(pane), 'list', 'nothing is known yet')
  await env.tick()
  assert.equal(shown(pane), 'b')
  await close(env, pane)
  await focus(env, 'A')
  await command(env)
  const again = await mountPane(env)
  assert.equal(shown(again), 'a', 'with a known list its first picture is the Swarm')
})

test('the command brings an open pane back to the session, and in a session without a Swarm it opens the list', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  await link(env, 'b')
  await openTab(pane, 'graph')
  await command(env)
  await settle()
  assert.deepEqual([shown(pane), tabOf(pane)], ['a', 'graph'])
  await focus(env, 'C')
  await command(env)
  await settle()
  assert.equal(shown(pane), 'list')
})

test('a pane that the host restores shows the Swarm of the session; one opened by a link shows that Swarm', async () => {
  const env = await start(TWO(), { focus: 'B' })
  await env.tick()
  await link(env, 'a')
  const pane = await mountPane(env)
  await env.tick()
  await env.tick()
  assert.equal(shown(pane), 'a')
  await close(env, pane)
  const restored = await mountPane(env)
  assert.equal(shown(restored), 'b')
})

test('a pane that was closed on an older Swarm of the session opens on the active one', async () => {
  const { env, pane } = await open([swarm('a-live', 'A', { created_at: 1_800_000_400 }), swarm('a-old', 'A', { state: 'closed' })], { focus: 'A' })
  await link(env, 'a-old')
  await env.tick()
  await close(env, pane)
  await command(env)
  assert.equal(shown(await mountPane(env)), 'a-live')
})

// == What stays ===================================================================================

test('an older Swarm of the session is not replaced by its active one', async () => {
  const { env, pane } = await open([swarm('a-live', 'A', { created_at: 1_800_000_400 }), swarm('a-old', 'A', { state: 'closed' }), swarm('b', 'B')], { focus: 'B' })
  await link(env, 'a-old')
  await env.tick()
  await openTab(pane, 'board')
  await focus(env, 'A')
  for (let poll = 0; poll < 3; poll += 1) {
    assert.deepEqual([shown(pane), tabOf(pane)], ['a-old', 'board'], `poll ${poll}`)
    env.backend.addPost('a-live', { author: 'impl-1' })
    await env.tick()
  }
})

test('so is one that the list no longer holds, whose session only its detail names', async () => {
  const { env, pane } = await open([swarm('a-live', 'A'), swarm('a-old', 'A', { state: 'closed' })], { focus: 'C' })
  await link(env, 'a-old')
  await env.tick()
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    const res = handle(path, opts)
    return res.swarms ? { ...res, swarms: res.swarms.filter(({ id }) => id !== 'a-old') } : res
  }
  env.backend.addPost('a-live', { author: 'impl-1' })
  await env.tick()
  await focus(env, 'A')
  assert.equal(shown(pane), 'a-old')
})

for (const tab of TABS) {
  test(`the tab stays: ${tab} of one Swarm becomes ${tab} of the other, with its own content`, async () => {
    const { env, pane } = await open(TWO(), { focus: 'A' })
    await openTab(pane, tab)
    await env.tick()
    await focus(env, 'B')
    await env.tick()
    assert.deepEqual([shown(pane), tabOf(pane)], ['b', tab])
    assert.doesNotMatch(textOf(pane), /post of a\b/)
    if (tab === 'board') assert.match(textOf(pane), /first post of b/)
  })
}

test('nothing prepared in Decisions is lost: marks, notes, open forms, an unconfirmed Send and a request', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  const api = serveDecisions(env.backend, 'a', [1, 2, 3, 4].map((n) => decision(n)))
  serveDecisions(env.backend, 'b', [decision(1)])
  const control = (n, name) => pane.querySelector(`[data-decision="${n}"] [data-decision-control="${name}"]`)
  const press = (n, name) => click(control(n, name))
  const pick = (n, value) => click(pane.querySelector(`[data-decision="${n}"] input[value="${value}"]`))
  const write = async (n, text) => {
    await act(async () => {
      const area = pane.querySelector(`[data-decision="${n}"] textarea`)
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, text)
      area.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await settle()
  }
  const written = () =>
    [...pane.querySelectorAll('[data-decision]')].map((el) => ({
      n: el.getAttribute('data-decision'),
      staged: el.getAttribute('data-staged'),
      checked: [...el.querySelectorAll('input:checked')].map((input) => input.value),
      text: [...el.querySelectorAll('textarea')].map((area) => area.value),
      said: textOf(el),
    }))
  await openTab(pane, 'decisions')
  await env.tick()
  await press(1, 'agree')
  await press(2, 'choose')
  await pick(2, 'B')
  await write(2, 'only on Mondays')
  await press(2, 'decide')
  await press(3, 'choose')
  await pick(3, 'other')
  await write(3, 'half written')
  await press(4, 'context')
  await write(4, 'what does it cost')
  const before = written()
  assert.deepEqual(before.map(({ staged, text }) => [staged, text]), [['A', []], ['B', []], [null, ['half written']], [null, ['what does it cost']]])

  const away = async () => {
    await focus(env, 'B')
    await env.tick()
    assert.deepEqual([shown(pane), tabOf(pane), pane.querySelectorAll('[data-decision]').length], ['b', 'decisions', 1])
    await focus(env, 'A')
    await env.tick()
    assert.equal(shown(pane), 'a')
  }
  await away()
  assert.deepEqual(written(), before)

  const bar = () => textOf(pane.querySelector('[data-decisions-bar="send"]'))
  api.loseNext = true
  await click(pane.querySelector('[data-decisions-bar="send"]'))
  assert.equal(bar(), 'Try again')
  const openForms = () => written().filter(({ n }) => n > 2) // the server did record 1 and 2, and the list read on the way back says so
  const unconfirmed = openForms()
  await away()
  assert.deepEqual([bar(), openForms()], ['Try again', unconfirmed])
  await click(pane.querySelector('[data-decisions-bar="send"]'))
  assert.equal(new Set(api.sends.map(({ batch }) => batch)).size, 1, 'the same Send goes again')
  assert.deepEqual(api.sends[0].items.map(({ n, choice, note }) => [n, choice, note]), [[1, 'A', undefined], [2, 'B', 'only on Mondays']])
  assert.deepEqual([3, 4].map((n) => pane.querySelector(`[data-decision="${n}"] textarea`)?.value), ['half written', 'what does it cost'])
})

// == Order of events ==============================================================================

test('a fast change A, B, A ends on A, and a late answer of B paints nothing', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  await openTab(pane, 'board')
  const release = hold(env, '/swarms/b')
  await focus(env, 'B')
  await env.fireIntervals(1500)
  await focus(env, 'A')
  await release()
  assert.deepEqual([shown(pane), /first post of b/.test(textOf(pane))], ['a', false])
  await env.tick()
  assert.match(textOf(pane), /first post of a/)
  assert.doesNotMatch(textOf(pane), /first post of b/)
})

for (const [order, moves] of [
  ['the owner before the session', ['owner', 'session']],
  ['the session before the owner', ['session', 'owner']],
]) {
  test(`a session of another profile: ${order}, its Swarm comes with the new list and never one of the scope before`, async () => {
    const { env, pane } = await open([swarm('a', 'A'), swarm('stale', 'W')], { focus: 'A' })
    const late = hold(env, '/swarms')
    env.backend.addPost('a', { author: 'impl-1' })
    await env.fireIntervals(1500)
    env.backend.handle = fakeBackend({ swarms: [swarm('w', 'W')] }).handle
    for (const move of moves) {
      await act(async () => (move === 'owner' ? env.fake.focusedSessionOwner.set({ connectionId: null, profile: 'work' }) : env.fake.focusChat('W')))
    }
    assert.equal(shown(pane), 'list')
    await late()
    assert.notEqual(shown(pane), 'stale')
    await env.tick()
    assert.equal(shown(pane), 'w')
    assert.equal(env.paths().includes('/swarms/stale'), false, 'the old one was never asked for')
  })
}

test('the list that a change of profile leaves for a moment takes no keyboard focus, and Back to the list still does', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  assert.equal(document.activeElement === document.body, true)
  env.backend.handle = fakeBackend({ swarms: [swarm('w', 'W')] }).handle
  await act(async () => env.fake.focusedSessionOwner.set({ connectionId: null, profile: 'work' }))
  assert.equal(shown(pane), 'list')
  assert.equal(pane.contains(document.activeElement), false)
  await focus(env, 'W')
  await env.tick()
  assert.deepEqual([shown(pane), pane.contains(document.activeElement)], ['w', false])
  await back(pane)
  assert.equal(document.activeElement?.getAttribute('data-swarm-row'), 'w')
})

test('a choice by hand ends with its scope', async () => {
  const { env, pane } = await open(TWO(), { focus: 'A' })
  await link(env, 'b')
  await act(async () => env.fake.profile.set('work'))
  await env.tick()
  assert.equal(shown(pane), 'a')
})

// == Older halves =================================================================================

test('a list without the session leaves the pane as before', async () => {
  const env = await start(TWO(), { focus: 'A' })
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    const res = handle(path, opts)
    return res.swarms ? { ...res, swarms: res.swarms.map(({ lead_session_id: _lead, ...row }) => row) } : res
  }
  const pane = await openCommand(env)
  assert.equal(shown(pane), 'list')
  await openRow(pane, 'a')
  await env.tick()
  await focus(env, 'B')
  await env.tick()
  assert.equal(shown(pane), 'a')
  await command(env)
  await settle()
  assert.equal(shown(pane), 'list')
})

test('a host that does not name the session in focus leaves the pane as before', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const env = await setup({ swarms: TWO() })
  env.unload()
  delete host.state.focusedStoredSessionId // `setup` puts it back
  const { makeCtx, loadPlugin } = await import('./harness.mjs')
  const ctx = makeCtx(env.backend)
  ;(await loadPlugin()).register(ctx.ctx)
  envs.push(ctx)
  const pane = await openCommand({ ...ctx, fake: env.fake })
  assert.equal(shown(pane), 'list')
  await openRow(pane, 'a')
  await ctx.tick()
  assert.equal(shown(pane), 'a')
})
