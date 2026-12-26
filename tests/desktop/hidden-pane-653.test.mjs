// What the pane reads while it is closed, hidden (mounted, but behind another tab or in a hidden window) and shown,
// and how it catches up when it is shown. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { React, act, cleanup, click, fakeFeedLayout, fakeGateway, member, memberRow, mount, openPane, readMarkKey, run, setDocumentHidden, settle, setup, textOf, type, unmount } from './harness.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'
import { issue } from './member-work-backend.mjs'
import { READ_MARK_DELAY_MS } from './seq-jump.mjs'

const PANE_ID = 'plugin-workspace:swarm-board'
const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) env.unload()
})

const swarm = (id, fields = {}) => ({
  id,
  title: `Title ${id}`,
  lead_session_id: `chat-${id}`,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ text: `first post of ${id}` }],
  ...fields,
})
const closed = (id, fields = {}) => swarm(id, { state: 'closed', ...fields })

async function start(swarms, options = {}) {
  const env = await setup({ swarms, ...options })
  envs.push(env)
  await env.advance(0)
  return env
}
const openRow = (pane, id) => click(pane.querySelector(`[data-swarm-row="${id}"]`))
/** The pane with Swarm `id` on screen, read once. */
async function openOn(env, id) {
  const pane = await openPane(env)
  await openRow(pane, id)
  await env.tick()
  return pane
}
async function setTab(env, isInFront) {
  await act(async () => env.fake.pane(PANE_ID).set(isInFront))
  await settle()
}
async function setWindow(_env, isShown) {
  await setDocumentHidden(!isShown)
  await settle()
}
/** The two ways out of sight and back. */
const WAYS = {
  'another tab in front': [(env) => setTab(env, false), (env) => setTab(env, true)],
  'the window hidden': [(env) => setWindow(env, false), (env) => setWindow(env, true)],
}
/** The requests since `clearCalls`, each without its tokens: `/swarms?state=active`, `/swarms/a`. */
const asked = (env) =>
  env.paths().map((path) => {
    const url = new URL(path, 'http://plugin.invalid')
    const state = url.searchParams.get('state')
    return state ? `${url.pathname}?state=${state}` : url.pathname
  })
const ACTIVE = '/swarms?state=active'
const chipOf = async (env) => textOf(await mount(env.contribution('statusBar.right').render()))
const rowsOf = (pane) => [...pane.querySelectorAll('[data-swarm-row]')].map((row) => row.getAttribute('data-swarm-row'))

// == The two lists ================================================================================

test('a closed pane reads all Swarms once, then only the active ones, by their own token', async () => {
  const env = await start([swarm('a'), closed('z')])
  assert.deepEqual(asked(env).filter((path) => path !== '/health'), ['/swarms'])
  env.clearCalls()
  await env.tick()
  await env.tick()
  const { rev } = env.backend.handle(ACTIVE)
  assert.deepEqual(env.paths(), [ACTIVE, `${ACTIVE}&rev=${encodeURIComponent(rev)}`])
  assert.equal(await chipOf(env), 'Swarm: 1 running')
})

test('a closed pane finds an active Swarm with an open Decision behind more than 100 newer closed ones', async () => {
  const env = await start([swarm('old')])
  // The engine cuts a list at 100 and lets the newest change win: here even over the active one.
  const { handle, summary } = env.backend
  env.backend.summary = (s) => ({ ...summary(s), open_decisions: s.id === 'old' ? 2 : 0 })
  env.backend.handle = (path, opts) => {
    const res = handle(path, opts)
    return res.swarms ? { ...res, swarms: res.swarms.slice(-100) } : res
  }
  for (let n = 1; n <= 120; n += 1) env.backend.addSwarm(closed(`z${n}`))
  env.backend.swarm('old').rev += 1
  await env.tick()
  assert.match(await chipOf(env), /^Your call \(2\)$/)
})

test('a list that went there and back between two reads of the other kind is not taken for unchanged', async () => {
  const env = await start([swarm('a')])
  const pane = await openPane(env)
  const say = (stalled) => env.backend.setStall('a', { stalled, reason: stalled ? 'unknown' : null })
  const isStalled = () => pane.querySelector('[data-swarm-row="a"] [data-needs-attention]') !== null
  await env.tick()
  assert.equal(isStalled(), false)
  await setTab(env, false)
  say(true)
  await env.tick()
  assert.equal(isStalled(), true, 'the read of the active ones says so')
  say(false)
  await setTab(env, true)
  await env.tick()
  assert.equal(isStalled(), false, 'the first list says so again')
})

test('the ended Swarms stay in the list that a hidden pane keeps, and one that ends while hidden joins them', async () => {
  const env = await start([swarm('a'), swarm('b'), closed('z')])
  const pane = await openPane(env)
  await setTab(env, false)
  env.backend.addPost('b', {})
  await env.tick()
  assert.deepEqual(rowsOf(pane), ['a', 'b', 'z'])
  env.backend.setState('a', 'closed')
  env.clearCalls()
  await env.tick()
  assert.deepEqual(asked(env), [ACTIVE, '/swarms'], 'only the whole list says how it ended')
  assert.deepEqual(rowsOf(pane), ['b', 'a', 'z'])
  env.clearCalls()
  await env.tick()
  assert.deepEqual(asked(env), [ACTIVE])
})

