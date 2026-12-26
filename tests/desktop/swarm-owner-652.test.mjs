// The connection and the profile that own the Swarm on screen get every action of the pane: its transcripts, the link
// to its Lead and the message after an answer. Both stores of these tests hold a Swarm with the same id, the same
// Lead session and the same subagent. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, button, cleanup, click, fakeBackend, fakeGateway, loadFakeSdk, makeCtx, member, memberRow, mount, openPane, readMarkKey, run, settle, setup, textOf, unmount } from './harness.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'

const { fake, host } = await loadFakeSdk()
const { agents, profileRoutes } = host
const { insertText } = host.composer
const { get } = host.state.focusedSessionOwner
/** What a test replaced in the host, also after a failure. */
const restoreHost = () => {
  Object.assign(host, { agents, profileRoutes })
  host.composer.insertText = insertText
  host.state.focusedSessionOwner.get = get
}

const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) {
    env.unload()
    env.restoreHost()
  }
})

const LEAD = 'lead-session'
const ID = 'sw1'
const ELSEWHERE = {
  en: 'This conversation cannot be opened here. It belongs to another connection or profile.',
  'pt-BR': 'Não é possível abrir esta conversa aqui. Ela pertence a outra conexão ou a outro perfil.',
}
const HOME = ['conn-a', 'default']
const REMOTE = ['conn-b', 'default']
const WORK = ['conn-a', 'work']

const nameOf = ([connection, profile]) => `${connection}/${profile}`
const ownerOf = ([connectionId, profile]) => ({ connectionId, profile })

const SECOND_LEAD = 'second-lead'
const secondSwarm = (name) => ({
  id: 'sw2',
  title: `Second of ${name}`,
  lead_session_id: SECOND_LEAD,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { subagent_id: 'sa-1' })],
  posts: [{ text: `post of the second of ${name}` }],
})

/**
 * A Desktop whose window is at home in `conn-a/default`. Every one of `owners` has a store and a gateway of its own,
 * with the same ids: only the title, the post and the row of the transcript name the owner. `ctx.rest` goes where the
 * host sends it: to the owner of the chat in focus, or to the window's in Desktop 1.0.0 to 1.0.2 (`legacy`). With
 * `second` every store has another Swarm too, led by the chat SECOND_LEAD.
 */
async function world(owners = [HOME, REMOTE], { legacy = false, language = 'en', roster, posts = 1, second = false } = {}) {
  restoreHost()
  const stores = new Map()
  for (const owner of owners) {
    const name = nameOf(owner)
    const backend = fakeBackend({
      language,
      swarms: [{
        id: ID,
        title: `Ship of ${name}`,
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { subagent_id: 'sa-1' })],
        runs: [run('impl-1', { subagent_id: 'sa-1' })],
        posts: Array.from({ length: posts }, (_, i) => ({ text: `post ${i + 1} of ${name}` })),
      }, ...(second ? [secondSwarm(name)] : [])],
    })
    const gateway = fakeGateway().child('sa-1', { rows: [{ role: 'user', text: `said in ${name}`, timestamp: 1_800_000_010 }], running: true })
    stores.set(name, { backend, gateway })
  }
  const state = host.state
  const served = () => {
    const at = legacy ? null : state.focusedSessionOwner.get()
    return stores.get(nameOf([at?.connectionId || state.connectionId.get(), at?.profile || (legacy ? state.profile : state.gatewayProfile).get()]))
  }
  const env = await setup({ backend: { handle: (path, opts) => served().backend.handle(path, opts) } })
  env.unload() // `setup` starts at a Desktop without a connection
  if (legacy) fake.legacyHost()
  fake.roster = roster ?? [...new Set(owners.map(([connection]) => connection))].map((connectionId) => ({
    connectionId,
    profiles: owners.filter(([connection]) => connection === connectionId).map(([, profile]) => profile),
  }))
  fake.gateway = (method, params, route) => {
    const store = stores.get(nameOf([route?.connectionId ?? state.connectionId.get(), params.profile]))
    assert.ok(store !== undefined, `a request to ${JSON.stringify([route, params.profile])}`)
    return store.gateway.handle(method, params)
  }
  fake.connectionId.set(HOME[0])
  const ctx = makeCtx(env.backend)
  env.plugin.register(ctx.ctx)
  const all = { ...env, restoreHost, ...ctx, fake, host, store: (owner) => stores.get(nameOf(owner)) }
  envs.push(all)
  return all
}

/** The chat `session` of `owner` comes into focus. */
const focus = async (env, owner, session = LEAD) => {
  await act(async () => {
    env.fake.focusedSessionOwner.set(owner && ownerOf(owner))
    env.fake.focusChat(session)
  })
  await settle()
}
const TABS = { members: '[data-tab="members"]', decisions: '[data-tab="decisions"]', board: '[data-tab="board"]' }
/** Without a turn of the clock, which would also end the two seconds of a visit to the Board. */
const openTab = async (env, pane, tab) => {
  await click(pane.querySelector(TABS[tab]))
  if (tab === 'decisions') await env.tick()
}
/** The pane with the Swarm of `owner`, whose Lead chat is in focus. */
async function open(env, owner, tab = 'members') {
  await focus(env, owner)
  const pane = await openPane(env)
  await env.tick()
  assert.equal(titleOf(pane), `Ship of ${nameOf(owner ?? HOME)}`)
  await openTab(env, pane, tab)
  return pane
}
const titleOf = (pane) => textOf(pane.querySelector('[data-swarm-title]'))
const openTranscript = (pane) => click(memberRow(pane, 'impl-1').querySelector('[data-member-control="transcript"]'))
const openLead = (pane) => click(memberRow(pane, 'coordinator').querySelector('[data-member-control="lead"]'))
const transcript = (pane) => textOf(pane.querySelector('[data-transcript]'))
const noticeOf = (pane) => textOf(pane.querySelector('[data-pane-notice]'))
/** Where every transcript request went: the connection and profile of its route, or `window`, and the profile it names. */
const asked = (env) => env.fake.requests.map(({ route, params }) => [route ? nameOf([route.connectionId, route.profile]) : 'window', params.profile])
const tails = (env) => env.liveIntervals().filter((timer) => timer.ms === 3000).length

// == Transcripts ==================================================================================

test('two connections with the same Swarm: the transcript comes from the connection of the Swarm on screen', async () => {
  const env = await world()
  const pane = await open(env, REMOTE)
  await openTranscript(pane)
  env.store(REMOTE).gateway.append('sa-1', { role: 'assistant', text: 'more from conn-b', timestamp: 1_800_000_020 })
  await env.tick()
  assert.match(transcript(pane), /said in conn-b\/default/)
  assert.match(transcript(pane), /more from conn-b/)
  assert.doesNotMatch(transcript(pane), /conn-a/)
  assert.deepEqual([...new Set(asked(env).map(String))], ['conn-b/default,default'], 'the first page and the tail')
  assert.equal(asked(env).length >= 2, true)
})

test('two profiles with the same Swarm on one connection: the window socket names the profile of the Swarm', async () => {
  const env = await world([HOME, WORK])
  const pane = await open(env, WORK)
  await openTranscript(pane)
  await env.tick()
  assert.match(transcript(pane), /said in conn-a\/work/)
  assert.deepEqual([...new Set(asked(env).map(String))], ['window,work'])
})

