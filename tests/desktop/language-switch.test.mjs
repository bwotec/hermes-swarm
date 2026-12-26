// Language fallbacks, live locale switch, pane reopen, scope resets, stale /health, and date formatting.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, cleanup, hasButton, member, openPane, settle, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const { formatShortTime } = await import(new URL(`file://${PLUGIN_PATH}`).href)

function holdHealth(env) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (p, o) => {
    if (p !== '/health') return orig(p, o)
    const answer = orig(p, o)
    return new Promise((r) => held.push(() => r(answer)))
  }
  return {
    count: () => held.length,
    restore: () => { env.backend.handle = orig },
    releaseAll: async () => { for (const go of held.splice(0)) go(); await settle() },
  }
}

async function fireTimeouts(env) {
  const pending = []
  await act(async () => {
    for (const t of env.liveTimeouts()) { t.live = false; pending.push(t.fn()) }
  })
  await settle()
  return pending
}

async function withEnv(options, fn) {
  const env = await setup(options)
  try { return await fn(env) } finally { await cleanup(); env.unload() }
}

test('when /health rejects at load the pane falls back to English and still loads the Swarm list', () =>
  withEnv({ hermesLanguage: 'pt', swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }] }, async (env) => {
    const orig = env.backend.handle
    env.backend.handle = (p, o) => (p === '/health' ? Promise.reject(new Error('health unavailable')) : orig(p, o))
    const pane = await openPane(env)
    assert.ok(hasButton(pane, /Ship the parser/), 'seeded Swarm still loads')
    assert.match(textOf(pane), /1 running/)
    assert.match(textOf(pane), /1 member/)
  }))

test('changing the host locale switches an open pane without reopening and switches back', () =>
  withEnv({}, async (env) => {
    const pane = await openPane(env)
    assert.ok(hasButton(pane, 'Draft a Swarm in chat'))
    await act(async () => { env.fake.locale = 'pt-br' })
    assert.ok(hasButton(pane, 'Rascunhar um Swarm no chat'))
    await act(async () => { env.fake.locale = 'en' })
    assert.ok(hasButton(pane, 'Draft a Swarm in chat'))
  }))

test('reopening the pane applies an updated hermes_language', () =>
  withEnv({}, async (env) => {
    let pane = await openPane(env)
    assert.ok(hasButton(pane, 'Draft a Swarm in chat'))
    await cleanup()
    env.backend.hermesLanguage = 'pt'
    pane = await openPane(env)
    assert.ok(hasButton(pane, 'Rascunhar um Swarm no chat'))
  }))

test('switching profile or connection resets setting and hermes_language to English before held /health resolves', async () => {
  const scopes = [
    ['profile', (e) => e.fake.profile.set('work')],
    ['connection', (e) => e.fake.connectionId.set('remote-1')],
  ]
  for (const [label, switchScope] of scopes) {
    await withEnv({ language: 'pt-BR', hermesLanguage: 'pt' }, async (env) => {
      let held
      let pending = []
      try {
        const pane = await openPane(env)
        assert.ok(hasButton(pane, 'Rascunhar um Swarm no chat'), `${label}: starts in pt-BR`)
        held = holdHealth(env)
        await act(async () => switchScope(env))
        assert.match(textOf(pane), /Checking for Swarms…/, `${label}: loading notice resets to English immediately`)
        pending = await fireTimeouts(env)
        assert.equal(held.count(), 1, `${label}: /health is held in flight`)
        assert.ok(hasButton(pane, 'Draft a Swarm in chat'), `${label}: English renders before held /health resolves`)
      } finally { await held?.releaseAll(); await Promise.all(pending) }
    })
  }
})

test('a stale /health answer from the old profile released after a profile switch does not change the language', () =>
  withEnv({ language: 'pt-BR', hermesLanguage: 'pt' }, async (env) => {
    const held = holdHealth(env)
    const pending = await fireTimeouts(env)
    try {
      assert.equal(held.count(), 1, 'old profile /health is held')
      held.restore()
      Object.assign(env.backend, { language: 'auto', hermesLanguage: null })
      await act(async () => env.fake.profile.set('work'))
      const pane = await openPane(env)
      assert.ok(hasButton(pane, 'Draft a Swarm in chat'))
      await held.releaseAll()
      await Promise.all(pending)
      assert.ok(hasButton(pane, 'Draft a Swarm in chat'), 'stays English after stale pt /health resolves')
      assert.equal(hasButton(pane, 'Rascunhar um Swarm no chat'), false)
    } finally { await held.releaseAll(); await Promise.all(pending) }
  }))

test('the Swarm list start time uses pt-BR formatting under auto with hermes_language pt', () =>
  withEnv({ language: 'auto', hermesLanguage: 'pt', swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }] }, async (env) => {
    const pane = await openPane(env)
    const times = textOf(pane.querySelector('[data-swarm-row="sw1"] [data-row-times]'))
    assert.equal(times, 'iniciado 05:00 · ativo 10:00')
    assert.notEqual(times, 'started 5:00 AM · active 10:00')
    const created = env.backend.swarm('sw1').created_at
    assert.equal(formatShortTime(created, 1_800_000_600, 'pt-BR'), '05:00')
  }))