test('the list on the screen reads all Swarms, an active Swarm only the active ones, and a closed one stays selected', async () => {
  const env = await start([swarm('a'), closed('z')])
  const pane = await openPane(env)
  const poll = async () => {
    env.clearCalls()
    await env.fireIntervals(1500)
    return asked(env)
  }
  assert.deepEqual(await poll(), ['/swarms'])
  await openRow(pane, 'a')
  assert.deepEqual(await poll(), ['/swarms/a', ACTIVE])
  await click(pane.querySelector('[data-crumb-back]') ?? [...pane.querySelectorAll('button')].find((b) => textOf(b) === 'Swarms'))
  assert.deepEqual(rowsOf(pane), ['a', 'z'])
  await openRow(pane, 'z')
  assert.deepEqual(await poll(), ['/swarms'], 'its row says whether it changed')
  for (const [hide, show] of Object.values(WAYS)) {
    await hide(env)
    await env.tick()
    assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Title z')
    await show(env)
    await env.tick()
    assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Title z')
    assert.match(textOf(pane), /Title z/)
  }
})

for (const isHidden of [false, true]) {
  test(`when an active Swarm ends, a ${isHidden ? 'hidden' : 'closed'} pane reads all Swarms once, also when that read fails the first time`, async () => {
    const env = await start([swarm('a'), swarm('b'), closed('z')])
    if (isHidden) await setTab(env, await openOn(env, 'b').then(() => false))
    const chip = await mount(env.contribution('statusBar.right').render())
    await env.fireIntervals(10_000)
    for (const [id, failures] of [['a', 0], ['b', 2]]) {
      env.backend.setState(id, 'closed')
      const { handle } = env.backend
      let left = failures
      env.backend.handle = (path, opts) => {
        if (!/^\/swarms($|\?rev)/.test(path) || left === 0) return handle(path, opts)
        left -= 1
        throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
      }
      env.clearCalls()
      for (let n = 0; n < 5; n += 1) await env.fireIntervals(10_000)
      assert.deepEqual(asked(env), failures ? [ACTIVE, '/swarms', '/swarms', '/swarms', ACTIVE, ACTIVE] : [ACTIVE, '/swarms', ACTIVE, ACTIVE, ACTIVE, ACTIVE])
      assert.equal(textOf(chip), id === 'a' ? 'Swarm: 1 running' : '')
      env.backend.handle = handle
    }
  })
}

test('a poll that brings the same Swarms renders nothing, whichever list it reads', async () => {
  const env = await start([swarm('a'), closed('z')])
  let renders = 0
  await mount(React.createElement(React.Profiler, { id: 'chip', onRender: () => (renders += 1) }, env.contribution('statusBar.right').render()))
  renders = 0
  for (let i = 0; i < 3; i += 1) await env.fireIntervals(10_000)
  assert.equal(renders, 0)
})

// == Hidden =======================================================================================

const TABS = ['overview', 'board', 'decisions', 'members', 'graph', 'history']
const openTab = (pane, tab) => click(pane.querySelector(`[data-tab="${tab}"]`))
const titleOf = (pane) => textOf(pane.querySelector('[data-swarm-title]')).replace('Title ', '')
/** The Swarm `a` with a Decision and links, on `tab`. */
async function openAll(tab, options = {}) {
  const env = await start([swarm('a', { runs: [run('impl-1')] }), swarm('b')], options)
  const { backend } = env
  const api = serveDecisions(backend, 'a', [decision(1), decision(2)])
  const { handle } = backend
  backend.handle = (path, opts) => {
    if (!path.startsWith('/swarms/a/work')) return handle(path, opts)
    const isAsked = path.endsWith('?github=1')
    return { id: 'a', rev: backend.swarm('a').rev, enabled: true, github: isAsked ? 'ok' : 'not_asked', members: { 'impl-1': [issue(12, isAsked ? { state: 'open' } : {})] } }
  }
  const pane = await openOn(env, 'a')
  if (tab !== 'overview') await openTab(pane, tab)
  await env.tick()
  return { env, pane, backend, api }
}
/** Hold every answer to a path that `fits` until the returned function lets them go. */
function hold(env, fits) {
  const { handle } = env.backend
  const held = []
  env.backend.handle = (path, opts) => {
    const answer = handle(path, opts) // that of the moment of the request
    return fits(path, opts) ? new Promise((go) => held.push(() => go(answer))) : answer
  }
  const release = async () => {
    env.backend.handle = handle
    await act(async () => held.splice(0).forEach((go) => go()))
    await settle()
  }
  return Object.assign(release, { count: () => held.length })
}
const isDetail = (path) => path.split('?')[0] === '/swarms/a'

