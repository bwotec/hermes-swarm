// A frame's travel dots run when the frame arrives, never again because playback stopped: pausing,
// hiding the document or reaching the end of a fast Replay starts no travel; manual steps still do.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, openPane, select, setDocumentHidden, setup, type } from './harness.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const req = (pane, sel) => {
  const el = pane.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const pos = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')

const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
// Frame 2 has two current edges; frames 1, 3 and 4 have one each.
const posts = [
  { author: 'coordinator', text: '@impl-1 start' },
  { author: 'impl-1', text: '@coordinator @verifier both' },
  { author: 'verifier', text: '@impl-1 ok' },
  { author: 'impl-1', text: '@coordinator [done] end' },
]
const plan = {
  goal: 'Ship',
  threads: [
    { title: 'Build', tasks: [{ title: 'Work', owner: 'impl-1' }] },
    { title: 'Verify', tasks: [{ title: 'Check', owner: 'verifier' }] },
  ],
}
// Even pace: the first post shows after 300 ms, each later one after 1400 ms at 1x (175 ms at 8x).
const FAST_TO_3 = 300 + 175 + 175
const FAST_TO_END = 300 + 175 * 3 + 50

/** Counts travel animations of the view's dots: `data-replay-dot` (Mentions) or `data-beam-dot` (Colony). */
function captureTravels() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const calls = []
  proto.animate = function animate() {
    const beam = this.getAttribute?.('data-beam-dot')
    const replay = this.getAttribute?.('data-replay-dot')
    if (beam != null || replay != null) calls.push(beam ?? replay)
    return { cancel: () => {}, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => {
    if (orig === undefined) delete proto.animate
    else proto.animate = orig
  })
  return { count: () => calls.length, clear: () => calls.splice(0) }
}

function stubReducedMotion() {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query })
  cleanups.push(() => {
    window.matchMedia = saved
  })
}

async function openGraph(view, speed) {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts, plan }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Graph'))
  await click(req(pane, `[data-graph-view="${view}"]`))
  await select(req(pane, '[data-replay-speed]'), speed)
  await click(ctrl(pane, 'start'))
  return { env, pane }
}

for (const view of ['mentions', 'colony']) {
  test(`8x: pausing starts no travel; a forward step and a slider move while paused each travel once (${view})`, async () => {
    const travels = captureTravels()
    const { env, pane } = await openGraph(view, '8')
    await click(ctrl(pane, 'play'))
    await env.advance(FAST_TO_3)
    assert.deepEqual([pos(pane), travels.count()], ['3', 0], 'fast playback skips travels')
    await click(ctrl(pane, 'play'))
    assert.deepEqual([pos(pane), travels.count()], ['3', 0], 'pause on frame 3')
    await env.advance(2000)
    assert.equal(travels.count(), 0, 'nothing travels later either')

    await click(ctrl(pane, 'forward'))
    assert.deepEqual([pos(pane), travels.count()], ['4', 1], 'a forward step travels its one current edge')
    travels.clear()
    await type(req(pane, '[data-replay-slider]'), '2')
    assert.deepEqual([pos(pane), travels.count()], ['2', 2], 'a slider move travels both current edges')
  })

  test(`8x: reaching the end starts no travel (${view})`, async () => {
    const travels = captureTravels()
    const { env, pane } = await openGraph(view, '8')
    await click(ctrl(pane, 'play'))
    await env.advance(FAST_TO_3)
    await env.advance(FAST_TO_END - FAST_TO_3)
    assert.deepEqual([pos(pane), ctrl(pane, 'play').getAttribute('aria-label') ?? '', travels.count()], ['4', 'Play', 0])
  })

  test(`8x: hiding the document stops playback without a travel (${view})`, async () => {
    const travels = captureTravels()
    const { env, pane } = await openGraph(view, '8')
    await click(ctrl(pane, 'play'))
    await env.advance(FAST_TO_3)
    await setDocumentHidden(true)
    await setDocumentHidden(false)
    await env.advance(50)
    assert.deepEqual([pos(pane), ctrl(pane, 'play').getAttribute('aria-label') ?? '', travels.count()], ['3', 'Play', 0])
  })

  test(`1x: every frame travels once, the last included, and pausing adds none (${view})`, async () => {
    const travels = captureTravels()
    const { env, pane } = await openGraph(view, '1')
    await click(ctrl(pane, 'play'))
    await env.advance(300)
    assert.deepEqual([pos(pane), travels.count()], ['1', 1])
    await click(ctrl(pane, 'play'))
    assert.equal(travels.count(), 1, 'pausing at 1x adds no travel')
    await click(ctrl(pane, 'play'))
    for (const k of ['2', '3', '4']) {
      await env.advance(1400)
      assert.equal(pos(pane), k)
    }
    await env.advance(50)
    assert.deepEqual([ctrl(pane, 'play').getAttribute('aria-label') ?? '', travels.count()], ['Play', 5], 'frames 1 to 4 travel their 1, 2, 1 and 1 current edges')
  })

  test(`reduced motion: pausing and stepping start no travel (${view})`, async () => {
    stubReducedMotion()
    const travels = captureTravels()
    const { env, pane } = await openGraph(view, '8')
    await click(ctrl(pane, 'play'))
    await env.advance(FAST_TO_3)
    await click(ctrl(pane, 'play'))
    await click(ctrl(pane, 'forward'))
    await type(req(pane, '[data-replay-slider]'), '2')
    assert.deepEqual([pos(pane), travels.count()], ['2', 0])
  })
}