test('a chat that the host cannot place: the Swarm is the one of the window, and so is its transcript', async () => {
  const env = await world([HOME, WORK])
  await act(async () => env.fake.profile.set('work')) // the stamp of the chat, which ctx.rest does not follow
  await act(async () => env.fake.gatewayProfile.set('default'))
  const pane = await open(env, null)
  await openTranscript(pane)
  assert.match(transcript(pane), /said in conn-a\/default/)
  assert.deepEqual(asked(env), [['window', 'default']])
})

for (const [why, roster] of [
  ['lists no such profile', [{ connectionId: 'conn-a', profiles: ['default'] }, { connectionId: 'conn-b', profiles: ['work'] }]],
  ['does not know the connection', [{ connectionId: 'conn-a', profiles: ['default'] }]],
  ['cannot read the connection', [{ connectionId: 'conn-a', profiles: ['default'] }, { connectionId: 'conn-b', profiles: ['default'], error: 'offline' }]],
]) {
  test(`a host that ${why}: the pane says so and asks nobody, for a transcript and for the Lead`, async () => {
    for (const [language, sentence] of Object.entries(ELSEWHERE)) {
      const env = await world([HOME, REMOTE], { roster, language })
      const pane = await open(env, REMOTE)
      await openLead(pane)
      assert.equal(noticeOf(pane), sentence)
      await openTranscript(pane)
      await env.tick()
      assert.match(transcript(pane), new RegExp(sentence.replaceAll('.', '\\.')))
      assert.equal(pane.querySelectorAll('[data-transcript-row]').length, 0)
      assert.deepEqual([asked(env), env.fake.openedSessions, tails(env)], [[], [], 0])
    }
  })
}

test('the owner moves between two pages of a transcript: the next page is not asked for, and the late answer paints nothing', async () => {
  for (const isAnnounced of [true, false]) {
    const env = await world([HOME, REMOTE, WORK])
    const { gateway } = env.store(REMOTE)
    gateway.replace('sa-1', Array.from({ length: 150 }, (_, i) => ({ role: 'user', text: `line ${i}`, timestamp: 1_800_000_010 })))
    const pane = await open(env, REMOTE)
    gateway.hold()
    await openTranscript(pane)
    assert.equal(asked(env).length, 1)
    const atom = env.host.state.focusedSessionOwner
    if (isAnnounced) await act(async () => atom.set(ownerOf(WORK)))
    else atom.get = () => ownerOf(WORK)
    await gateway.release()
    assert.equal(asked(env).length, 1, 'no second page')
    assert.doesNotMatch(textOf(pane), /line \d/)
    assert.equal(tails(env), 0)
    await env.tick()
    assert.doesNotMatch(textOf(pane), /conn-b/)
    assert.match(textOf(pane), /Ship of conn-a\/work/)
    env.restoreHost()
  }
})

test('a move that the host did not announce: no request of the old Swarm leaves, and a late answer of it is dropped', async () => {
  const env = await world()
  const pane = await open(env, REMOTE, 'board')
  const { handle } = env.store(REMOTE).backend
  let answer
  env.store(REMOTE).backend.handle = (path, opts) => {
    const now = handle(path, opts)
    return path === '/swarms/sw1/raw' ? new Promise((resolve) => { answer = () => resolve(now) }) : now
  }
  await click(pane.querySelector('[data-tab="history"]'))
  await click(button(pane, 'Raw'))
  assert.equal(typeof answer, 'function', 'the export is on its way')
  env.host.state.focusedSessionOwner.get = () => ownerOf(HOME)
  await act(async () => answer())
  await settle()
  assert.equal(textOf(pane).includes('conn-b'), false, 'the late answer is not drawn')
  env.clearCalls()
  await env.tick()
  assert.equal(env.paths().some((path) => path.startsWith('/swarms/sw1')), true)
  assert.doesNotMatch(textOf(pane), /conn-b/)
})

// == The link to the Lead =========================================================================

test('the Lead button opens the chat of the connection and profile of the Swarm, and the window needs no route', async () => {
  const route = { connectionId: 'conn-b', mode: 'remote', profile: 'default', targetProfile: 'default' }
  for (const [owner, options] of [[REMOTE, { route }], [WORK, { profile: 'work' }], [HOME, {}]]) {
    const env = await world([HOME, REMOTE, WORK])
    const pane = await open(env, owner)
    await focus(env, owner, 'another-chat')
    await openLead(pane)
    assert.deepEqual(env.fake.openedSessions.map(({ sessionId, options: given }) => [sessionId, given ?? {}]), [[LEAD, options]], nameOf(owner))
    assert.equal(noticeOf(pane), '')
  }
})

test('the owner moves while the host looks for the route: no chat is opened', async () => {
  const env = await world()
  const pane = await open(env, REMOTE)
  const { profileRoutes } = env.host
  let found
  env.host.profileRoutes = async (...args) => {
    const routes = await profileRoutes(...args)
    await new Promise((resolve) => { found = resolve })
    return routes
  }
  await openLead(pane)
  await focus(env, HOME)
  await act(async () => found())
  await settle()
  assert.deepEqual([env.fake.openedSessions, noticeOf(pane)], [[], ''])
})

// == The message after an answer ==================================================================

/** The Decisions of `owner`, with one choice made and the chat `inFocus` of that owner in focus. */
async function chosen(env, owner, inFocus) {
  const api = serveDecisions(env.store(owner ?? HOME).backend, ID, [decision(1)])
  const pane = await open(env, owner, 'decisions')
  if (inFocus) await focus(env, owner, inFocus)
  await click(pane.querySelector('[data-decision="1"] [data-decision-control="agree"]'))
  return { api, pane }
}
const send = (pane) => click(pane.querySelector('[data-decisions-bar="send"]'))
const said = (pane) => textOf(pane.querySelector('[data-decisions-status]'))

for (const [what, owner, options] of [
  ['another connection', REMOTE, { route: { connectionId: 'conn-b', mode: 'remote', profile: 'default', targetProfile: 'default' } }],
  ['another profile', WORK, { profile: 'work' }],
]) {
  test(`an answer to a Swarm of ${what}: a chat on screen with the same id gets nothing, the Lead of the Swarm does`, async () => {
    const env = await world([HOME, REMOTE, WORK])
    const { api, pane } = await chosen(env, owner, 'another-chat')
    env.fake.composerSessions = new Set([LEAD]) // the copy of the window is on screen, beside the chat in focus
    const before = []
    env.fake.onOpenSession = () => { before.push(...env.fake.submitAttempts) }
    await send(pane)
    await env.advance(2000)
    assert.equal(api.sends.length, 1)
    assert.deepEqual(env.fake.openedSessions, [{ sessionId: LEAD, options: { awaitHydration: true, expectHistory: true, ...options } }])
    assert.deepEqual(before, [], 'nothing went to a chat of unknown owner')
    assert.deepEqual(env.fake.submits.map(({ sessionId }) => sessionId), [LEAD], 'the opened one got the message once')
  })
}