for (const [way, [hide, show]] of Object.entries(WAYS)) {
  test(`with ${way} nothing is read but the active Swarms, on every tab, however much happens`, async () => {
    for (const tab of TABS) {
      const { env, api } = await openAll(tab)
      await hide(env)
      env.clearCalls()
      for (let n = 0; n < 3; n += 1) {
        env.backend.addPost('a', { author: 'impl-1' })
        api.add(decision(10 + n))
        await env.advance(6 * 60_000) // past the time after which GitHub is asked again
        await env.tick()
      }
      assert.deepEqual(asked(env), [ACTIVE, ACTIVE, ACTIVE], tab)
      env.unload()
      await cleanup()
    }
  })

  test(`back from ${way} the pane reads at once and once: the list, the Swarm from its last post, and what moved`, async () => {
    for (const [tab, more] of [['overview', []], ['decisions', ['/swarms/a/decisions']], ['members', ['/swarms/a/work']]]) {
      const { env, pane, api } = await openAll(tab)
      const { rev } = env.backend.swarm('a')
      await hide(env)
      env.backend.addPost('a', { author: 'impl-1', text: 'issue 12' })
      api.add(decision(3))
      await env.tick()
      env.clearCalls()
      await show(env)
      assert.deepEqual(asked(env), ['/swarms', '/swarms/a', ...more], tab)
      assert.equal(env.paths()[1], `/swarms/a?rev=${rev}&since=1`)
      if (tab === 'decisions') assert.equal(pane.querySelectorAll('[data-decision]').length, 3)
      env.unload()
      await cleanup()
    }
  })
}

test('the tab and the window that come back together are one return, in both orders', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { env } = await openAll('overview')
    const ways = Object.values(WAYS)
    for (const [hide] of ways) await hide(env)
    env.clearCalls()
    await ways[order[0]][1](env)
    assert.deepEqual(asked(env), order[0] === 1 ? [ACTIVE] : [], 'the pane is still out of sight')
    env.clearCalls()
    await ways[order[1]][1](env)
    assert.deepEqual(asked(env), ['/swarms', '/swarms/a'])
    env.clearCalls()
    await hideAndShowInOneTurn(env)
    assert.deepEqual(asked(env), ['/swarms', '/swarms/a'])
    env.unload()
    await cleanup()
  }
})
async function hideAndShowInOneTurn(env) {
  for (const [hide] of Object.values(WAYS)) await hide(env)
  env.clearCalls()
  await act(async () => {
    env.fake.pane(PANE_ID).set(true)
    void setDocumentHidden(false)
  })
  await settle()
}

test('a return in the middle of a hidden poll is read with that poll, and makes no second round', async () => {
  const { env } = await openAll('overview')
  await setTab(env, false)
  const release = hold(env, (path) => path.startsWith('/swarms?'))
  env.clearCalls()
  await env.fireIntervals(10_000)
  assert.deepEqual(asked(env), [ACTIVE])
  await setTab(env, true)
  assert.deepEqual(asked(env), [ACTIVE])
  await release()
  assert.deepEqual(asked(env), [ACTIVE, '/swarms', '/swarms/a'])
})

test('a short look away in the middle of a read of the Swarm reads it once more when it is back', async () => {
  const { env, pane } = await openAll('board')
  const release = hold(env, isDetail)
  await env.fireIntervals(1500)
  assert.equal(release.count(), 1)
  await setTab(env, false)
  env.backend.addPost('a', { author: 'impl-1', text: 'written while away' })
  await setTab(env, true)
  env.clearCalls()
  await release()
  assert.deepEqual(asked(env), ['/swarms', '/swarms/a'])
  assert.match(textOf(pane), /written while away/)
})

test('an answer to a request from before the pane was hidden does not count as the read of its return', async () => {
  const { env, pane } = await openAll('board')
  const answers = []
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    const answer = handle(path, opts)
    return isDetail(path) ? new Promise((go) => answers.push(() => go(answer))) : answer
  }
  await env.fireIntervals(1500)
  await setTab(env, false)
  await setTab(env, true)
  await act(async () => answers.shift()())
  await settle()
  assert.equal(answers.length, 1, 'the read of the return is on its way')
  await env.advance(2000)
  assert.match(textOf(pane.querySelector('[data-stale-notice]')), /^Not updating since /)
  await act(async () => answers.shift()())
  await settle()
  assert.equal(textOf(pane.querySelector('[data-stale-notice]')), '')
})

test('a pane that the host takes away and mounts again reads the list, then the Swarm from its last post, once each', async () => {
  const { env, pane } = await openAll('board')
  await unmount(pane)
  env.backend.addPost('a', { author: 'impl-1', text: 'written while away' })
  await env.tick()
  env.clearCalls()
  const again = await mount(env.fake.lastWorkspace().options.render())
  await env.advance(0)
  await settle()
  const reads = env.paths().filter((path) => path !== '/health') // a mount asks that too
  assert.deepEqual(reads.map((path) => path.split(/[?&]rev=/)[0]), ['/swarms', '/swarms/a'])
  assert.match(reads[1], /since=1/)
  assert.match(textOf(again), /written while away/)
})

test('an engine that knows no parts answers a hidden pane and its return as well', async () => {
  const { env, pane } = await openAll('board')
  const { handle } = env.backend
  const paths = []
  env.backend.handle = (path, opts) => {
    paths.push(path)
    const res = handle(path, opts)
    if (path === '/health') return { ...res, detail_parts: undefined }
    if (!isDetail(path)) return res
    const { parts, open_decisions: _, thread_times: __, verdicts: ___, ...old } = res
    return old
  }
  await setTab(env, false)
  env.backend.addPost('a', { author: 'impl-1', text: 'written while away' })
  await env.tick()
  await setTab(env, true)
  assert.match(textOf(pane), /written while away/)
  assert.deepEqual(paths.map((path) => path.split(/[?&]rev=/)[0]), [ACTIVE, '/swarms', '/swarms/a'])
})

