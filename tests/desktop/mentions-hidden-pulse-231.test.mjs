// Mentions that arrive while the pane is off screen pulse once when the user comes back.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, act, button, cleanup, click, member, openPane, setDocumentHidden, settle, setup } from './harness.mjs'

const PANE_ID = 'plugin-workspace:swarm-board'
const cleanups = []
afterEach(async () => {
  await setDocumentHidden(false)
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((t) => t.ms !== 250).fn() }); await settle() }

/** Every animation start of a pulse path, in order: the count is animation starts, not frames. */
function capturePulseStarts() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const starts = []
  proto.animate = function animate() {
    const key = this.getAttribute?.('data-mentions-pulse') ?? null
    if (key !== null) starts.push(key)
    return { cancel: () => {}, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => { if (orig === undefined) delete proto.animate; else proto.animate = orig })
  return { starts: () => [...starts] }
}
function stubReducedMotion(enabled) {
  const saved = window.matchMedia
  window.matchMedia = (q) => ({ matches: enabled && q === '(prefers-reduced-motion: reduce)', media: q })
  cleanups.push(() => { window.matchMedia = saved })
}
async function openMentions() {
  const members = [member('coordinator', { role: 'coordinator' }), member('a'), member('b'), member('c')]
  const posts = [{ author: 'a', text: '@b init' }, { author: 'b', text: '@a init' }, { author: 'c', text: '@a init' }]
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] }); cleanups.push(() => env.unload())
  const pane = await openPane(env); await click(button(pane, /Ship/)); await env.tick()
  await click(button(pane, 'Graph')); await click(req(pane, '[data-graph-view="mentions"]'))
  return { env, pane }
}

const hideDocument = { label: 'document hidden', hide: () => setDocumentHidden(true), show: () => setDocumentHidden(false) }
const hidePane = {
  label: 'pane tab not shown',
  hide: (env) => act(async () => env.fake.pane(PANE_ID).set(false)),
  show: (env) => act(async () => env.fake.pane(PANE_ID).set(true)),
}

for (const way of [hideDocument, hidePane]) {
  test(`${way.label}: pairs that arrive over several hidden polls pulse once each on return`, async () => {
    const anim = capturePulseStarts()
    const { env, pane } = await openMentions()
    assert.equal(anim.starts().length, 0, 'first load does not pulse')

    await way.hide(env); await settle()
    env.backend.addPost('sw1', { author: 'a', text: '@b first while away' }); await poll(env)
    env.backend.addPost('sw1', { author: 'a', text: '@b second while away' })
    env.backend.addPost('sw1', { author: 'b', text: '@a reply while away' }); await poll(env)
    const startedWhileHidden = anim.starts().length

    await way.show(env); await settle()
    const startedOnReturn = anim.starts().slice(startedWhileHidden).sort()
    assert.equal(JSON.stringify(startedOnReturn), JSON.stringify(['a->b', 'b->a']), 'each held pair starts one pulse on return')
    assert.equal(startedWhileHidden, 0, 'no pulse starts while the pane is off screen')

    await poll(env)
    assert.equal(anim.starts().length, 2, 'a poll with nothing new after return does not pulse again')
    env.backend.addPost('sw1', { author: 'c', text: '@a live again' }); await poll(env)
    assert.equal(JSON.stringify(anim.starts().slice(2)), JSON.stringify(['c->a']), 'the next live post pulses only its own pair')
  })
}

test('the document and the pane tab hide independently: arrivals wait until both show again', async () => {
  const anim = capturePulseStarts()
  const { env } = await openMentions()
  await hidePane.hide(env); await hideDocument.hide(env); await settle()
  env.backend.addPost('sw1', { author: 'a', text: '@c while both hidden' }); await poll(env)
  await hideDocument.show(env); await settle()
  assert.equal(anim.starts().length, 0, 'the pane tab is still not shown, so nothing pulses')
  await hidePane.show(env); await settle()
  assert.equal(JSON.stringify(anim.starts()), JSON.stringify(['a->c']), 'the held pair pulses once the pane is on screen')
})

test('a return with nothing new does not replay the pulse that played before hiding', async () => {
  const anim = capturePulseStarts()
  const { env } = await openMentions()
  env.backend.addPost('sw1', { author: 'a', text: '@b live' }); await poll(env)
  assert.equal(JSON.stringify(anim.starts()), JSON.stringify(['a->b']))
  await hideDocument.hide(env); await poll(env)
  await hideDocument.show(env); await settle(); await poll(env)
  assert.equal(anim.starts().length, 1, 'no new arrival, no new pulse')
})

test('reduced motion: arrivals held while hidden do not pulse on return', async () => {
  const anim = capturePulseStarts()
  stubReducedMotion(true)
  const { env, pane } = await openMentions()
  await hideDocument.hide(env)
  env.backend.addPost('sw1', { author: 'a', text: '@b quiet' }); await poll(env)
  await hideDocument.show(env); await settle()
  assert.deepEqual([anim.starts().length, absent(pane, '[data-mentions-pulse]')], [0, true])
})

test('Replay then Follow does not pulse arrivals that came while hidden during Replay', async () => {
  const anim = capturePulseStarts()
  const { env, pane } = await openMentions()
  await click(req(pane, '[data-replay-control="back"]'))
  const own = anim.starts().length // the post on screen in Replay pulses once itself
  await hideDocument.hide(env)
  env.backend.addPost('sw1', { author: 'b', text: '@a during hidden replay' }); await poll(env)
  await hideDocument.show(env); await settle()
  await click(req(pane, '[data-replay-control="live"]'))
  assert.deepEqual([anim.starts().length - own, absent(pane, '[data-mentions-pulse]')], [0, true], 'Follow shows totals with no pulse')
  env.backend.addPost('sw1', { author: 'b', text: '@a live after follow' }); await poll(env)
  assert.equal(JSON.stringify(anim.starts().slice(own)), JSON.stringify(['b->a']), 'the next live post pulses')
})
