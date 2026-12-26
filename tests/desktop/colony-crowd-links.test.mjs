// Hidden-Member (+N) waiting links and beams in Colony.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { act, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'
import { assertJoins, byThread } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
function mockGraphWidth(initialWidth) {
  let width = initialWidth
  const [origRO, origWinRO] = [globalThis.ResizeObserver, window.ResizeObserver]
  const [hp, ep] = [window.HTMLElement.prototype, window.Element.prototype]
  const [oW, oHR, oER] = [Object.getOwnPropertyDescriptor(hp, 'clientWidth'), Object.getOwnPropertyDescriptor(hp, 'getBoundingClientRect'), Object.getOwnPropertyDescriptor(ep, 'getBoundingClientRect')]
  const obs = []
  class FakeRO { constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; obs.push(this) } observe(t) { this.targets.push(t) } unobserve(t) { this.targets = this.targets.filter((x) => x !== t) } disconnect() { this.disconnected = true; this.targets = [] } }
  globalThis.ResizeObserver = window.ResizeObserver = FakeRO
  const isBox = (el) => Boolean(el && (el.hasAttribute?.('data-graph-tab') || el.hasAttribute?.('data-colony-scroll') || el.hasAttribute?.('data-colony-map') || el.querySelector?.('[data-colony-map]')))
  Object.defineProperty(hp, 'clientWidth', { configurable: true, get() { return isBox(this) ? width : (oW?.get?.call(this) ?? 0) } })
  const rect = (orig) => function getBoundingClientRect() { return isBox(this) ? { top: 0, left: 0, right: width, bottom: 320, width, height: 320, x: 0, y: 0 } : (orig?.value?.call(this) ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }) }
  hp.getBoundingClientRect = rect(oHR); ep.getBoundingClientRect = rect(oER)
  cleanups.push(() => {
    if (origRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = origRO
    if (origWinRO === undefined) delete window.ResizeObserver; else window.ResizeObserver = origWinRO
    if (oW) Object.defineProperty(hp, 'clientWidth', oW); else delete hp.clientWidth
    if (oHR) Object.defineProperty(hp, 'getBoundingClientRect', oHR); else delete hp.getBoundingClientRect
    if (oER) Object.defineProperty(ep, 'getBoundingClientRect', oER); else delete ep.getBoundingClientRect
  })
  return { async resize(next) { width = next; await act(async () => { for (const o of obs.filter((x) => !x.disconnected)) if (o.targets.length) o.cb(o.targets.map((target) => ({ target, contentRect: { width, height: 320 } })), o) }); await settle() } }
}

function crowdedSwarm(posts = []) {
  const core = [
    member('c-0', { status: 'done', run_state: 'stopped' }), member('c-1', { status: 'working' }),
    member('c-2', { status: 'review' }), member('c-3', { status: 'idle', run_state: 'stopped' }),
    member('c-4', { status: 'needs_attention' }), member('c-5', { status: 'working' }),
    member('c-6', { status: 'queued', run_state: 'planned' }), member('c-7', { status: 'working' }),
    member('c-8', { status: 'done', run_state: 'stopped' }), member('c-9', { status: 'idle', run_state: 'stopped', waiting_on: ['w-2'] }),
  ]
  const others = Array.from({ length: 19 }, (_, i) => {
    const n = i + 1
    if (n === 1) return member('w-1', { status: 'review', waiting_on: ['c-8'] })
    if (n === 3) return member('w-3', { status: 'review', waiting_on: ['w-4'] })
    if (n === 5) return member('w-5', { status: 'needs_attention', waiting_on: ['coordinator'] })
    return member(`w-${n}`, { status: 'working' })
  })
  const threads = [
    { title: 'Core', tasks: core.map((m) => ({ title: m.name, owner: m.name })) },
    ...others.map((m, i) => ({ title: `T${i + 1}`, tasks: [{ title: `Task ${i + 1}`, owner: m.name }] })),
  ]
  return byThread({ id: 'sw1', title: 'Crowded', members: [member('coordinator', { role: 'coordinator' }), ...core, ...others], plan: { goal: 'Crowd', threads }, posts })
}

test('waiting links and beams to and from hidden Members start and end beside +N', async () => {
  const stage = mockGraphWidth(360)
  const env = await setup({ swarms: [crowdedSwarm()] }); cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Crowded/)); await env.tick(); await click(button(pane, 'Graph'))
  await click(req(pane, '[data-colony-cell-btn="job:Core"]'))
  env.backend.addPost('sw1', { author: 'coordinator', text: '@c-9 check overflow' }); await env.tick()

  for (const width of [360, 380]) {
    await stage.resize(width)
    assert.equal(textOf(req(pane, '[data-colony-label="job:Core"] [data-colony-overflow]')), '+8', `${width}px 10-Member cell`)
    const badge = req(pane, '[data-colony-overflow-tip="job:Core"]')
    const ant = (name) => req(pane, `[data-colony-ant="${name}"]`)
    assertJoins(req(pane, '[data-waiting-link="w-1->c-8"]'), ant('w-1'), badge, `${width}px waiting link to a hidden Member`)
    assertJoins(req(pane, '[data-waiting-link="c-9->w-2"]'), badge, ant('w-2'), `${width}px waiting link from a hidden Member`)
    assertJoins(req(pane, '[data-beam="coordinator->c-9"]'), ant('coordinator'), badge, `${width}px beam to a hidden Member`)
  }
})
