// The header says when the Swarm on screen was left from an earlier chat. Which Swarm the pane shows is in
// session-follow-629.test.mjs. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, loadPlugin, makeCtx, member, mount, openPane, settle, setup, textOf } from './harness.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'
import { modelsHealth, routeBackend } from './members-route.mjs'

const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) env.unload()
})

const WORDS = { en: 'From another chat', 'pt-BR': 'De outra conversa' }
const CHIP = '[data-models-chip]'
const swarm = (id, lead, fields = {}) => ({
  id,
  title: `Title ${id}`,
  lead_session_id: lead,
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ text: `first post of ${id}` }],
  ...fields,
})
/** Session A leads `a`, session B leads `b`; C and D lead none. */
const TWO = () => [swarm('a', 'A'), swarm('b', 'B')]

/** The open pane with the chat A in front. */
async function open({ language = 'en', health = modelsHealth('routes') } = {}) {
  const env = await setup({ backend: routeBackend({ language, swarms: TWO(), health }) })
  envs.push(env)
  env.fake.focusChat('A')
  return { env, pane: await openPane(env) }
}
const focus = (env, session) => act(async () => env.fake.focusChat(session))
const shown = (pane) => (pane.querySelector('[data-swarm-title]') ? textOf(pane.querySelector('[data-swarm-title]')).replace('Title ', '') : 'list')
const region = (pane) => [...pane.querySelectorAll('[data-swarm-header] [role="status"]')].find((el) => !el.hasAttribute('data-live-state')) ?? null
/** What the header says about the chat, '' for nothing. */
const said = (pane) => (region(pane) ? textOf(region(pane)) : '')
const isVisible = (el) => {
  for (let at = el; at; at = at.parentElement) if (at.style.visibility === 'hidden') return false
  return Boolean(el)
}

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: in a chat that leads no Swarm the header says so at once, without a request, and back in the first chat it is gone`, async () => {
    const { env, pane } = await open({ language })
    await env.tick()
    assert.equal(said(pane), '')
    env.clearCalls()
    await focus(env, 'C')
    // The whole text: nothing in it says that the chat in focus has no Swarm.
    assert.deepEqual([shown(pane), said(pane)], ['a', words])
    await env.advance(0)
    assert.deepEqual(env.paths(), [])
    await env.tick()
    assert.deepEqual([shown(pane), said(pane)], ['a', words], 'and it stays through a poll')
    await focus(env, 'A')
    assert.deepEqual([shown(pane), said(pane)], ['a', ''])
  })
}

test('the tab, the scroll place, the keyboard focus and an open form are the same before and after', async () => {
  const { env, pane } = await open()
  serveDecisions(env.backend, 'a', [1, 2, 3].map((n) => decision(n)))
  await click(pane.querySelector('[data-tab="decisions"]'))
  await env.tick()
  await click(pane.querySelector('[data-decision="2"] [data-decision-control="context"]'))
  const area = pane.querySelector('[data-decision="2"] textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, 'half written')
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
    area.focus()
  })
  const scrollers = [...pane.querySelectorAll('*')].filter((el) => /auto|scroll/.test(el.style.overflowY || el.style.overflow))
  assert.equal(scrollers.length > 0, true)
  for (const el of scrollers) el.scrollTop = 40
  const read = () => ({
    swarm: shown(pane),
    tab: pane.querySelector('[role="tab"][aria-selected="true"]').getAttribute('data-tab'),
    places: scrollers.map((el) => [el.isConnected, el.scrollTop]),
    hasFocus: document.activeElement === area,
    text: pane.querySelector('[data-decision="2"] textarea')?.value,
  })
  const before = read()
  assert.deepEqual([before.tab, before.hasFocus, before.text], ['decisions', true, 'half written'])
  await focus(env, 'C')
  assert.equal(said(pane), WORDS.en)
  assert.deepEqual(read(), before)
  await focus(env, 'A')
  assert.equal(said(pane), '')
  assert.deepEqual(read(), before)
})

test('a Swarm chosen by hand gets no words until the next change of chat, also the one that is already on screen', async () => {
  const { env, pane } = await open()
  const link = async (id) => click((await mount(env.contribution('transcript.directives').data.render({ attrs: { id } }))).querySelector('button'))
  await focus(env, 'C')
  assert.equal(said(pane), WORDS.en)
  await link('a')
  assert.deepEqual([shown(pane), said(pane)], ['a', ''], 'the same Swarm')
  await link('b')
  assert.deepEqual([shown(pane), said(pane)], ['b', ''], 'another one')
  await env.tick()
  assert.equal(said(pane), '')
  await focus(env, 'D')
  assert.deepEqual([shown(pane), said(pane)], ['b', WORDS.en], 'the choice was made in another chat')
})

test('the list of Swarms has no words, nor has a Swarm opened from it', async () => {
  const { env, pane } = await open()
  await focus(env, 'C')
  await click(button(pane, 'Swarms'))
  assert.deepEqual([shown(pane), said(pane)], ['list', ''])
  await focus(env, 'D')
  assert.deepEqual([shown(pane), said(pane), region(pane) === null], ['list', '', true], 'and no room for them')
  await click(pane.querySelector('[data-swarm-row="b"]'))
  assert.deepEqual([shown(pane), said(pane)], ['b', ''])
})

test('with no chat in focus there are no words', async () => {
  const { env, pane } = await open()
  await focus(env, 'C')
  assert.equal(said(pane), WORDS.en)
  await focus(env, null)
  assert.deepEqual([shown(pane), said(pane)], ['a', ''])
})

test('a host that does not tell the focus gets no words', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const env = await setup({ swarms: TWO() })
  env.unload()
  delete host.state.focusedStoredSessionId // `setup` puts it back
  const ctx = makeCtx(env.backend)
  ;(await loadPlugin()).register(ctx.ctx)
  envs.push(ctx)
  const pane = await openPane({ ...ctx, fake: env.fake })
  await click(pane.querySelector('[data-swarm-row="a"]'))
  await focus(env, 'C')
  await ctx.tick()
  assert.deepEqual([shown(pane), said(pane)], ['a', ''])
})

test('a Swarm whose Lead chat nobody names gets no words, nor does the own one of the chat that left the list', async () => {
  const { env, pane } = await open()
  await focus(env, 'C')
  const { handle } = env.backend
  const serve = (change) => {
    env.backend.handle = (path, opts) => {
      const res = handle(path, opts)
      return res.swarms ? { ...res, swarms: change(res.swarms) } : res
    }
    env.backend.addPost('a', { author: 'impl-1' })
    return env.tick()
  }
  await serve((rows) => rows.map(({ lead_session_id: _lead, ...row }) => row))
  assert.deepEqual([shown(pane), said(pane)], ['a', ''], 'an older engine')
  await serve((rows) => rows.filter(({ id }) => id !== 'a'))
  assert.deepEqual([shown(pane), said(pane)], ['a', WORDS.en], 'only its detail names the chat')
  await focus(env, 'A')
  assert.deepEqual([shown(pane), said(pane)], ['a', ''])
})

test('when a Swarm starts in the chat in focus the pane goes to it and the words go', async () => {
  const { env, pane } = await open()
  await focus(env, 'C')
  assert.equal(said(pane), WORDS.en)
  env.backend.addSwarm(swarm('c', 'C', { created_at: 1_800_000_400 }))
  await env.tick()
  assert.deepEqual([shown(pane), said(pane)], ['c', ''])
})

test('the models chip gives its place to the words, keeps its room meanwhile, and comes back when they go', async () => {
  const { env, pane } = await open()
  const chip = () => {
    const el = pane.querySelector(CHIP)
    return [textOf(el), isVisible(el)]
  }
  assert.deepEqual(chip(), ['Models: model routes', true])
  await focus(env, 'C')
  assert.deepEqual([said(pane), isVisible(region(pane)), ...chip()], [WORDS.en, true, 'Models: model routes', false])
  await focus(env, 'A')
  assert.deepEqual([said(pane), ...chip()], ['', 'Models: model routes', true])
})

test('without a models chip the room of the words is always kept, and nobody sees or hears it', async () => {
  const { env, pane } = await open({ health: {} })
  assert.equal(pane.querySelector(CHIP) === null, true)
  const room = [...pane.querySelectorAll('[data-swarm-header] [aria-hidden="true"]')].filter((el) => textOf(el) === WORDS.en)
  assert.deepEqual(room.map(isVisible), [false])
  assert.equal(said(pane), '')
  await focus(env, 'C')
  assert.deepEqual([said(pane), room.map((el) => el.isConnected && !isVisible(el))], [WORDS.en, [true]])
})

test('a screen reader hears the words once: polls, news and one more chat without a Swarm leave them alone', async () => {
  const { env, pane } = await open()
  const live = region(pane)
  assert.deepEqual([live?.getAttribute('role'), live?.hasAttribute('aria-live')], ['status', false], 'polite, and there before the words')
  const changes = []
  const observer = new window.MutationObserver(() => changes.push(textOf(live)))
  observer.observe(live, { childList: true, characterData: true, subtree: true })
  await focus(env, 'C')
  await settle()
  for (let poll = 0; poll < 3; poll += 1) {
    env.backend.addPost('a', { author: 'impl-1' })
    await env.tick()
  }
  await focus(env, 'D')
  await settle()
  assert.deepEqual([changes, region(pane) === live], [[WORDS.en], true])
  observer.disconnect()
})
