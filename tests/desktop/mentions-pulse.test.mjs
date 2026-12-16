// Mentions live edge pulse: pure mentionsPulseKeys helper and live pulse rules.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, absent, act, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((t) => t.ms !== 250).fn() }); await settle() }
const pulseKeys = (pane) => [...pane.querySelectorAll('[data-mentions-pulse]')].map((el) => el.getAttribute('data-mentions-pulse')).sort()

function edgeCount(pane, from, to) {
  const el = pane.querySelector(`[data-mentions-count="${from}->${to}"]`)
  if (el) return Number(textOf(el))
  const m = new RegExp(`@${from} to @${to}: (\\d+)`).exec(textOf(req(pane, '[data-mentions-alt]')))
  return m ? Number(m[1]) : 0
}

function capturePulseAnimations() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const calls = []
  proto.animate = function animate(_frames, options) {
    const key = this.getAttribute?.('data-mentions-pulse') ?? null
    const rec = { key, iterations: typeof options === 'number' ? 1 : (options?.iterations ?? 1), cancelled: false }
    if (key !== null) calls.push(rec)
    return { cancel: () => { rec.cancelled = true }, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => { if (orig === undefined) delete proto.animate; else proto.animate = orig })
  return { calls: () => [...calls], clear: () => calls.splice(0) }
}
function stubReducedMotion(enabled) {
  const saved = window.matchMedia
  window.matchMedia = (q) => ({ matches: enabled && q === '(prefers-reduced-motion: reduce)', media: q })
  cleanups.push(() => { window.matchMedia = saved })
}
function holdMessages(env) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (p, opts) => {
    if (!p.includes('/messages')) return orig(p, opts)
    const answer = orig(p, opts)
    return new Promise((resolve) => held.push(() => resolve(answer)))
  }
  return { count: () => held.length, restore: () => { env.backend.handle = orig }, async releaseAll() { for (const go of held.splice(0)) go(); await settle() } }
}
async function openMentions(swarm) {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] }); cleanups.push(() => env.unload())
  const pane = await openPane(env); await click(button(pane, /Ship/)); await env.tick()
  await click(button(pane, 'Graph')); await click(req(pane, '[data-graph-view="mentions"]'))
  return { env, pane }
}

test('mentionsPulseKeys returns sorted pair keys for direct and expanded @all posts', () => {
  assert.equal(typeof plugin.mentionsPulseKeys, 'function', 'mentionsPulseKeys is exported')
  const roster = [member('a'), member('b'), member('c')]
  const cases = [
    ['two posts to one pair', [{ seq: 1, author: 'a', mentions: ['b'], mention_all: false }, { seq: 2, author: 'a', mentions: ['b'], mention_all: false }], { expandAll: false }, ['a->b']],
    ['@all with expandAll off', [{ seq: 1, author: 'a', mentions: [], mention_all: true }], { expandAll: false }, []],
    ['@all with expandAll on', [{ seq: 1, author: 'a', mentions: [], mention_all: true }], { expandAll: true }, ['a->b', 'a->c']],
    ['@all plus named Member, off', [{ seq: 1, author: 'a', mentions: ['b'], mention_all: true }], { expandAll: false }, ['a->b']],
    ['@all plus named Member, on', [{ seq: 1, author: 'a', mentions: ['b'], mention_all: true }], { expandAll: true }, ['a->b', 'a->c']],
    ['self and unknown names', [{ seq: 1, author: 'a', mentions: ['a', 'ghost'], mention_all: false }, { seq: 2, author: 'ghost', mentions: ['b'], mention_all: false }], { expandAll: true }, []],
    ['sorted across authors', [{ seq: 1, author: 'c', mentions: ['b'], mention_all: false }, { seq: 2, author: 'a', mentions: ['c'], mention_all: false }], { expandAll: false }, ['a->c', 'c->b']],
  ]
  for (const [label, posts, opts, want] of cases) {
    assert.equal(JSON.stringify(plugin.mentionsPulseKeys(posts, roster, opts)), JSON.stringify(want), label)
  }
})

test('live Mentions pulses once per pair per poll, ignores setMembers alone and reduced motion, and pulses with run_state change', async () => {
  const anim = capturePulseAnimations()
  const lead = member('coordinator', { role: 'coordinator' })
  const { env, pane } = await openMentions({ members: [lead, member('a'), member('b')], posts: [{ author: 'a', text: '@b init' }] })
  assert.deepEqual([pulseKeys(pane), anim.calls().length], [[], 0], 'first load does not pulse')

  env.backend.setMembers('sw1', [lead, member('a'), member('b', { run_state: 'stopped' }), member('c')])
  await poll(env)
  assert.deepEqual([pulseKeys(pane), anim.calls().length], [[], 0], 'setMembers alone does not pulse')

  env.backend.addPost('sw1', { author: 'a', text: '@b first' })
  env.backend.addPost('sw1', { author: 'a', text: '@b second' })
  await poll(env)
  assert.equal(JSON.stringify(pulseKeys(pane)), JSON.stringify(['a->b']))
  assert.equal(JSON.stringify(anim.calls().map((c) => [c.key, c.iterations])), JSON.stringify([['a->b', 1]]))

  await poll(env)
  assert.equal(anim.calls().length, 1, 'poll with no new post does not re-animate')

  env.backend.addPost('sw1', { author: 'a', text: '@b third' }); await poll(env)
  assert.equal(JSON.stringify(anim.calls().map((c) => [c.key, c.iterations])), JSON.stringify([['a->b', 1], ['a->b', 1]]))

  env.backend.setMembers('sw1', [lead, member('a'), member('b', { run_state: 'running' }), member('c')])
  env.backend.addPost('sw1', { author: 'a', text: '@b with run_state change' }); await poll(env)
  assert.equal(anim.calls().length, 3, 'new post with run_state change pulses once')

  stubReducedMotion(true)
  const before = edgeCount(pane, 'a', 'b')
  env.backend.addPost('sw1', { author: 'a', text: '@b quiet' }); await poll(env)
  assert.deepEqual([edgeCount(pane, 'a', 'b'), absent(pane, '[data-mentions-pulse]'), anim.calls().length], [before + 1, true, 3])
})