test('a pane that is hidden in the middle of a read of the Swarm does not go on to its Decisions', async () => {
  const { env, pane, api } = await openAll('decisions')
  api.add(decision(3))
  const release = hold(env, isDetail)
  await env.fireIntervals(1500)
  assert.equal(release.count(), 1)
  await setTab(env, false)
  env.clearCalls()
  await release()
  assert.deepEqual(asked(env), [ACTIVE], 'the list of that poll, and nothing of the Swarm')
  await setTab(env, true)
  assert.equal(pane.querySelectorAll('[data-decision]').length, 3)
})

test('until the answer the pane shows what it had, and after 2 s it says since when', async () => {
  const { env, pane } = await openAll('board')
  const notice = () => textOf(pane.querySelector('[data-stale-notice]'))
  await setTab(env, false)
  env.backend.addPost('a', { author: 'impl-1', text: 'written while away' })
  await env.advance(120_000)
  await env.tick()
  assert.equal(notice(), '', 'nobody sees a hidden pane')
  const release = hold(env, isDetail)
  await setTab(env, true)
  assert.match(textOf(pane), /first post of a/)
  assert.doesNotMatch(textOf(pane), /written while away/)
  assert.equal(notice(), '')
  await env.advance(2000)
  assert.match(notice(), /^Not updating since \S+( [AP]M)?\.$/)
  await release()
  assert.match(textOf(pane), /written while away/)
  assert.equal(notice(), '')
  await env.advance(5000)
  assert.equal(notice(), '')
})

test('a failure from before the pane was hidden is not told on return when the list answers again', async () => {
  const { env, pane } = await openAll('board')
  const { handle } = env.backend
  env.backend.handle = () => { throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } }) }
  await env.fireIntervals(1500)
  assert.match(textOf(pane.querySelector('[data-stale-notice]')), /Retrying/)
  await setTab(env, false)
  env.backend.handle = handle
  await env.tick()
  const release = hold(env, isDetail)
  await setTab(env, true)
  assert.equal(textOf(pane.querySelector('[data-stale-notice]')), '')
  await release()
  assert.equal(textOf(pane.querySelector('[data-stale-notice]')), '')
})

test('a Swarm that the pane follows to while hidden is read on return, and the pane is never opened', async () => {
  const { env, pane } = await openAll('board')
  const { length } = env.fake.workspaces
  for (const [hide, show] of Object.values(WAYS)) {
    await hide(env)
    env.clearCalls()
    await act(async () => env.fake.focusChat('chat-b'))
    await env.tick()
    assert.deepEqual([titleOf(pane), asked(env)], ['b', [ACTIVE]])
    await act(async () => env.fake.focusChat('chat-a'))
    await env.tick()
    assert.deepEqual([titleOf(pane), asked(env)], ['a', [ACTIVE, ACTIVE]])
    await act(async () => env.fake.focusChat('chat-b'))
    env.clearCalls()
    await show(env)
    assert.deepEqual(asked(env), ['/swarms', '/swarms/b'])
    assert.match(textOf(pane), /first post of b/)
    await act(async () => env.fake.focusChat('chat-a'))
    await env.tick()
  }
  assert.equal(env.fake.workspaces.length, length)
})

test('a hidden pane follows to a Swarm that ended, and to one that starts', async () => {
  const env = await start([swarm('a'), closed('z')])
  const pane = await openOn(env, 'a')
  await setTab(env, false)
  await env.tick()
  await act(async () => env.fake.focusChat('chat-z'))
  assert.equal(titleOf(pane), 'z')
  await act(async () => env.fake.focusChat('chat-new'))
  env.backend.addSwarm(swarm('new'))
  await env.tick()
  assert.equal(titleOf(pane), 'new')
})

test('the pane goes on to the Raw export of a kept Swarm only when somebody sees it', async () => {
  const { env } = await openAll('board')
  await act(async () => env.fake.focusChat('chat-b'))
  await env.tick()
  await openTab(document.querySelector('[data-swarm-board-pane]'), 'history')
  await setTab(env, false)
  env.clearCalls()
  await act(async () => env.fake.focusChat('chat-a'))
  await env.tick()
  assert.deepEqual(asked(env), [ACTIVE])
  await setTab(env, true)
  assert.deepEqual(asked(env).sort(), ['/swarms', '/swarms/a', '/swarms/a/raw', ACTIVE].sort())
})

test('a Swarm that ends while the pane is hidden stays on screen as it was, and is read once more on return', async () => {
  const { env, pane } = await openAll('board')
  const article = pane.querySelector('article[data-seq="1"]')
  await setTab(env, false)
  env.backend.setState('a', 'closed')
  const release = hold(env, isDetail)
  await setTab(env, true) // the list of the return is the first one that says so
  assert.equal(article.isConnected, true, 'the Board did not open anew')
  assert.equal(titleOf(pane), 'a')
  await release()
  assert.equal(article.isConnected, true)
  assert.match(textOf(pane.querySelector('[data-swarm-board-pane]') ?? pane), /Closed/)
  env.clearCalls()
  await setTab(env, false)
  await setTab(env, true)
  assert.deepEqual(asked(env), ['/swarms'])
  assert.equal(article.isConnected, true)
})

// == Swarms that nobody saw start or end ==========================================================

