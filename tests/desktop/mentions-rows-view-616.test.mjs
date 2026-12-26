// The rows of the Mentions map in the pane: what the ring does, the rows do too.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'
import { joinedHeads, offPill, pathPoints } from './mentions-rows-616-checks.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((t) => t.ms !== 250).fn() }); await settle() }

const LEAD = 'coordinator'
const names = Array.from({ length: 13 }, (_, i) => `m-${i + 1}`)
const roster = [member(LEAD, { role: LEAD }), ...names.map((name, i) => member(name, { created_at: 1_799_990_000 + i, ...(name === 'm-13' ? { run_state: 'killed', killed_at: 1_800_000_400, status: 'done' } : {}) }))]
const posts = [
  { author: LEAD, text: `${names.map((name) => `@${name}`).join(' ')} start` },
  ...names.map((name) => ({ author: name, text: `@${LEAD} ready` })),
  { author: 'm-9', text: '@m-1 look' }, { author: 'm-1', text: '@m-9 done' },
]

/** Records what is animated: the key, the points of the frames and where the element rests. */
function captureAnimations() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const calls = []
  proto.animate = function animate(frames) {
    const [dot, pulse] = ['data-replay-dot', 'data-mentions-pulse'].map((name) => this.getAttribute?.(name) ?? null)
    if (dot !== null) {
      const rest = ['cx', 'cy'].map((name) => Number(this.getAttribute(name)))
      calls.push({ kind: 'dot', key: dot, points: frames.map((frame) => /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(frame.transform).slice(1).map((value, axis) => rest[axis] + Number(value))) })
    }
    if (pulse !== null) calls.push({ kind: 'pulse', key: pulse })
    return { cancel: () => {}, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => { if (orig === undefined) delete proto.animate; else proto.animate = orig })
  return calls
}
function reduceMotion() {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query })
  cleanups.push(() => { window.matchMedia = saved })
}

async function openRows({ language = 'en', members = roster, talk = posts } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts: talk }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-graph-view="mentions"]'))
  assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'rows')
  // These tests are about the map with every name.
  await click(req(pane, '[data-mentions-toggle="hide-retired"][aria-checked="true"]'))
  return { env, pane }
}
const boxesOf = (pane) => new Map([...pane.querySelectorAll('[data-mentions-node]')].map((el) => [el.getAttribute('data-mentions-node'), { x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: parseFloat(el.style.width), h: parseFloat(el.style.height) }]))
const pathOf = (pane, key) => pathPoints(req(pane, `[data-mentions-edge="${key}"]`).getAttribute('d'))
const away = ([x, y], path) => Math.min(...path.map(([u, v]) => Math.hypot(x - u, y - v)))

test('the travelling dot follows the turns of its line, stays on the stage and never crosses a name', async () => {
  const calls = captureAnimations()
  const { pane } = await openRows()
  await click(req(pane, '[data-replay-control="start"]'))
  await click(req(pane, '[data-replay-control="forward"]'))
  assert.deepEqual(calls.filter((call) => call.kind === 'dot').map((call) => call.key).sort(), names.map((name) => `${LEAD}->${name}`).sort())
  const [boxes, svg] = [boxesOf(pane), req(pane, '[data-mentions-graph] svg')]
  for (const { key, points } of calls.filter((call) => call.kind === 'dot')) {
    const path = pathOf(pane, key)
    points.slice(1).forEach((point, i) => {
      const last = points[i]
      for (const share of [0, 0.25, 0.5, 0.75, 1]) {
        const at = [0, 1].map((axis) => last[axis] + (point[axis] - last[axis]) * share)
        assert.ok(away(at, path) < 3.5, `${key} is ${away(at, path).toFixed(1)} px off its line at ${at}`)
        assert.ok(at[0] > 3.5 && at[1] > 3.5 && at[0] < Number(svg.getAttribute('width')) - 3.5 && at[1] < Number(svg.getAttribute('height')) - 3.5, `${key} on the stage`)
        for (const [name, box] of boxes) if (!key.split('->').includes(name)) assert.ok(offPill(at, box) > 0, `${key} over ${name}`)
      }
    })
  }
})

test('Replay marks the arrows and names of the current post, above the others', async () => {
  const { pane } = await openRows()
  await click(req(pane, '[data-replay-control="back"]'))
  assert.deepEqual(all(pane, '[data-mentions-edge][data-current]', 'data-mentions-edge'), ['m-9->m-1'])
  assert.deepEqual(all(pane, '[data-mentions-node][data-current]', 'data-mentions-node').sort(), ['m-1', 'm-9'])
  assert.equal(all(pane, '[data-mentions-edge]', 'data-mentions-edge').at(-1), 'm-9->m-1', 'drawn last')
})

test('a new post pulses along the line of its arrow, and with reduced motion nothing moves', async () => {
  const calls = captureAnimations()
  const { env, pane } = await openRows()
  env.backend.addPost('sw1', { author: 'm-4', text: `@${LEAD} news` })
  await poll(env)
  assert.deepEqual(calls.map((call) => [call.kind, call.key]), [['pulse', `m-4->${LEAD}`]])
  assert.equal(req(pane, '[data-mentions-pulse]').getAttribute('d'), req(pane, `[data-mentions-edge="m-4->${LEAD}"]`).getAttribute('d'))
  reduceMotion()
  calls.splice(0)
  env.backend.addPost('sw1', { author: 'm-5', text: `@${LEAD} news` })
  await poll(env)
  await click(req(pane, '[data-replay-control="start"]')); await click(req(pane, '[data-replay-control="forward"]'))
  assert.deepEqual([calls.length, absent(pane, '[data-mentions-pulse]')], [0, true])
})