test('the Lead of another connection is in focus: it gets the message as before, with nothing opened', async () => {
  const env = await world()
  const { pane } = await chosen(env, REMOTE)
  await send(pane)
  assert.deepEqual([env.fake.submits.length, env.fake.openedSessions.length], [1, 0])
})

test('the host has no route to the Lead: the answer stays stored, the pane says so, and no chat is written', async () => {
  for (const [language, sentence] of Object.entries(ELSEWHERE)) {
    const env = await world([HOME, REMOTE], { roster: [{ connectionId: 'conn-a', profiles: ['default'] }], language })
    const { api, pane } = await chosen(env, REMOTE, 'another-chat')
    await send(pane)
    await env.advance(1000)
    assert.equal(noticeOf(pane), sentence)
    assert.match(said(pane), language === 'en' ? /1 answer saved: D1/ : /1 resposta salva: D1/)
    assert.deepEqual([api.sends.length, api.items[0].status], [1, 'answered'])
    await env.advance(60_000)
    assert.deepEqual([env.fake.submitAttempts, env.fake.openedSessions], [[], []])
    // The button is there for a later try, and says the same again.
    await click(button(pane, language === 'en' ? 'Open the Lead chat' : 'Abrir o chat do Lead'))
    assert.equal(noticeOf(pane), sentence)
  }
})

test('Desktop 1.0.0 to 1.0.2: the chat in focus is the copy of another connection, so the message of the window never reaches it', async () => {
  const env = await world([HOME, REMOTE], { legacy: true })
  const { api, pane } = await chosen(env, HOME)
  await focus(env, REMOTE)
  assert.equal(titleOf(pane), '', 'the change of owner is announced')
  await env.tick()
  await click(pane.querySelector(`[data-swarm-row="${ID}"]`))
  await env.tick()
  assert.equal(titleOf(pane), 'Ship of conn-a/default', 'this host reads the window whatever chat is in focus')
  await openTab(env, pane, 'decisions')
  await send(pane)
  await env.advance(60_000)
  assert.equal(api.items[0].status, 'answered')
  assert.deepEqual(env.fake.submitAttempts, [])
  assert.match(said(pane), /1 answer saved: D1/)
})

test('the status for the Lead goes to its composer only when the chat is proven to be the one of the Swarm', async () => {
  const env = await world()
  const pane = await open(env, REMOTE, 'members')
  await click(pane.querySelector('[data-tab="overview"]'))
  await click(button(pane, 'Copy to composer'))
  assert.deepEqual([env.fake.composerInserts.map(({ sessionId }) => sessionId), env.fake.clipboard.length], [[LEAD], 0])
  await focus(env, REMOTE, 'another-chat')
  await click(button(pane, 'Copy to composer'))
  assert.deepEqual([env.fake.composerInserts.length, env.fake.clipboard.length], [1, 1], 'the clipboard, as when no composer answers')
})

// == The read mark ================================================================================

const { READ_MARK_DELAY_MS } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const OLD_KEY = `readMark.${ID}`
const markOf = (env, owner) => env.ctx.storage.get(readMarkKey(ID, ...owner), null)
const setMark = (env, owner, seq) => env.ctx.storage.set(readMarkKey(ID, ...owner), seq)
const oldMark = (env) => env.ctx.storage.get(OLD_KEY, null)
/** The post above the "new" line, or null without one. */
const firstNew = (pane) => pane.querySelector('[data-unread-divider]')?.previousElementSibling?.getAttribute('data-seq') ?? null
const revisit = async (env, pane) => {
  await openTab(env, pane, 'members')
  await openTab(env, pane, 'board')
}

test('what was read in one connection is still new in the copy of the Swarm in another connection or profile', async () => {
  const env = await world([HOME, REMOTE, WORK], { posts: 4 })
  const pane = await open(env, HOME, 'board')
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual([HOME, REMOTE, WORK].map((owner) => markOf(env, owner)), [4, null, null])
  for (const owner of [REMOTE, WORK]) {
    setMark(env, owner, 2)
    await focus(env, owner)
    await env.tick()
    await env.tick()
    await openTab(env, pane, 'board')
    assert.deepEqual([titleOf(pane), firstNew(pane)], [`Ship of ${nameOf(owner)}`, '3'])
  }
  assert.equal(markOf(env, HOME), 4)
})

test('the owner moves while a visit to the Board is counted: nothing is marked, there or here', async () => {
  for (const isAnnounced of [true, false]) {
    const env = await world([HOME, REMOTE], { posts: 4 })
    await open(env, REMOTE, 'board')
    await env.advance(READ_MARK_DELAY_MS - 1)
    const { focusedSessionOwner } = env.host.state
    if (isAnnounced) await act(async () => focusedSessionOwner.set(ownerOf(HOME)))
    else focusedSessionOwner.get = () => ownerOf(HOME)
    await env.advance(1)
    env.restoreHost()
    assert.deepEqual([markOf(env, HOME), markOf(env, REMOTE)], [null, null], isAnnounced ? 'announced' : 'not announced')
  }
})

test('an old mark is certain with one connection and one profile: it moves to the new key and still draws its line', async () => {
  const env = await world([HOME], { posts: 4 })
  env.ctx.storage.set(OLD_KEY, 2)
  const pane = await open(env, HOME, 'board')
  assert.deepEqual([firstNew(pane), markOf(env, HOME), oldMark(env)], ['3', 2, null])
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env, HOME), 4)
})

for (const [why, roster] of [
  ['a second connection', [{ connectionId: 'conn-a', profiles: ['default'] }, { connectionId: 'conn-b', profiles: ['default'] }]],
  ['a second connection that is off', [{ connectionId: 'conn-a', profiles: ['default'] }, { connectionId: 'conn-b', profiles: ['default'], error: 'offline' }]],
  ['a second profile', [{ connectionId: 'conn-a', profiles: ['default', 'work'] }]],
  ['only another connection', [{ connectionId: 'conn-b', profiles: ['default'] }]],
]) {
  test(`an old mark is dropped when the host names ${why}`, async () => {
    const env = await world([HOME], { posts: 4, roster })
    env.ctx.storage.set(OLD_KEY, 2)
    const pane = await open(env, HOME, 'board')
    assert.deepEqual([firstNew(pane), markOf(env, HOME), oldMark(env)], [null, null, null])
  })
}

test('an old mark waits while the window names no connection, and is certain once it does', async () => {
  const env = await world([HOME], { posts: 4 })
  const { handle } = env.store(HOME).backend
  env.ctx.storage.set(OLD_KEY, 2)
  env.fake.roster = [{ connectionId: 'conn-a', profiles: ['default'] }]
  env.backend.handle = (path, opts) => handle(path, opts)
  await act(async () => env.fake.connectionId.set(null))
  const pane = await openPane(env)
  await env.tick()
  assert.deepEqual([oldMark(env), markOf(env, HOME)], [2, null])
  await focus(env, HOME)
  await act(async () => env.fake.connectionId.set('conn-a'))
  await env.tick()
  await env.tick()
  await openTab(env, pane, 'board')
  assert.deepEqual([firstNew(pane), markOf(env, HOME), oldMark(env)], ['3', 2, null])
})