const offline = () => { throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } }) }
/** The Swarm `id` starts and ends between two polls. */
function comesAndGoes(env, id) {
  env.backend.addSwarm(swarm(id))
  env.backend.setState(id, 'closed')
}
const focus = (env, id) => act(async () => env.fake.focusChat(`chat-${id}`))
const wholeReads = (env) => asked(env).filter((path) => path === '/swarms').length

for (const [way, [hide, show]] of Object.entries(WAYS)) {
  test(`a Swarm that started and ended while the client slept is followed with ${way}, by one whole read`, async () => {
    const { env, pane } = await openAll('board')
    await hide(env)
    comesAndGoes(env, 'z')
    await env.advance(120_000)
    await env.tick()
    env.clearCalls()
    await focus(env, 'z')
    for (let n = 0; n < 4; n += 1) await env.tick()
    assert.deepEqual([titleOf(pane), asked(env)], ['z', ['/swarms', ACTIVE, ACTIVE, ACTIVE]])
    await show(env)
    assert.match(textOf(pane), /first post of z/)
  })

  test(`a Swarm that started and ended with ${way} is there on return, also when its chat was in focus all the time`, async () => {
    for (const isFocused of [false, true]) {
      const { env, pane } = await openAll('overview')
      if (isFocused) await focus(env, 'z')
      await hide(env)
      await env.tick()
      comesAndGoes(env, 'z')
      await env.tick()
      env.clearCalls()
      await show(env)
      assert.equal(asked(env)[0], '/swarms')
      if (!isFocused) await focus(env, 'z')
      assert.equal(titleOf(pane), 'z')
      env.unload()
      await cleanup()
    }
  })
}

test('a pane on screen finds what started and ended while the client slept', async () => {
  for (const isFocused of [false, true]) {
    const { env, pane } = await openAll('overview')
    if (isFocused) await focus(env, 'z')
    await env.fireIntervals(1500)
    comesAndGoes(env, 'z')
    await env.advance(120_000)
    env.clearCalls()
    for (let n = 0; n < 3; n += 1) await env.fireIntervals(1500)
    // An ended Swarm on screen is polled by the whole list; the Swarm at work is not.
    if (!isFocused) assert.equal(wholeReads(env), 1)
    if (!isFocused) await focus(env, 'z')
    assert.equal(titleOf(pane), 'z')
    env.unload()
    await cleanup()
  }
})

test('a pane finds what started and ended while its polls failed, and then reads all Swarms no more', async () => {
  const { env, pane } = await openAll('overview')
  await focus(env, 'z')
  await env.fireIntervals(1500)
  const { handle } = env.backend
  env.backend.handle = offline
  for (let n = 0; n < 3; n += 1) await env.fireIntervals(1500)
  comesAndGoes(env, 'z')
  env.backend.handle = handle
  env.clearCalls()
  await env.fireIntervals(1500)
  assert.deepEqual([titleOf(pane), wholeReads(env)], ['z', 1])
  await focus(env, 'a')
  env.clearCalls()
  for (let n = 0; n < 3; n += 1) await env.fireIntervals(1500)
  assert.deepEqual([titleOf(pane), wholeReads(env)], ['a', 0])
})

test('a pane that was closed while a Swarm started and ended opens on it', async () => {
  const { env, pane } = await openAll('overview')
  await unmount(pane)
  await env.tick()
  comesAndGoes(env, 'z')
  await focus(env, 'z')
  env.clearCalls()
  await env.fireIntervals(10_000)
  assert.deepEqual(asked(env), [ACTIVE], 'a closed pane follows nothing')
  const again = await mount(env.fake.lastWorkspace().options.render())
  await env.advance(0)
  await settle()
  assert.equal(titleOf(again), 'z')
})

test('a chat without any Swarm asks for all of them once, and again only while that fails', async () => {
  for (const isHidden of [false, true]) {
    const { env, pane } = await openAll('overview')
    if (isHidden) await setTab(env, false)
    await env.tick()
    const { handle } = env.backend
    for (const failures of [0, 2]) {
      let left = failures
      env.backend.handle = (path, opts) => (/^\/swarms($|\?rev)/.test(path) && left-- > 0 ? offline() : handle(path, opts))
      await focus(env, `none-${failures}`)
      env.clearCalls()
      for (let n = 0; n < 5; n += 1) await env.tick()
      assert.deepEqual([titleOf(pane), wholeReads(env)], ['a', failures + 1])
    }
    env.clearCalls()
    await focus(env, 'b')
    await env.tick()
    assert.equal(wholeReads(env), 0, 'an active Swarm is in the list already')
    env.unload()
    await cleanup()
  }
})

test('a chat that comes in focus while the active Swarms are on their way is not forgotten', async () => {
  const { env, pane } = await openAll('overview')
  await setTab(env, false)
  await env.tick()
  comesAndGoes(env, 'z')
  const release = hold(env, (path) => path.startsWith(ACTIVE))
  await env.fireIntervals(10_000)
  await focus(env, 'z')
  await release()
  assert.equal(titleOf(pane), 'z')
})

test('a hidden window whose timers the host slows down to one a minute never polls all Swarms', async () => {
  const { env } = await openAll('overview')
  await setWindow(env, false)
  await env.tick()
  env.clearCalls()
  for (let n = 0; n < 5; n += 1) {
    await env.advance(60_000)
    await env.fireIntervals(10_000)
  }
  assert.deepEqual(asked(env), Array(5).fill(ACTIVE))
})