test('Expand @all, Hide inactive, Replay Follow, and Colony view transitions follow live pulse rules', async () => {
  const anim = capturePulseAnimations()
  const members = [member('coordinator', { role: 'coordinator' }), member('a'), member('b'), member('silent')]
  const { env, pane } = await openMentions({ members, posts: [{ author: 'b', text: '@a init' }, { author: 'coordinator', text: '@a hi' }] })

  env.backend.addPost('sw1', { author: 'a', text: '@all sync 1' }); await poll(env)
  assert.deepEqual([pulseKeys(pane), anim.calls().length], [[], 0], '@all with Expand @all off does not pulse')

  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  assert.deepEqual([pulseKeys(pane), anim.calls().length], [[], 0], 'switching Expand @all on afterwards does not pulse')

  env.backend.addPost('sw1', { author: 'a', text: '@all sync 2' }); await poll(env)
  const expectedAll = ['a->b', 'a->coordinator', 'a->silent']
  assert.equal(JSON.stringify(pulseKeys(pane)), JSON.stringify(expectedAll))
  assert.equal(JSON.stringify(anim.calls().map((c) => c.key).sort()), JSON.stringify(expectedAll))
  assert.equal(anim.calls().every((c) => c.iterations === 1), true)
  assert.equal(expectedAll.every((k) => (req(pane, `[data-mentions-edge="${k}"]`).getAttribute('stroke-dasharray') ?? '').trim().length > 0), true)

  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  await click(req(pane, '[data-mentions-toggle="hide-inactive"]')); anim.clear()
  env.backend.addPost('sw1', { author: 'a', text: '@silent wake' }); await poll(env)
  assert.deepEqual([absent(pane, '[data-mentions-edge="a->silent"]'), pulseKeys(pane), anim.calls().length], [false, ['a->silent'], 1]); anim.clear()

  await click(req(pane, '[data-mentions-toggle="hide-inactive"]'))
  await click(req(pane, '[data-replay-control="back"]'))
  env.backend.addPost('sw1', { author: 'b', text: '@a during replay' }); await poll(env)
  assert.deepEqual([pulseKeys(pane), anim.calls().length], [[], 0], 'no pulse while replaying')
  await click(req(pane, '[data-replay-control="live"]'))
  assert.deepEqual([edgeCount(pane, 'b', 'a'), pulseKeys(pane), anim.calls().length], [2, [], 0], 'Follow shows total with no backlog pulse')

  env.backend.addPost('sw1', { author: 'b', text: '@a live after follow' }); await poll(env)
  assert.deepEqual([edgeCount(pane, 'b', 'a'), pulseKeys(pane), anim.calls().map((c) => [c.key, c.iterations])], [3, ['b->a'], [['b->a', 1]]])

  await click(req(pane, '[data-graph-view="colony"]'))
  env.backend.addPost('sw1', { author: 'b', text: '@a on colony' }); await poll(env); anim.clear()
  await click(req(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual([edgeCount(pane, 'b', 'a'), pulseKeys(pane), anim.calls().length], [4, [], 0], 'Colony-to-Mentions switch does not pulse')
})

test('releasing a held /messages history answer produces no pulse, while the next live post pulses once', async () => {
  const anim = capturePulseAnimations()
  const members = [member('coordinator', { role: 'coordinator' }), member('a'), member('b')]
  const posts = Array.from({ length: 250 }, (_, i) => i === 9 ? { author: 'a', text: '@b ancient' } : i === 249 ? { author: 'b', text: '@a latest' } : { author: 'a', text: `step ${i + 1}`, mentions: [], mention_all: false })
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] }); cleanups.push(() => env.unload())
  const pane = await openPane(env); await click(button(pane, /Ship/)); await env.tick()
  const held = holdMessages(env)
  await click(button(pane, 'Graph')); await click(req(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual([held.count(), absent(pane, '[data-mentions-graph]'), anim.calls().length], [1, true, 0])
  held.restore(); await held.releaseAll()
  assert.deepEqual([absent(pane, '[data-mentions-edge="a->b"]'), pulseKeys(pane), anim.calls().length], [false, [], 0])
  env.backend.addPost('sw1', { author: 'a', text: '@b live after history' }); await poll(env)
  assert.deepEqual([pulseKeys(pane), anim.calls().map((c) => [c.key, c.iterations])], [['a->b'], [['a->b', 1]]])
})