test('an old mark is neither used nor removed while the host cannot tell, and never replaces a new one', async () => {
  const env = await world([HOME], { posts: 4 })
  env.host.agents = async () => { throw new Error('This Desktop build cannot enumerate multi-source agents.') }
  env.ctx.storage.set(OLD_KEY, 2)
  let pane = await open(env, HOME, 'board')
  env.restoreHost()
  assert.deepEqual([firstNew(pane), oldMark(env)], [null, 2])

  const later = await world([HOME], { posts: 4 })
  later.ctx.storage.set(OLD_KEY, 1)
  setMark(later, HOME, 3)
  pane = await open(later, HOME, 'board')
  assert.deepEqual([firstNew(pane), markOf(later, HOME), oldMark(later)], ['4', 3, null])
})

test('a stored value that is no post number is no mark, under either key', async () => {
  for (const value of ['4', -1, 0, 1.5, { seq: 2 }, true]) {
    for (const key of [OLD_KEY, readMarkKey(ID, ...HOME)]) {
      const env = await world([HOME], { posts: 4 })
      env.ctx.storage.set(key, value)
      const pane = await open(env, HOME, 'board')
      assert.equal(firstNew(pane), null, JSON.stringify([key, value]))
      await env.advance(READ_MARK_DELAY_MS)
      assert.equal(markOf(env, HOME), 4)
    }
  }
})

test('a store that went back: a mark above its end is dropped after a full read, so the next posts are new again', async () => {
  const env = await world([HOME], { posts: 4 })
  setMark(env, HOME, 9)
  const pane = await open(env, HOME, 'board')
  assert.deepEqual([firstNew(pane), markOf(env, HOME)], [null, null])
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env, HOME), 4)
  await openTab(env, pane, 'members')
  env.store(HOME).backend.addPost(ID, { text: 'post 5' })
  await env.tick()
  await openTab(env, pane, 'board')
  assert.equal(firstNew(pane), '5')

  // The same with the Swarm open: the poll after the end that it knows is answered with the whole Swarm.
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env, HOME), 5)
  const swarm = env.store(HOME).backend.swarm(ID)
  swarm.posts.splice(2)
  swarm.rev += 1
  await openTab(env, pane, 'members')
  await env.tick()
  assert.equal(markOf(env, HOME), null)
  env.store(HOME).backend.addPost(ID, { text: 'post 3 again' })
  await env.tick()
  await openTab(env, pane, 'board')
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env, HOME), 3)
})

test('a second window is ahead: a page that left before its mark, or a delta, never takes that mark back', async () => {
  const env = await world([HOME], { posts: 4 })
  const { backend } = env.store(HOME)
  const { handle } = backend
  await focus(env, HOME, 'another-chat')
  const pane = await openPane(env)
  let release
  backend.handle = (path, opts) => {
    const now = handle(path, opts)
    return path === `/swarms/${ID}` ? new Promise((resolve) => { release = () => resolve(now) }) : now
  }
  await click(pane.querySelector(`[data-swarm-row="${ID}"]`))
  await env.fireIntervals(1500)
  assert.equal(typeof release, 'function', 'the full read is on its way')
  setMark(env, HOME, 6) // the other window read two posts more meanwhile
  await act(async () => release())
  backend.handle = handle
  await settle()
  await openTab(env, pane, 'board')
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual([firstNew(pane), markOf(env, HOME)], [null, 6])
  backend.addPost(ID, { text: 'post 5' })
  await env.tick()
  await revisit(env, pane)
  await env.advance(READ_MARK_DELAY_MS)
  assert.equal(markOf(env, HOME), 6)
})

// == As before ====================================================================================

for (const legacy of [false, true]) {
  test(`one connection and one profile${legacy ? ', Desktop 1.0.0 to 1.0.2' : ''}: every call to the host is the one of before`, async () => {
    const env = await world([HOME], { legacy, posts: 4 })
    env.host.profileRoutes = async () => { throw new Error('not needed') }
    setMark(env, HOME, 2)
    const { pane } = await chosen(env, HOME, 'another-chat')
    env.fake.composerSessions = new Set()
    env.fake.onOpenSession = () => env.fake.composerSessions.add(LEAD)
    await send(pane)
    await env.advance(2000)
    assert.equal(env.fake.submits.length, 1)
    await openTab(env, pane, 'members')
    await openLead(pane)
    assert.deepEqual(env.fake.openedSessions.map(({ sessionId, options }) => [sessionId, options ?? {}]), [
      [LEAD, { awaitHydration: true, expectHistory: true }],
      [LEAD, {}],
    ])
    await openTranscript(pane)
    assert.deepEqual(env.fake.requests, [{
      method: 'session.transcript',
      params: { session_id: LEAD, subagent_id: 'sa-1', cursor: null, limit: 100, order: 'oldest', profile: 'default' },
    }])
    await openTab(env, pane, 'board')
    assert.equal(firstNew(pane), '3')
  })
}

// == Proof of the owner ===========================================================================
//
// `host.composer` knows a chat by its id alone, so a text goes to a composer only when the owner of that chat is proven.

/** The host names no owner for any chat, as when it knows two owners of one id. `restoreHost` ends it. */
const nameNobody = (env) => {
  env.host.state.focusedSessionOwner.get = () => null
}
/** The list of agents answers only when `release` is called. `calls` counts how often it was asked. */
function slowRoster(env) {
  const { agents } = env.host
  const waiting = []
  const slow = { calls: 0, release: async () => { await act(async () => waiting.splice(0).forEach((go) => go())); await settle() } }
  env.host.agents = async () => {
    slow.calls += 1
    await new Promise((resolve) => waiting.push(resolve))
    return agents()
  }
  return slow
}
const tellAgain = (pane) => click(pane.querySelector('[data-decisions-tell="answers"]'))
const UNPROVEN = [
  ['the host names no owner for the Lead chat in focus', LEAD],
  ['another chat is in focus', 'another-chat'],
]

for (const legacy of [false, true]) {
  for (const other of [REMOTE, WORK]) {
    for (const [why, inFocus] of UNPROVEN) {
      const where = `${legacy ? 'Desktop 1.0.0 to 1.0.2, ' : ''}a copy in ${nameOf(other)}, ${why}`
      test(`${where}: an answer goes to no chat, the pane says so, and the operator can try again`, async () => {
        const env = await world([HOME, other], { legacy })
        nameNobody(env)
        const { api, pane } = await chosen(env, null, inFocus)
        env.fake.composerSessions = new Set([LEAD]) // the only one on screen, and it may be the copy
        await send(pane)
        await env.advance(60_000)
        assert.deepEqual([env.fake.submitAttempts, noticeOf(pane)], [[], ''], 'the notice had its time')
        assert.equal(api.items[0].status, 'answered')
        assert.match(said(pane), /1 answer saved: D1/)
        await tellAgain(pane)
        await env.advance(8000)
        assert.deepEqual([env.fake.submitAttempts, noticeOf(pane)], [[], ELSEWHERE.en])
        env.restoreHost()
        await tellAgain(pane)
        await env.advance(1000)
        assert.deepEqual(env.fake.submits.map(({ sessionId }) => sessionId), [LEAD], 'the host names the owner now')
      })

      test(`${where}: the message waits until the pane opened the chat of the owner`, async () => {
        const env = await world([HOME, other], { legacy })
        const { pane } = await chosen(env, null, inFocus)
        env.fake.composerSessions = new Set([LEAD])
        const before = []
        env.fake.onOpenSession = () => { before.push(...env.fake.submitAttempts) }
        await send(pane)
        await env.advance(1000)
        assert.deepEqual(env.fake.openedSessions.map(({ options }) => options.profile), ['default'], 'the host learns the owner')
        assert.deepEqual([before.length, env.fake.submits.length], [0, 1])
      })

      test(`${where}: the status for the Lead goes to the clipboard`, async () => {
        const env = await world([HOME, other], { legacy })
        await focus(env, null, inFocus)
        const pane = await openPane(env)
        await env.tick()
        if (inFocus !== LEAD) await click(pane.querySelector(`[data-swarm-row="${ID}"]`))
        await env.tick()
        await click(pane.querySelector('[data-tab="overview"]'))
        await env.advance(60_000) // past the first screen of a new Swarm
        await click(button(pane, 'Copy to composer'))
        assert.deepEqual([env.fake.composerInserts.length, env.fake.clipboard.length], [0, 1])
        assert.equal(noticeOf(pane), 'Copied to the clipboard. Open a chat and paste it.')
      })
    }
  }
}