// == A Swarm that ended before all its posts were read ============================================

const lastPost = (pane) => Number([...pane.querySelectorAll('article[data-seq]')].map((el) => Number(el.getAttribute('data-seq'))).sort((x, y) => y - x)[0])
/** The pane on `a`, which got `count` posts out of sight and ended; `answer` can change what the backend says then. */
async function backToEnded(count, answer = (res) => res) {
  const { env, pane } = await openAll('overview')
  await setTab(env, false)
  await env.tick()
  env.backend.addPosts('a', count, 'impl-1')
  env.backend.setState('a', 'closed')
  const { handle } = env.backend
  env.backend.handle = (path, opts) => answer(handle(path, opts), path)
  await setTab(env, true)
  return { env, pane }
}
const detailReads = (env) => asked(env).filter((path) => path === '/swarms/a').length

test('an ended Swarm with more posts than one poll reads goes on with the next one, then rests', async () => {
  const { env, pane } = await backToEnded(4_100)
  await env.fireIntervals(1500)
  await env.fireIntervals(10_000)
  await openTab(pane, 'board')
  assert.equal(lastPost(pane), 4_101)
  env.clearCalls()
  await env.tick()
  assert.equal(detailReads(env), 0)
})

test('an ended Swarm goes on after a page that failed', async () => {
  let failures = 1
  const { env, pane } = await backToEnded(450, (res, path) => (path.includes('since=201') && failures-- > 0 ? offline() : res))
  await env.tick()
  await openTab(pane, 'board')
  assert.equal(lastPost(pane), 451)
  env.clearCalls()
  await env.tick()
  assert.equal(detailReads(env), 0)
})

test('an ended Swarm rests when the store has fewer posts than its count says', async () => {
  for (const isCut of [false, true]) {
    let failures = isCut ? 1 : 0
    const { env, pane } = await backToEnded(450, (res, path) => {
      if (res.swarms) return { ...res, swarms: res.swarms.map((s) => (s.id === 'a' ? { ...s, head_seq: 900 } : s)) }
      if (!isDetail(path) || !res.messages) return res
      if (path.includes('since=201') && failures-- > 0) return offline()
      const messages = res.messages.filter((m) => m.seq <= 300)
      return { ...res, head_seq: 900, messages, has_more: messages.at(-1)?.seq < 300 }
    })
    for (let n = 0; n < 3; n += 1) await env.tick()
    await openTab(pane, 'board')
    assert.equal(lastPost(pane), 300)
    env.clearCalls()
    for (let n = 0; n < 3; n += 1) await env.tick()
    assert.equal(detailReads(env), 0)
    env.unload()
    await cleanup()
  }
})

// == What the operator started ====================================================================

const pressed = (pane, n, control) => click(pane.querySelector(`[data-decision="${n}"] [data-decision-control="${control}"]`))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)

for (const [way, [hide, show]] of Object.entries(WAYS)) {
  test(`a Send that is on its way with ${way} arrives, and its answer is there on return`, async () => {
    const { env, pane, api } = await openAll('decisions')
    env.fake.composerSessions = new Set(['chat-a'])
    await act(async () => env.fake.focusChat('chat-a'))
    await pressed(pane, 1, 'agree')
    api.holdNext = true
    await click(bar(pane, 'send'))
    await hide(env)
    await env.tick()
    await act(async () => api.release())
    await settle()
    assert.equal(api.sends.length, 1)
    assert.equal(env.fake.submits.length, 1, 'the Lead was told')
    await show(env)
    assert.match(textOf(pane.querySelector('[data-decisions-status]')), /1 answer saved: D1/)
    assert.deepEqual([...pane.querySelectorAll('[data-decision]')].map((el) => el.getAttribute('data-decision')), ['2'])
  })

  test(`a marked answer, an open form with its note and an open refusal stay with ${way}, also when the Swarm moves on`, async () => {
    const { env, pane, api } = await openAll('decisions')
    api.add(decision(3))
    await env.tick()
    await pressed(pane, 1, 'agree')
    await pressed(pane, 2, 'choose')
    const note = () => pane.querySelector('[data-decision="2"] textarea')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(note(), 'my draft')
      note().dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await pressed(pane, 3, 'refuse')
    const before = [...pane.querySelectorAll('[data-decision]')].map((el) => textOf(el))
    await hide(env)
    api.add(decision(4))
    await env.tick()
    await env.tick()
    await show(env)
    assert.equal(note()?.value, 'my draft')
    assert.deepEqual([...pane.querySelectorAll('[data-decision]')].map((el) => textOf(el)).slice(0, 3), before)
    assert.equal(pane.querySelector('[data-decision="4"]') === null, false, 'and the new one is there')
    assert.equal(textOf(bar(pane, 'send')), 'Send 1 answer')
  })
}

const LONG = Array.from({ length: 500 }, (_, i) => ({ author: 'impl-1', text: `post number ${i + 1}` }))

