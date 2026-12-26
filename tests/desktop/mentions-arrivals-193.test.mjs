// Mentions rows layout: arrows that end at the same Member from the same side end at different points.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { req as requireEl } from './colony-port.mjs'
import { act, button, cleanup, click, member, openPane, settle, setup } from './harness.mjs'
import { offPill, pathPoints } from './mentions-rows-616-checks.mjs'

const cleanups = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) fn(); await cleanup() })

function mockGraphWidth(initialWidth) {
  let width = initialWidth
  const [origRO, origWinRO, proto] = [globalThis.ResizeObserver, window.ResizeObserver, window.HTMLElement.prototype]
  const [origCW, origRect] = [Object.getOwnPropertyDescriptor(proto, 'clientWidth'), Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect')]
  const observers = []
  class FakeRO {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this) }
    observe(t) { this.targets.push(t) }
    unobserve(t) { this.targets = this.targets.filter((x) => x !== t) }
    disconnect() { this.disconnected = true; this.targets = [] }
  }
  globalThis.ResizeObserver = window.ResizeObserver = FakeRO
  const isBox = (el) => Boolean(el?.hasAttribute?.('data-graph-tab') || el?.hasAttribute?.('data-mentions-graph') || el?.parentElement?.hasAttribute?.('data-graph-tab'))
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return isBox(this) ? width : (origCW?.get?.call(this) ?? 0) } })
  proto.getBoundingClientRect = function getBoundingClientRect() {
    return isBox(this) ? { top: 0, left: 0, right: width, bottom: 320, width, height: 320, x: 0, y: 0 }
      : (origRect?.value?.call(this) ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 })
  }
  cleanups.push(() => {
    if (origRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = origRO
    if (origWinRO === undefined) delete window.ResizeObserver; else window.ResizeObserver = origWinRO
    if (origCW) Object.defineProperty(proto, 'clientWidth', origCW); else delete proto.clientWidth
    if (origRect) Object.defineProperty(proto, 'getBoundingClientRect', origRect); else delete proto.getBoundingClientRect
  })
  return {
    async resize(nextWidth) {
      width = nextWidth
      await act(async () => {
        for (const obs of observers.filter((o) => !o.disconnected)) {
          const entries = obs.targets.map((target) => ({ target, contentRect: { width, height: 320 } }))
          if (entries.length) obs.cb(entries, obs)
        }
      })
      await settle()
    },
  }
}

function edgeEnd(pane, key) {
  const d = requireEl(pane, `[data-mentions-edge="${key}"]`).getAttribute('d')
  return pathPoints(d).at(-1).map((value) => value.toFixed(2)).join(' ')
}
const edgeD = (pane, key) => requireEl(pane, `[data-mentions-edge="${key}"]`).getAttribute('d')

async function openMentions(members, posts, width) {
  const stage = mockGraphWidth(width)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
  await click(requireEl(pane, '[data-graph-view="mentions"]')); await stage.resize(width)
  return pane
}

const crowd = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  ...Array.from({ length: 17 }, (_, i) => member(`w-${i + 1}`)),
  member('verifier', { role: 'verifier' }),
]

test('193: in the rows layout, two arrows into one Member from above end at different points', async () => {
  const posts = [{ author: 'coordinator', text: '@verifier check' }, { author: 'impl-1', text: '@verifier ready' }]
  const pane = await openMentions(crowd, posts, 380)
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'rows')
  assert.notEqual(edgeEnd(pane, 'coordinator->verifier'), edgeEnd(pane, 'impl-1->verifier'))
})

test('193: in the rows layout, two arrows into one Member from below end at different points', async () => {
  const posts = [{ author: 'impl-1', text: '@coordinator ready' }, { author: 'verifier', text: '@coordinator done' }]
  const pane = await openMentions(crowd, posts, 380)
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'rows')
  assert.notEqual(edgeEnd(pane, 'impl-1->coordinator'), edgeEnd(pane, 'verifier->coordinator'))
})

test('193: three arrivals from the same side all end at different points, inside the target height', async () => {
  const posts = [
    { author: 'coordinator', text: '@verifier a' },
    { author: 'impl-1', text: '@verifier b' },
    { author: 'w-3', text: '@verifier c' },
  ]
  const pane = await openMentions(crowd, posts, 380)
  const ends = ['coordinator->verifier', 'impl-1->verifier', 'w-3->verifier'].map((key) => edgeEnd(pane, key))
  assert.equal(new Set(ends).size, 3)
  const node = requireEl(pane, '[data-mentions-node="verifier"]')
  const [x, y, w, h] = ['left', 'top', 'width', 'height'].map((side) => parseFloat(node.style[side]))
  for (const end of ends) {
    const away = offPill(end.split(' ').map(Number), { x, y, w, h })
    assert.equal(away > 0 && away < 6, true, `arrival ${end} stands right outside the node box, ${away} px away`)
  }
})

test('193: the ring layout keeps its arrow paths', async () => {
  const members = [member('coordinator', { role: 'coordinator' }), member('a'), member('b'), member('c')]
  const posts = [
    { author: 'a', text: '@coordinator one' },
    { author: 'b', text: '@coordinator two' },
    { author: 'coordinator', text: '@a back' },
  ]
  const pane = await openMentions(members, posts, 590)
  assert.equal(requireEl(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'ring')
  assert.deepEqual(
    ['a->coordinator', 'b->coordinator', 'coordinator->a'].map((key) => edgeD(pane, key)),
    RING_PATHS,
  )
})

// Recorded from 0aa5f9e (before the rows change) for the ring layout above.
const RING_PATHS = [
  'M 498.02 189.00 Q 433.21 96.05 326.47 58.00',
  'M 295.00 357.00 Q 330.88 207.50 295.00 58.00',
  'M 311.98 57.00 Q 376.79 149.95 483.53 188.00',
]