test('the chat in focus has the id of the Lead and another owner: the pane opens nothing and says so', async () => {
  const env = await world([HOME, REMOTE], { legacy: true })
  const { pane } = await chosen(env, HOME)
  await focus(env, REMOTE)
  await env.tick()
  await click(pane.querySelector(`[data-swarm-row="${ID}"]`))
  await env.tick()
  await openTab(env, pane, 'decisions')
  await send(pane)
  assert.deepEqual([env.fake.openedSessions, env.fake.submitAttempts, noticeOf(pane)], [[], [], ELSEWHERE.en])
})

for (const [why, agents] of [
  ['fails', async () => { throw new Error('This Desktop build cannot enumerate multi-source agents.') }],
  ['is missing', undefined],
  ['does not answer', () => new Promise(() => {})],
  ['has a connection with an error', async () => ({ agents: [ownerOf(HOME)], sources: [{ connectionId: 'conn-a', error: 'offline' }] })],
]) {
  test(`the list of agents ${why}: that is no proof, so the pane opens the chat first; a later try can succeed`, async () => {
    const env = await world([HOME])
    nameNobody(env)
    env.host.agents = agents
    const { pane } = await chosen(env, null, 'another-chat')
    await send(pane)
    await env.advance(3000)
    await env.advance(20_000)
    assert.deepEqual([env.fake.submitAttempts, env.fake.openedSessions.length], [[], 1])
    assert.match(said(pane), /1 answer saved: D1/)
    await click(pane.querySelector('[data-tab="overview"]'))
    await click(button(pane, 'Copy to composer'))
    await env.advance(3000)
    assert.deepEqual([env.fake.composerInserts.length, env.fake.clipboard.length], [0, 1])
    env.restoreHost()
    nameNobody(env)
    await openTab(env, pane, 'decisions')
    await tellAgain(pane)
    assert.equal(env.fake.submits.length, 1, 'the list proves it now')
  })
}

for (const legacy of [false, true]) {
  test(`one connection and one profile${legacy ? ', Desktop 1.0.0 to 1.0.2' : ''}: no owner is named and nothing new happens; the list is read once for each text`, async () => {
    for (const [, inFocus] of UNPROVEN) {
      const env = await world([HOME], { legacy })
      let asks = 0
      const { agents } = env.host
      env.host.agents = () => { asks += 1; return agents() }
      const { pane } = await chosen(env, null, inFocus)
      for (let i = 0; i < 5; i += 1) await env.tick()
      assert.equal(asks, 0, 'no poll asks')
      await send(pane)
      assert.deepEqual([env.fake.submits.length, env.fake.openedSessions.length, noticeOf(pane), asks], [1, 0, '', 1])
      await click(pane.querySelector('[data-tab="overview"]'))
      await click(button(pane, 'Copy to composer'))
      assert.deepEqual([env.fake.composerInserts.length, env.fake.clipboard.length, asks], [1, 0, 2])
    }
  })
}

// == What comes back late =========================================================================

/** The ways to leave the Swarm on screen. */
const LEAVE = {
  'the owner moves': (env) => focus(env, HOME),
  'the reader goes back to the list': async (env, pane) => {
    await click(button(pane, 'Swarms'))
  },
  'the operator clicks the chat of another Swarm': (env) => focus(env, REMOTE, SECOND_LEAD),
}
for (const [what, leave] of Object.entries(LEAVE)) {
  test(`${what} while the host opens the Lead chat: its refusal says nothing about what is on screen now`, async () => {
    const env = await world([HOME, REMOTE], { second: true })
    const pane = await open(env, REMOTE)
    let refuse
    env.fake.onOpenSession = () => new Promise((resolve, reject) => { refuse = () => reject(new Error('offline')) })
    await openLead(pane)
    assert.equal(typeof refuse, 'function', 'the open is on its way')
    await leave(env, pane)
    await env.tick()
    await act(async () => refuse())
    await settle()
    assert.equal(noticeOf(pane), '')
  })

  test(`${what} while the composer takes a text: its refusal draws no late notice`, async () => {
    const env = await world([HOME, REMOTE], { second: true })
    const pane = await open(env, REMOTE)
    await click(pane.querySelector('[data-tab="overview"]'))
    let refuse
    env.host.composer.insertText = () => new Promise((resolve) => { refuse = () => resolve(false) })
    await click(button(pane, 'Copy to composer'))
    await leave(env, pane)
    env.fake.clipboardFails = true
    await act(async () => refuse())
    await settle()
    assert.equal(noticeOf(pane), '')
  })

  test(`${what} while the host lists its agents for a text: nothing is inserted, and no late notice is drawn`, async () => {
    const env = await world([HOME, REMOTE], { second: true })
    const pane = await open(env, REMOTE)
    await focus(env, REMOTE, 'another-chat')
    await click(pane.querySelector('[data-tab="overview"]'))
    const slow = slowRoster(env)
    await click(button(pane, 'Copy to composer'))
    assert.equal(slow.calls, 1)
    await leave(env, pane)
    env.fake.clipboardFails = true
    await slow.release()
    assert.deepEqual([env.fake.composerInserts.length, noticeOf(pane)], [0, ''])
  })
}

test('the refusal of an open that is still on screen is told as before', async () => {
  const env = await world()
  const pane = await open(env, REMOTE)
  env.fake.onOpenSession = async () => { throw new Error('offline') }
  await openLead(pane)
  assert.equal(noticeOf(pane), 'Could not open the Lead session.')
})

/** Every route waits until `release`. */
function slowRoutes(env) {
  const { profileRoutes } = env.host
  let go
  env.host.profileRoutes = async (...args) => {
    await new Promise((resolve) => { go = resolve })
    return profileRoutes(...args)
  }
  return async () => { await act(async () => go()); await settle() }
}
const closePane = async (env, pane) => {
  await act(async () => env.fake.lastWorkspace().options.onClose())
  await unmount(pane)
}