test('a jump to an old post and a load of older posts go on in a hidden pane', async () => {
  const env = await start([swarm('a', { posts: [...LONG, { author: 'impl-1', text: 'see #20' }] })])
  const pane = await openOn(env, 'a')
  await openTab(pane, 'board')
  let release = hold(env, (path) => path.includes('/messages'))
  await click([...pane.querySelectorAll('article[data-seq="501"] button')].find((el) => textOf(el) === '#20'))
  assert.equal(release.count(), 1)
  await setTab(env, false)
  await release()
  await env.tick()
  await setTab(env, true)
  assert.equal(pane.querySelector('article[data-seq="20"]') === null, false, 'the jump landed')
  const pages = () => env.paths().filter((path) => path.includes('/messages')).length
  assert.equal(pages(), 3)
})

test('the first new post that the operator goes to is there on return', async () => {
  const env = await start([swarm('a', { posts: LONG })])
  env.ctx.storage.set(readMarkKey('a'), 150)
  const pane = await openOn(env, 'a')
  await openTab(pane, 'board')
  const release = hold(env, (path) => path.includes('/messages'))
  await click(pane.querySelector('[data-board-first-new]'))
  assert.equal(release.count(), 1)
  await setWindow(env, false)
  await release()
  await setWindow(env, true)
  assert.equal(pane.querySelector('article[data-seq="151"]') === null, false)
})

// == The transcript ===============================================================================

const line = (text) => ({ role: 'assistant', text, timestamp: 1_800_000_010, row_kind: 'message' })
async function openTranscript(rows) {
  const gateway = fakeGateway({ sessionId: 'chat-a' }).child('sa-1', { rows, running: true })
  const env = await start([swarm('a', { members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { subagent_id: 'sa-1' })], runs: [run('impl-1', { subagent_id: 'sa-1' })] })], { gateway })
  const pane = await openOn(env, 'a')
  await openTab(pane, 'members')
  const openIt = () => click([...memberRow(pane, 'impl-1').querySelectorAll('button')].find((el) => /Transcript/.test(textOf(el) + el.getAttribute('aria-label'))))
  return { env, pane, gateway, openIt, asks: () => env.fake.requests.filter((r) => r.method === 'session.transcript').length }
}

for (const [way, [hide, show]] of Object.entries(WAYS)) {
  test(`with ${way} an open transcript is not read on, and on return it is, at once`, async () => {
    const { env, pane, gateway, openIt, asks } = await openTranscript([line('row one')])
    await openIt()
    const before = asks()
    await hide(env)
    gateway.append('sa-1', line('row two'))
    for (let n = 0; n < 3; n += 1) await env.tick()
    assert.equal(asks(), before)
    assert.equal(env.liveIntervals().filter((timer) => timer.ms === 3000).length, 0)
    await show(env)
    assert.equal(asks(), before + 1)
    assert.match(textOf(pane), /row two.*row one/)
    await env.fireIntervals(3000)
    assert.equal(asks(), before + 2, 'and it goes on')
  })
}

test('the first read of a transcript goes on to its end in a hidden pane, and no tail starts there', async () => {
  const { env, pane, gateway, openIt, asks } = await openTranscript(Array.from({ length: 250 }, (_, i) => line(`row number ${i + 1}`)))
  gateway.hold()
  await openIt()
  await setTab(env, false)
  await gateway.release()
  assert.equal(asks(), 3)
  assert.match(textOf(pane), /row number 250/)
  await env.tick()
  assert.equal(asks(), 3)
  await setTab(env, true)
  assert.equal(asks(), 4)
})

// == What is on the screen, and what is not =======================================================

test('the read mark stays at the last post seen until the posts written while hidden are on the screen', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const env = await start([swarm('a', { posts: LONG.slice(0, 10) })])
  const pane = await openOn(env, 'a')
  const mark = () => env.ctx.storage.get(readMarkKey('a'), null)
  await openTab(pane, 'board')
  await env.advance(2 * READ_MARK_DELAY_MS)
  assert.equal(mark(), 10)
  for (const [hide, show] of Object.values(WAYS)) {
    const seen = mark()
    await hide(env)
    env.backend.addPosts('a', 3, 'impl-1')
    await env.tick()
    await env.advance(10 * READ_MARK_DELAY_MS)
    assert.equal(mark(), seen, 'hidden')
    const release = hold(env, isDetail)
    await show(env)
    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.equal(mark(), seen, 'shown, and not answered yet')
    await release()
    assert.equal(mark(), seen, 'on the screen, but not for long enough')
    await env.advance(2 * READ_MARK_DELAY_MS)
    assert.equal(mark(), seen + 3)
  }
})

test('a reader of old posts finds his place, and more than 200 posts written while hidden leave no gap', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const env = await start([swarm('a', { posts: LONG.slice(0, 210) })])
  env.ctx.storage.set(readMarkKey('a'), 100)
  const pane = await openOn(env, 'a')
  await openTab(pane, 'board')
  const place = () => pane.querySelector('article[data-seq="150"]').getBoundingClientRect().top
  const feed = pane.querySelector('[data-board-feed]')
  await act(async () => {
    feed.scrollTop += place() - feed.getBoundingClientRect().top
    feed.dispatchEvent(new window.Event('scroll'))
  })
  await settle()
  const before = place()
  await setTab(env, false)
  env.backend.addPosts('a', 450, 'impl-1')
  await env.tick()
  env.clearCalls()
  await setTab(env, true)
  assert.deepEqual(env.paths().slice(1).map((path) => new URL(path, 'http://plugin.invalid').searchParams.get('since')), ['210', '410', '610'])
  assert.equal(place(), before)
  assert.equal(pane.querySelector('[data-board-older-new]') === null, true, 'the first new post of this visit was loaded all the time')
})