test('Tab goes through the names as they stand: the Lead, then row by row from the left', async () => {
  const { pane } = await openRows()
  const boxes = [...boxesOf(pane)]
  const seen = [...boxes].sort(([, a], [, b]) => a.y - b.y || a.x - b.x).map(([name]) => name)
  assert.deepEqual(boxes.map(([name]) => name), seen)
  assert.equal(seen[0], LEAD)
})

test('no name moves on a new post, on a switch to the Colony and back, or when the toggles change', async () => {
  const { env, pane } = await openRows()
  const placed = (only = () => true) => JSON.stringify([...boxesOf(pane)].filter(([name]) => only(name)).sort())
  const before = placed()
  const { x, y } = boxesOf(pane).get('m-1')
  assert.deepEqual([boxesOf(pane).get('m-9').x, boxesOf(pane).get('m-9').y > y], [x, true], 'who writes to each other stands together')
  for (let i = 0; i < 4; i += 1) env.backend.addPost('sw1', { author: 'm-2', text: '@m-12 more' })
  await poll(env)
  assert.equal(placed(), before, 'a new post')
  await click(req(pane, '[data-graph-view="colony"]')); await click(req(pane, '[data-graph-view="mentions"]'))
  assert.equal(placed(), before, 'the Colony and back')
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  assert.equal(placed(), before, 'Expand @all')
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  assert.equal(boxesOf(pane).has('m-13'), false)
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  assert.equal(placed(), before, 'Hide retired on and off')
})

test('every arrow ends at its own names when Replay stands the names in other places than the live map', async () => {
  // Nobody has posted yet, so the live map stands the names by their start and keeps those places.
  const { env, pane } = await openRows({ talk: [{ author: LEAD, text: `${names.map((name) => `@${name}`).join(' ')} start` }] })
  // Replay fills the rows from left to right.
  for (const name of ['m-9', 'm-4']) env.backend.addPost('sw1', { author: name, text: `@${LEAD} ready` })
  env.backend.addPost('sw1', { author: 'm-9', text: 'a note to nobody' })
  await poll(env)
  const strays = () => {
    const boxes = boxesOf(pane)
    return all(pane, '[data-mentions-edge]', 'data-mentions-edge').filter((key) => {
      const [from, to] = key.split('->').map((name) => boxes.get(name))
      const path = pathOf(pane, key)
      return offPill(path[0], from) > 8 || offPill(path.at(-1), to) > 8
    })
  }
  const live = boxesOf(pane).get('m-2')
  assert.deepEqual(strays(), [], 'live')
  await click(req(pane, '[data-replay-control="back"]'))
  assert.notDeepEqual(boxesOf(pane).get('m-2'), live, 'Replay has its own places')
  assert.deepEqual(strays(), [], 'the post before the last, with the same arrows')
  await click(req(pane, '[data-replay-control="live"]'))
  assert.deepEqual(boxesOf(pane).get('m-2'), live, 'the live places again')
  assert.deepEqual(strays(), [], 'live again')
})

test('a Member that ended keeps its crossed name and its words, and a click on a name opens that Member', async () => {
  const { pane } = await openRows()
  const ended = req(pane, '[data-mentions-node="m-13"]')
  assert.match(ended.getAttribute('aria-label'), /retired/)
  assert.equal(ended.querySelector('span:last-child').style.textDecoration, 'line-through')
  await click(req(pane, '[data-mentions-node="m-3"]'))
  assert.equal(req(pane, '[data-tab="members"]').getAttribute('aria-selected'), 'true')
})

for (const [language, words] of [['en', /12.*sum of the arrows that join there/], ['pt-BR', /12.*soma das setas que se juntam ali/]]) {
  test(`the sum at a shared arrowhead has its place in the legend, and every arrow is in the text (${language})`, async () => {
    const { pane } = await openRows({ language })
    const sums = [...pane.querySelectorAll('[data-mentions-sum]')].map((el) => [el.getAttribute('data-mentions-sum'), textOf(el)])
    assert.deepEqual(sums, [[LEAD, '13']])
    assert.match(textOf(req(pane, '[data-mentions-legend]')), new RegExp(words.source.replace('12', 'N')))
    assert.equal(pane.querySelectorAll('[data-mentions-alt] li').length, pane.querySelectorAll('[data-mentions-edge]').length)
  })
}

test('numbers that have no room are said below the map, and the text still has them', async () => {
  const talk = [LEAD, ...names, LEAD, ...names].map((author) => ({ author, text: '@all sync' }))
  const { pane } = await openRows({ talk, members: roster.map((entry) => ({ ...entry, killed_at: null, run_state: 'running' })) })
  assert.equal(absent(pane, '[data-mentions-left-out]'), true)
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  const [arrows, numbers] = ['[data-mentions-edge]', '[data-mentions-count]'].map((sel) => pane.querySelectorAll(sel).length)
  assert.equal(arrows, 14 * 13)
  assert.ok(numbers < arrows, 'this many arrows have no room for all numbers')
  const lines = all(pane, '[data-mentions-edge]', 'data-mentions-edge').map((key) => ({ key, to: key.split('->')[1], d: req(pane, `[data-mentions-edge="${key}"]`).getAttribute('d') }))
  const sumsLeft = joinedHeads(lines, lines).length - pane.querySelectorAll('[data-mentions-sum]').length
  assert.match(textOf(req(pane, '[data-mentions-left-out]')), new RegExp(`^${arrows - numbers + sumsLeft} numbers do not fit`))
  assert.equal(pane.querySelectorAll('[data-mentions-alt] li').length, arrows + 14)
})