test('the pane closes while the host looks for the route to the Lead: no chat is opened', async () => {
  const env = await world()
  const pane = await open(env, REMOTE)
  const release = slowRoutes(env)
  await openLead(pane)
  await closePane(env, pane)
  await release()
  assert.deepEqual(env.fake.openedSessions, [])
})

test('the pane closes while a message is on its way to the Lead: it ends there, and the answer stays stored', async () => {
  for (const at of ['the route', 'the open', 'the Send']) {
    const env = await world()
    const { api, pane } = await chosen(env, REMOTE, at === 'the Send' ? LEAD : 'another-chat')
    let release
    if (at === 'the route') release = slowRoutes(env)
    const later = (next) => new Promise((resolve) => { release = async () => { await act(async () => resolve(next)); await settle() } })
    if (at === 'the open') env.fake.onOpenSession = () => later()
    if (at === 'the Send') {
      const { backend } = env.store(REMOTE)
      const { handle } = backend
      backend.handle = (path, opts) => (path.endsWith('/answers') ? later(handle(path, opts)) : handle(path, opts))
    }
    await send(pane)
    await closePane(env, pane)
    await release()
    await env.advance(60_000)
    assert.deepEqual([env.fake.submitAttempts, env.fake.openedSessions.length], [[], at === 'the open' ? 1 : 0], at)
    assert.equal(api.items[0].status, 'answered')
    const again = await openPane(env)
    await env.tick()
    if (again.querySelector(TABS.decisions) === null) await click(again.querySelector(`[data-swarm-row="${ID}"]`))
    await env.tick()
    await openTab(env, again, 'decisions')
    assert.match(said(again), /1 answer saved: D1/, at)
  }
})

// == The old read mark, whatever answers first ====================================================

/** Open the Swarm of `HOME` from the list while the host still thinks about its agents. The ticks of the pane are not
 *  waited for: one of them waits for the host. */
async function openWhileAsking(env) {
  await focus(env, HOME, 'another-chat')
  await act(async () => env.contribution('palette').data.run())
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.advance(0) // not a tick, which would also end the wait
  await click(pane.querySelector(`[data-swarm-row="${ID}"]`))
  await env.fireIntervals(1500)
  return pane
}
/** Hold the full read of the Swarm; `release` lets it go. */
function slowDetail(env) {
  const { backend } = env.store(HOME)
  const { handle } = backend
  let go
  backend.handle = (path, opts) => {
    const now = handle(path, opts)
    return path === `/swarms/${ID}` ? new Promise((resolve) => { go = () => resolve(now) }) : now
  }
  return async () => {
    backend.handle = handle
    await act(async () => go?.()) // the pane may not have asked yet
    await settle()
  }
}
const isBoardDrawn = (pane) => pane.querySelector('[data-seq]') !== null

for (const legacy of [false, true]) {
  for (const order of ['the list of agents first', 'the full read first']) {
    test(`${legacy ? 'Desktop 1.0.0 to 1.0.2, ' : ''}${order}: an ordinary old mark draws its line, one above the end is never used`, async () => {
      for (const [mark, line, kept] of [[2, '3', 2], [9, null, null]]) {
        const env = await world([HOME], { posts: 4, legacy })
        env.ctx.storage.set(OLD_KEY, mark)
        const slow = slowRoster(env)
        const readDetail = slowDetail(env)
        const pane = await openWhileAsking(env)
        await openTab(env, pane, 'board') // the reader is there before the host answers
        for (const next of order === 'the full read first' ? [readDetail, slow.release] : [slow.release, readDetail]) await next()
        assert.deepEqual([isBoardDrawn(pane), firstNew(pane), markOf(env, HOME), oldMark(env)], [true, line, kept, null], `mark ${mark}`)
        await env.advance(READ_MARK_DELAY_MS)
        assert.equal(markOf(env, HOME), 4)
        await openTab(env, pane, 'members')
        env.store(HOME).backend.addPost(ID, { text: 'post 5' })
        await env.tick()
        await openTab(env, pane, 'board')
        assert.equal(firstNew(pane), '5')
      }
    })
  }
}

test('the list of agents takes too long: the Swarm opens without the old mark, and a late answer never brings it in', async () => {
  for (const mark of [2, 9]) {
    const env = await world([HOME], { posts: 4 })
    env.ctx.storage.set(OLD_KEY, mark)
    const slow = slowRoster(env)
    const pane = await openWhileAsking(env)
    await env.advance(3000)
    await openTab(env, pane, 'board')
    assert.deepEqual([isBoardDrawn(pane), firstNew(pane)], [true, null])
    await slow.release()
    assert.equal(markOf(env, HOME), null)
    await env.advance(READ_MARK_DELAY_MS)
    assert.equal(markOf(env, HOME), 4)
  }
})

test('a late list that names a second connection still drops the old mark, so no later visit waits for it', async () => {
  const env = await world([HOME], { posts: 4, roster: [{ connectionId: 'conn-a', profiles: ['default'] }, { connectionId: 'conn-b', profiles: [], error: 'offline' }] })
  env.ctx.storage.set(OLD_KEY, 2)
  const slow = slowRoster(env)
  await openWhileAsking(env)
  await env.advance(3000)
  await focus(env, null, 'another-chat')
  await slow.release()
  assert.deepEqual([oldMark(env), markOf(env, HOME)], [null, null])
})

test('while one Swarm waits for its old mark, another Swarm opens at once', async () => {
  const env = await world([HOME], { posts: 4 })
  const { backend } = env.store(HOME)
  backend.addSwarm({ id: 'sw2', title: 'Second', members: [member('coordinator', { role: 'coordinator' })], posts: [{ text: 'post of the second' }] })
  env.ctx.storage.set(OLD_KEY, 2)
  const slow = slowRoster(env)
  const pane = await openWhileAsking(env)
  await openTab(env, pane, 'board')
  assert.equal(isBoardDrawn(pane), false)
  await click(button(pane, 'Swarms'))
  await click(pane.querySelector('[data-swarm-row="sw2"]'))
  await env.fireIntervals(1500)
  await openTab(env, pane, 'board')
  assert.match(textOf(pane), /post of the second/)
  await slow.release()
  assert.match(textOf(pane), /post of the second/)
  assert.equal(markOf(env, HOME), 2)
})

test('the owner moves while a Swarm waits for its old mark: the Swarm of the new owner is the one drawn', async () => {
  const env = await world([HOME, REMOTE], { posts: 4 })
  env.ctx.storage.set(OLD_KEY, 2)
  const slow = slowRoster(env)
  const pane = await openWhileAsking(env)
  await focus(env, REMOTE)
  await slow.release()
  assert.doesNotMatch(textOf(pane), /conn-a/)
  await env.tick()
  await env.tick()
  assert.equal(titleOf(pane), 'Ship of conn-b/default')
  assert.deepEqual([markOf(env, HOME), markOf(env, REMOTE), oldMark(env)], [null, null, null])
})

test('without an old mark the host is not asked, and the Board waits for nobody', async () => {
  const env = await world([HOME], { posts: 4 })
  setMark(env, HOME, 2)
  const slow = slowRoster(env)
  const pane = await openWhileAsking(env)
  await openTab(env, pane, 'board')
  assert.deepEqual([slow.calls, isBoardDrawn(pane), firstNew(pane)], [0, true, '3'])
})