test('what was written while hidden enters without motion, flashes nothing, and draws no line in the Colony', async () => {
  const { env, pane } = await openAll('board')
  const moved = []
  const before = Object.getOwnPropertyDescriptor(window.Element.prototype, 'animate')
  window.Element.prototype.animate = function animate() {
    moved.push(this.getAttribute('data-seq') ?? [...this.attributes].map((a) => a.name).find((name) => name.startsWith('data-')))
    return { cancel() {} }
  }
  try {
    for (const tab of ['board', 'graph']) {
      await openTab(pane, tab)
      await setTab(env, false)
      moved.length = 0
      env.backend.addPost('a', { author: 'impl-1', text: '@coordinator look at this' })
      await env.tick()
      await setTab(env, true)
      assert.deepEqual([moved, pane.querySelectorAll('[data-beam]').length], [[], 0], tab)
      env.backend.addPost('a', { author: 'impl-1', text: '@coordinator and at this' })
      await env.fireIntervals(1500)
      assert.notDeepEqual(tab === 'board' ? moved : [...pane.querySelectorAll('[data-beam]')].map(() => 1), [], `${tab}: the next post does`)
    }
  } finally {
    if (before) Object.defineProperty(window.Element.prototype, 'animate', before)
    else delete window.Element.prototype.animate
  }
})

// == The chip and the ant =========================================================================

const FACTS = {
  'an open Decision': [{ open_decisions: 2 }, 'Your call (2)', '2 decisions in Title old'],
  'a failed Member': [{ failed_members: 1, needs_attention: 1 }, 'Needs attention', 'Title old: 1 Member failed'],
  'a Stall': [{ stalled: true, reason: 'unknown', next_actor: 'coordinator', stall_episode: 'ep-1' }, 'Needs attention', 'Title old: The work has stopped'],
  'a call of the Lead': [{ stalled: true, reason: 'stopped_with_handoff', next_actor: 'coordinator', needs_you: true, needs_attention: 1, stall_episode: 'ep-1' }, 'Needs you', 'Title old: The Lead waits for a message'],
}
for (const [state, prepare] of Object.entries({
  closed: async (env) => {
    const pane = await openOn(env, 'other')
    await unmount(pane)
    await act(async () => env.fake.lastWorkspace().options.onClose())
  },
  hidden: async (env) => {
    await openOn(env, 'other')
    await setTab(env, false)
  },
})) {
  test(`the chip of a ${state} pane says each reason of a Swarm that is not the open one, behind 120 newer closed Swarms`, async () => {
    for (const [name, [facts, label, reason]] of Object.entries(FACTS)) {
      const env = await start([swarm('old'), swarm('other')])
      const { handle, summary } = env.backend
      let told = {}
      env.backend.summary = (s) => ({ ...summary(s), open_decisions: 0, failed_members: 0, ...(s.id === 'old' ? told : {}) })
      env.backend.handle = (path, opts) => {
        const res = handle(path, opts)
        return res.swarms ? { ...res, swarms: res.swarms.slice(-100) } : res
      }
      const chip = await mount(env.contribution('statusBar.right').render())
      await prepare(env)
      for (let n = 1; n <= 120; n += 1) env.backend.addSwarm(closed(`z${n}`))
      env.clearCalls()
      told = facts
      env.backend.swarm('old').rev += 1
      await env.fireIntervals(10_000)
      const title = chip.querySelector('button').getAttribute('title')
      assert.deepEqual([textOf(chip), title, asked(env)], [label, reason, [ACTIVE]], name)
      env.unload()
      await cleanup()
    }
  })
}

// == One hour =====================================================================================

/** The requests of one hour with the Swarm `a` at work, one post a minute, by their address: `{ address: count }`. */
async function hourOf(env) {
  const { ms } = env.liveIntervals().find((timer) => timer.ms === 1500 || timer.ms === 10_000)
  env.clearCalls()
  for (let at = ms; at <= 3_600_000; at += ms) {
    if (Math.floor(at / 60_000) > Math.floor((at - ms) / 60_000)) env.backend.addPost('a', { author: 'impl-1' })
    await act(async () => {
      for (const timer of env.liveIntervals().filter((other) => other.ms === ms)) timer.fn()
      await new Promise((resolve) => setImmediate(resolve))
    })
  }
  return asked(env).reduce((counts, path) => ({ ...counts, [path]: (counts[path] ?? 0) + 1 }), {})
}

test('the requests of one hour: closed, hidden and shown', async () => {
  const closedPane = await start([swarm('a'), closed('z')])
  assert.deepEqual(await hourOf(closedPane), { [ACTIVE]: 360 })

  for (const [hide] of Object.values(WAYS)) {
    const { env } = await openAll('decisions')
    await hide(env)
    assert.deepEqual(await hourOf(env), { [ACTIVE]: 360 })
    env.unload()
    await cleanup()
  }

  const { env } = await openAll('decisions')
  assert.deepEqual(await hourOf(env), { [ACTIVE]: 2400, '/swarms/a': 2400, '/swarms/a/decisions': 60 })
})
