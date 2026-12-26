// The pane never paints English text before Portuguese at startup. Until the first
// /health read settles (answer or failure) the pane shows no text, so the first words a
// Portuguese user sees are Portuguese; a failed read falls back to the Desktop locale. A profile
// switch while that read is in flight waits for the new profile's read, never the old one's.
// A later scope reset keeps its text (language-switch.test.mjs pins English there).
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { React, act, cleanup, hasButton, member, mount, openPane, settle, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const SWARMS = [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }]
const ENGLISH = /Checking for Swarms|Draft a Swarm in chat|running|member/
const paneRoot = (pane) => pane.querySelector('[data-swarm-board-pane]')

/** Hold every /health answer (or failure) until released, one by one or all at once. */
function holdHealth(env, { fail = () => false } = {}) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (p, o) => {
    if (p !== '/health') return orig(p, o)
    const index = held.length
    const answer = orig(p, o)
    return new Promise((resolve, reject) => held.push(() => (fail(index) ? reject(new Error('health unavailable')) : resolve(answer))))
  }
  return {
    count: () => held.length,
    release: async (index) => { await act(async () => { held[index]() }); await settle() },
  }
}

/** Every text the pane root showed from now on, one entry per DOM mutation batch. */
function recordPaints(pane) {
  const paints = [textOf(paneRoot(pane))]
  const observer = new pane.ownerDocument.defaultView.MutationObserver(() => paints.push(textOf(paneRoot(pane))))
  observer.observe(pane, { subtree: true, childList: true, characterData: true, attributes: true })
  return { paints, stop: () => { paints.push(textOf(paneRoot(pane))); observer.disconnect() } }
}

/** `env.tick` without awaiting what the timers start, so a held /health read cannot block it. */
async function fireTimers(env) {
  const pending = []
  await act(async () => {
    for (const t of env.liveTimeouts()) { t.live = false; pending.push(Promise.resolve(t.fn()).catch(() => {})) }
  })
  await settle()
  return pending
}

/** `openPane` from the harness, through `fireTimers`: the palette row opens the pane. */
async function openHeldPane(env) {
  const row = env.contribution('palette').data
  await mount(React.createElement(row.icon))
  await act(async () => { row.run() })
  const pending = await fireTimers(env)
  const pane = await mount(env.fake.lastWorkspace().options.render())
  pending.push(...(await fireTimers(env)))
  return { pane, pending }
}

async function withEnv(options, fn) {
  const env = await setup(options)
  try { return await fn(env) } finally { await cleanup(); env.unload() }
}

for (const [label, options] of [
  ['auto with Hermes pt on an English Desktop', { language: 'auto', hermesLanguage: 'pt' }],
  ['explicit pt-BR on an English Desktop', { language: 'pt-BR' }],
]) {
  test(`${label}: the first paint before the startup /health answer shows no English text`, () =>
    withEnv({ ...options, swarms: SWARMS }, async (env) => {
      const held = holdHealth(env)
      const { pane, pending } = await openHeldPane(env)
      assert.equal(held.count() >= 1, true, 'the startup /health read is held in flight')
      assert.equal(paneRoot(pane) !== null, true, 'the pane root is mounted')
      assert.equal(textOf(paneRoot(pane)), '', 'no text before /health answers')
      assert.equal(paneRoot(pane).getAttribute('aria-busy'), 'true', 'the pane says it is still loading')
      const record = recordPaints(pane)
      for (let i = 0; i < held.count(); i += 1) await held.release(i)
      await Promise.all(pending)
      record.stop()
      assert.ok(hasButton(pane, /Ship the parser/), 'the Swarm list renders after /health answers')
      assert.match(textOf(pane), /1 em execução/)
      assert.equal(paneRoot(pane).hasAttribute('aria-busy'), false)
      const english = record.paints.filter((text) => ENGLISH.test(text))
      assert.deepEqual(english, [], 'no paint showed English text')
    }))
}

test('a failed first /health read falls back to a Portuguese Desktop locale instead of staying blank', () =>
  withEnv({ hermesLanguage: 'pt', swarms: SWARMS }, async (env) => {
    env.fake.locale = 'pt-br'
    const held = holdHealth(env, { fail: () => true })
    const { pane, pending } = await openHeldPane(env)
    assert.equal(textOf(paneRoot(pane)), '', 'no text while the failing read is in flight')
    for (let i = 0; i < held.count(); i += 1) await held.release(i)
    await Promise.all(pending)
    assert.equal(paneRoot(pane).hasAttribute('aria-busy'), false, 'a failure settles the pane')
    assert.ok(hasButton(pane, /Ship the parser/))
    assert.match(textOf(pane), /1 em execução/)
    assert.doesNotMatch(textOf(pane), ENGLISH)
  }))

test('a failed first /health read on an English Desktop settles in English', () =>
  withEnv({ swarms: SWARMS }, async (env) => {
    const held = holdHealth(env, { fail: () => true })
    const { pane, pending } = await openHeldPane(env)
    assert.equal(textOf(paneRoot(pane)), '')
    for (let i = 0; i < held.count(); i += 1) await held.release(i)
    await Promise.all(pending)
    assert.equal(paneRoot(pane).hasAttribute('aria-busy'), false)
    assert.match(textOf(pane), /1 running/)
  }))

test('reopening an already settled pane does not blank it while the new /health read is in flight', () =>
  withEnv({ language: 'pt-BR', swarms: SWARMS }, async (env) => {
    let pane = await openPane(env)
    assert.match(textOf(pane), /1 em execução/)
    await cleanup()
    const held = holdHealth(env)
    const reopened = await openHeldPane(env)
    pane = reopened.pane
    assert.equal(held.count() >= 1, true, 'the reopen /health read is held')
    assert.match(textOf(pane), /1 em execução/, 'the pane keeps its text')
    assert.equal(paneRoot(pane).hasAttribute('aria-busy'), false)
    for (let i = 0; i < held.count(); i += 1) await held.release(i)
    await Promise.all(reopened.pending)
  }))

for (const [label, failOld] of [['answer', false], ['failure', true]]) {
  test(`a profile switch at startup: a stale ${label} of the old profile's /health does not settle the new profile`, () =>
    withEnv({ language: 'pt-BR', swarms: SWARMS }, async (env) => {
      let old = Infinity
      const held = holdHealth(env, { fail: (i) => failOld && i < old })
      const { pane, pending } = await openHeldPane(env)
      old = held.count()
      assert.equal(old >= 1, true, 'old profile /health is held')
      await act(async () => env.fake.profile.set('work'))
      pending.push(...(await fireTimers(env)))
      assert.equal(held.count(), old + 1, 'new profile /health is held')
      const record = recordPaints(pane)
      for (let i = 0; i < old; i += 1) await held.release(i)
      assert.equal(textOf(paneRoot(pane)), '', 'the old answer leaves the new profile blank')
      assert.equal(paneRoot(pane).getAttribute('aria-busy'), 'true')
      await held.release(old)
      await Promise.all(pending)
      record.stop()
      assert.ok(hasButton(pane, 'Rascunhar um Swarm no chat') || hasButton(pane, /Ship the parser/), 'the new profile renders in its own language')
      assert.deepEqual(record.paints.filter((text) => ENGLISH.test(text)), [], 'no paint showed English text')
    }))
}