// == Together with the pane that follows the chat in focus ========================================
//
// Another chat comes into focus, so the pane changes its Swarm by itself. It takes only a Swarm of the owner of that
// chat, and nothing that is on its way takes the operator out of the chat that he clicked.

/** The host has moved to `owner`, and has not told it yet. The host derives the owner from the chat in focus, so
 *  whoever hears of the chat first can read the new owner already. `restoreHost` ends it. */
const moveQuietly = (env, owner) => {
  env.host.state.focusedSessionOwner.get = () => ownerOf(owner)
}
/** Open the pane, and look at it before it reads anything. */
const firstPicture = async (env) => {
  await act(async () => env.contribution('palette').data.run())
  return mount(env.fake.lastWorkspace().options.render())
}

for (const other of [REMOTE, WORK]) {
  test(`a click on the chat with the id of this Lead in ${nameOf(other)}: the pane never takes the Swarm of the owner before for it`, async () => {
    const env = await world([HOME, other])
    await focus(env, HOME, 'another-chat')
    const pane = await openPane(env)
    assert.equal(pane.querySelector(`[data-swarm-row="${ID}"]`) !== null, true)
    moveQuietly(env, other)
    await act(async () => env.fake.focusChat(LEAD))
    assert.equal(titleOf(pane), '', 'the list of the owner before is gone')
    await env.tick()
    await env.tick()
    assert.equal(titleOf(pane), `Ship of ${nameOf(other)}`)
  })

  test(`the owner moves to ${nameOf(other)} while the pane is closed: its first picture is no Swarm of the owner before`, async () => {
    const env = await world([HOME, other])
    await closePane(env, await open(env, HOME))
    moveQuietly(env, other)
    const pane = await firstPicture(env)
    assert.equal(titleOf(pane), '')
    await env.tick()
    await env.tick()
    assert.equal(titleOf(pane), `Ship of ${nameOf(other)}`)
  })

  test(`two chats with one id, here and in ${nameOf(other)}: a click brings the Swarm of the one clicked, also after a choice by hand`, async () => {
    const env = await world([HOME, other], { second: true })
    const pane = await open(env, HOME)
    for (const owner of [other, HOME]) {
      await click(button(pane, 'Swarms'))
      await click(pane.querySelector('[data-swarm-row="sw2"]'))
      await env.tick()
      assert.match(titleOf(pane), /^Second of/, 'the choice by hand stays')
      await focus(env, owner)
      assert.equal(titleOf(pane), '')
      await env.tick()
      await env.tick()
      assert.equal(titleOf(pane), `Ship of ${nameOf(owner)}`)
    }
  })
}

test('Desktop 1.0.0 to 1.0.2: a click on a chat of another connection never brings the Swarm of the window for it', async () => {
  const env = await world([HOME, REMOTE], { legacy: true })
  const pane = await open(env, HOME)
  await focus(env, REMOTE)
  for (let i = 0; i < 3; i += 1) await env.tick()
  assert.equal(titleOf(pane), '', 'this host reads the window alone, whose Swarm has another chat with this id')
  await act(async () => env.contribution('palette').data.run())
  await env.tick()
  assert.equal(titleOf(pane), '', 'nor does the command')
  await click(pane.querySelector(`[data-swarm-row="${ID}"]`))
  await env.tick()
  await env.tick()
  assert.equal(titleOf(pane), 'Ship of conn-a/default', 'a choice by hand still shows it, and stays')
  await act(async () => env.contribution('palette').data.run())
  await env.tick()
  assert.equal(titleOf(pane), '', 'the command goes back to the list, as for any chat without a Swarm')
  await focus(env, HOME)
  await env.tick()
  await env.tick()
  assert.equal(titleOf(pane), 'Ship of conn-a/default')
})

for (const [what, chat, title] of [
  ['the chat of another Swarm', SECOND_LEAD, 'Second of conn-b/default'],
  ['a chat without a Swarm', 'plain-chat', 'Ship of conn-b/default'],
]) {
  test(`a click on ${what} while a message is on its way: the pane does not bring the Lead chat to the front`, async () => {
    for (const at of ['the proof', 'the route']) {
      const env = await world([HOME, REMOTE], { second: true })
      const { api, pane } = await chosen(env, REMOTE, 'another-chat')
      const release = at === 'the proof' ? slowRoster(env).release : slowRoutes(env)
      await send(pane)
      await focus(env, REMOTE, chat)
      await release()
      await env.advance(60_000)
      assert.deepEqual([env.fake.openedSessions, env.fake.submitAttempts, noticeOf(pane), titleOf(pane)], [[], [], '', title], at)
      assert.equal(api.items[0].status, 'answered')
      env.restoreHost()
      await focus(env, REMOTE)
      await env.tick()
      assert.equal(titleOf(pane), 'Ship of conn-b/default')
      await openTab(env, pane, 'decisions')
      assert.match(said(pane), /1 answer saved: D1/, 'the answer waits there, with its button')
      await tellAgain(pane)
      assert.deepEqual(env.fake.submits.map(({ sessionId }) => sessionId), [LEAD])
    }
  })

  test(`a click on ${what} while the host looks for the route to the Lead: the chat that was clicked stays`, async () => {
    const env = await world([HOME, REMOTE], { second: true })
    const pane = await open(env, REMOTE)
    await focus(env, REMOTE, 'another-chat')
    const release = slowRoutes(env)
    await openLead(pane)
    await focus(env, REMOTE, chat)
    await release()
    assert.deepEqual([env.fake.openedSessions, noticeOf(pane), titleOf(pane)], [[], '', title])
  })
}

test('the operator goes to the Lead chat himself while a message or the link to it waits: both go on', async () => {
  for (const [what, go] of Object.entries({ message: send, link: openLead })) {
    const env = await world()
    const { pane } = await chosen(env, REMOTE, 'another-chat')
    if (what === 'link') await openTab(env, pane, 'members')
    const release = slowRoutes(env)
    await go(pane)
    await focus(env, REMOTE)
    await release()
    await env.advance(2000)
    assert.deepEqual([env.fake.openedSessions.length, env.fake.submits.map(({ sessionId }) => sessionId)], [1, what === 'link' ? [] : [LEAD]], what)
  }
})

test('one connection and one profile: a click on another chat does not stop a message that needs no change of chat', async () => {
  const env = await world([HOME], { second: true })
  nameNobody(env)
  const slow = slowRoster(env)
  const { pane } = await chosen(env, null, 'another-chat')
  await send(pane)
  await focus(env, null, SECOND_LEAD)
  await slow.release()
  assert.deepEqual([env.fake.submits.map(({ sessionId }) => sessionId), env.fake.openedSessions, titleOf(pane)], [[LEAD], [], 'Second of conn-a/default'])
})

test('a click on another chat after the pane opened the Lead chat: that chat and its Swarm stay, and no late notice is drawn', async () => {
  const env = await world([HOME, REMOTE], { second: true })
  const { pane } = await chosen(env, REMOTE, 'another-chat')
  env.fake.composerLoading.add(LEAD)
  await send(pane)
  assert.equal(env.fake.openedSessions.length, 1)
  await focus(env, REMOTE, SECOND_LEAD)
  env.fake.composerLoading.clear()
  await env.advance(60_000)
  assert.deepEqual([env.fake.openedSessions.length, env.fake.submitAttempts, noticeOf(pane), titleOf(pane)], [1, [], '', 'Second of conn-b/default'])
})

test('the pane is closed and open again on the same Swarm: what was on its way to the Lead does not go on', async () => {
  const env = await world()
  const release = slowRoutes(env)
  const pane = await open(env, REMOTE)
  await openLead(pane)
  await closePane(env, pane)
  const again = await openPane(env)
  assert.equal(titleOf(again), 'Ship of conn-b/default')
  await release()
  assert.deepEqual([env.fake.openedSessions, noticeOf(again)], [[], ''])
})

/** What the operator can send from the Decisions tab: how, and the button that tells the Lead later. */
const SENDS = {
  'an answer': [
    async (pane) => {
      await click(pane.querySelector('[data-decision="1"] [data-decision-control="agree"]'))
      await send(pane)
    },
    '[data-decisions-tell="answers"]',
  ],
  'a request for context': [
    async (pane) => {
      await click(pane.querySelector('[data-decision="1"] [data-decision-control="context"]'))
      await click(pane.querySelector('[data-decision="1"] input[value="today"]'))
      await click(pane.querySelector('[data-decision="1"] [data-decision-control="context-send"]'))
    },
    '[data-decision-control="context-again"]',
  ],
  'a request for a check': [
    async (pane) => {
      await click(pane.querySelector('[data-decisions-bar="check"]'))
      await click(pane.querySelector('[data-decision="1"] [data-decision-control="check-mark"]'))
      await click(pane.querySelector('[data-decisions-bar="check-send"]'))
    },
    '[data-decisions-tell="checks"]',
  ],
}
for (const [what, [sendIt, button]] of Object.entries(SENDS)) {
  test(`${what} is on its way to the backend when the pane is closed and opened again: it is stored, and no chat gets a message`, async () => {
    const env = await world()
    const { backend } = env.store(REMOTE)
    const api = serveDecisions(backend, ID, [decision(1)])
    const pane = await open(env, REMOTE, 'decisions')
    const { handle } = backend
    let release
    backend.handle = (path, opts) => {
      const answer = handle(path, opts)
      return path.endsWith('/answers') ? new Promise((resolve) => { release = () => resolve(answer) }) : answer
    }
    await sendIt(pane)
    assert.equal(typeof release, 'function', 'it is on its way')
    backend.handle = handle
    await closePane(env, pane)
    const again = await openPane(env)
    await openTab(env, again, 'decisions')
    await act(async () => release())
    await settle()
    await env.advance(60_000)
    assert.deepEqual([api.sends.length, env.fake.submitAttempts, env.fake.openedSessions], [1, [], []])
    await env.tick()
    await click(again.querySelector(button))
    assert.deepEqual(env.fake.submits.map(({ sessionId }) => sessionId), [LEAD], 'the button still sends it')
  })
}

test('the pane leaves the Swarm while its diagnosis waits: nothing is copied, and nothing is said', async () => {
  const leave = { ...LEAVE, 'the pane is closed': closePane }
  for (const [what, go] of Object.entries(leave)) {
    const env = await world([HOME, REMOTE], { second: true })
    const pane = await open(env, REMOTE)
    const { backend } = env.store(REMOTE)
    const { handle } = backend
    let release
    backend.handle = (path, opts) => (path === `/swarms/${ID}/decisions` ? new Promise((resolve) => { release = () => resolve({ decisions: [] }) }) : handle(path, opts))
    await click(pane.querySelector('[data-tab="history"]'))
    await click(button(pane, 'Copy diagnostics'))
    assert.equal(typeof release, 'function', 'the Decisions are on their way')
    await go(env, pane)
    await act(async () => release())
    await settle()
    assert.deepEqual([env.fake.clipboard, noticeOf(pane)], [[], ''], what)
  }
})

test('the pane leaves the Swarm while the clipboard takes a text of the Raw tab: no late notice', async () => {
  for (const copy of ['Copy JSON (private)', 'Copy diagnostics']) {
    const env = await world([HOME, REMOTE], { second: true })
    const pane = await open(env, REMOTE)
    await click(pane.querySelector('[data-tab="history"]'))
    await click(button(pane, 'swarm.json'))
    const { push } = env.fake.clipboard
    // The pane leaves at the moment that the text reaches the clipboard, before the answer is back.
    env.fake.clipboard.push = (...texts) => {
      env.fake.focusChat(SECOND_LEAD)
      return push.apply(env.fake.clipboard, texts)
    }
    await click(button(pane, copy))
    delete env.fake.clipboard.push
    assert.deepEqual([env.fake.clipboard.length, noticeOf(pane), titleOf(pane)], [1, '', 'Second of conn-b/default'], copy)
  }
})

test('the pane follows to another Swarm: the transcript of the one before ends, and its late answer paints nothing', async () => {
  const env = await world([HOME, REMOTE], { second: true })
  const pane = await open(env, REMOTE)
  const { gateway } = env.store(REMOTE)
  gateway.hold()
  await openTranscript(pane)
  await focus(env, REMOTE, SECOND_LEAD)
  await gateway.release()
  await env.tick()
  assert.equal(titleOf(pane), 'Second of conn-b/default')
  assert.doesNotMatch(textOf(pane), /said in/)
  assert.deepEqual([asked(env).length, tails(env)], [1, 0])
})

test('the pane follows on the Board: the visit that was cut short marks nothing, and the other one marks its own Swarm and owner', async () => {
  const env = await world([HOME, REMOTE], { posts: 4, second: true })
  const secondMark = (owner) => env.ctx.storage.get(readMarkKey('sw2', ...owner), null)
  const pane = await open(env, REMOTE, 'board')
  await env.advance(READ_MARK_DELAY_MS - 1)
  await focus(env, REMOTE, SECOND_LEAD)
  await env.advance(READ_MARK_DELAY_MS)
  assert.match(textOf(pane), /post of the second of conn-b/)
  await env.advance(READ_MARK_DELAY_MS)
  assert.deepEqual([markOf(env, HOME), markOf(env, REMOTE), secondMark(HOME), secondMark(REMOTE)], [null, null, null, 1])
})

test('the pane follows while the host still thinks about old marks: the Swarm with one waits for its line, another opens at once', async () => {
  const env = await world([HOME], { posts: 4, second: true })
  env.ctx.storage.set(OLD_KEY, 2)
  const slow = slowRoster(env)
  await focus(env, HOME)
  const pane = await firstPicture(env)
  await env.advance(0)
  await env.fireIntervals(1500)
  assert.equal(titleOf(pane), 'Ship of conn-a/default')
  await openTab(env, pane, 'board')
  assert.equal(isBoardDrawn(pane), false)
  await focus(env, HOME, SECOND_LEAD)
  await env.fireIntervals(1500)
  assert.match(textOf(pane), /post of the second/)
  await focus(env, HOME)
  await slow.release()
  await env.fireIntervals(1500)
  assert.deepEqual([isBoardDrawn(pane), firstNew(pane), markOf(env, HOME), oldMark(env)], [true, '3', 2, null])
})
