// The live Mentions map and the retired Members: hidden while the box is ticked, and in a group of their own below the others.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'
import { TALK, crew, faults, joinedHeads } from './mentions-rows-616-checks.mjs'

const { mentionsInColumns, mentionsLayout, mentionsLines, mentionsRowOrder } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const LEAD = 'coordinator'
const T = 1_799_990_000
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((timer) => timer.ms !== 250).fn() }); await settle() }

// ---- places and arrows ----

/** A map of `n` names of whom `gone` have retired, spread over the roster, as the pane draws it without the tick. */
function grouped(n, gone, width, talk, lead) {
  const { slots, labelOf } = crew(n, lead)
  const left = new Set(slots.slice(1).filter((_, i) => Math.floor(((i + 1) * gone) / (n - 1)) > Math.floor((i * gone) / (n - 1))))
  const edges = TALK[talk](slots)
  const { columns, mode } = mentionsLayout(slots, width, { labelOf })
  if (mode !== 'rows') return null
  const [shown, retired] = [slots.filter((name) => !left.has(name)), slots.filter((name) => left.has(name))]
    .map((names) => mentionsInColumns(mentionsRowOrder([], [LEAD, ...names.filter((name) => name !== LEAD)], edges), columns).slice(1))
  const layout = mentionsLayout(slots, width, { labelOf, shown, retired })
  return { layout, edges, shown, retired, ...mentionsLines(layout, edges) }
}
// Panes of 306, 380, 720 and 1076 px and their maps, 24 px narrower.
const WIDTHS = [282, 306, 356, 380, 696, 720, 1052, 1076]

test('without the tick those in the Swarm fill the first rows and the retired the ones below their line', () => {
  let looked = 0
  for (const width of WIDTHS) for (const [n, gone] of [[13, 1], [13, 12], [40, 7], [40, 30], [160, 153]]) {
    const map = grouped(n, gone, width, 'sparse')
    if (!map) continue
    looked += 1
    const { layout: { nodes, group, columns, height, step }, shown, retired } = map
    const words = `${gone} of ${n} at ${width} px`
    const at = new Map(nodes.map((node) => [node.name, node]))
    assert.equal(nodes.length, n, words)
    for (const names of [shown, retired]) names.forEach((name, i) => {
      assert.equal(at.get(name).x, at.get(names[i % columns]).x, `${name} in its column, ${words}`)
      assert.equal(at.get(name).y, at.get(names[0]).y + Math.floor(i / columns) * step, `${name} in its row, ${words}`)
    })
    const lowest = Math.max(...[LEAD, ...shown].map((name) => at.get(name).y + 30))
    const gap = at.get(retired[0]).y - lowest
    assert.ok(gap > step - 30 && gap <= step, `${gap} px between the groups, ${words}`)
    assert.ok(group.y >= lowest + 14 && group.y + group.h <= at.get(retired[0]).y - 14, `the line stands between them, clear of a badge, ${words}`)
    assert.equal(height, Math.max(...nodes.map((node) => node.y + 30)) + 24, words)
  }
  assert.ok(looked >= 35, `only ${looked} maps`)
})

for (const lead of ['Coordinator', 'Coordenador']) {
  test(`with a group of the retired no name is on another, no arrow is behind a name or the line, and every number is there or counted (${lead})`, () => {
    let looked = 0
    for (const width of WIDTHS) for (const [n, gone] of [[7, 3], [13, 1], [13, 6], [40, 7], [40, 30], [160, 153]]) for (const talk of n === 160 ? ['usual'] : Object.keys(TALK)) {
      const map = grouped(n, gone, width, talk, lead)
      if (!map) continue
      looked += 1
      const { layout, edges, lines, counts, sumsLeft } = map
      const words = `${gone} of ${n} at ${width} px, ${talk}`
      const { unnumbered, sameWay, ...wrong } = faults(map, edges)
      for (const [what, list] of Object.entries(wrong)) assert.deepEqual(list, [], `${what}, ${words}`)
      layout.nodes.forEach((a, i) => {
        for (const b of layout.nodes.slice(i + 1)) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + 30 <= b.y || b.y + 30 <= a.y, `${a.name} over ${b.name}, ${words}`)
      })
      assert.equal(joinedHeads(lines, edges).length, counts.filter((count) => count.arrows > 1).length + sumsLeft, `sums, ${words}`)
      // The line that names the group is an obstacle like a name.
      const { x, y, w, h } = layout.group
      const crossing = ({ x1, y1, x2, y2 }) => x1 < x + w && x < x2 && y1 < y + h && y < y2
      for (const { key, points } of lines) points.slice(1).forEach(([px, py], i) => {
        const [qx, qy] = points[i]
        assert.equal(crossing({ x1: Math.min(px, qx), y1: Math.min(py, qy), x2: Math.max(px, qx), y2: Math.max(py, qy) }), false, `${key} runs through the line of the group, ${words}`)
      })
      for (const { key, box } of counts) assert.equal(crossing(box), false, `the number of ${key} is on the line of the group, ${words}`)
    }
    assert.ok(looked >= 100, `only ${looked} maps`)
  })
}

// ---- in the pane ----

const gone = (at) => ({ run_state: 'killed', killed_at: at, status: 'done' })
/** `n` names; those in `retired` have ended. Everybody has a Mention from the Lead except `quiet`, and answers. */
function swarm(id, n, retired, { quiet = [], ...more } = {}) {
  const names = Array.from({ length: n - 1 }, (_, i) => `m-${i + 1}`)
  return {
    id,
    title: `Ship ${id}`,
    members: [member(LEAD, { role: LEAD, created_at: T }), ...names.map((name, i) => member(name, { created_at: T + i, ...(retired.includes(name) ? gone(T + 500 + i) : {}) }))],
    posts: names.filter((name) => !quiet.includes(name)).flatMap((name) => [{ author: LEAD, text: `@${name} go` }, { author: name, text: `@${LEAD} done` }]),
    ...more,
  }
}
const firstOnes = (k) => Array.from({ length: k }, (_, i) => `m-${i + 1}`)
const box = (pane) => req(pane, '[data-mentions-toggle="hide-retired"]')
const ticked = (pane) => box(pane).getAttribute('aria-checked') === 'true'
const reading = (pane) => all(pane, '[data-mentions-node]', 'data-mentions-node')
const placesOf = (pane) => Object.fromEntries([...pane.querySelectorAll('[data-mentions-node]')].map((el) => [el.getAttribute('data-mentions-node'), `${el.style.left} ${el.style.top}`]))
const groupLine = (pane) => (absent(pane, '[data-mentions-group]') ? null : textOf(req(pane, '[data-mentions-group]')))
const hiddenLine = (pane) => (absent(pane, '[data-mentions-hidden]') ? null : textOf(req(pane, '[data-mentions-hidden] span')))
const openSwarm = async (env, pane, id) => { await click(req(pane, `[data-swarm-row="${id}"]`)); await env.tick() }
const showMap = async (pane) => { await click(req(pane, '[data-tab="graph"]')); await click(req(pane, '[data-graph-view="mentions"]')) }
const forward = (pane) => click(req(pane, '[data-replay-control="forward"]'))
const without = (names, ...out) => names.filter((name) => !out.includes(name))

async function openMap(swarms, { language = 'en', times, width } = {}) {
  const env = await setup({ language, swarms })
  if (width) {
    const { prototype } = window.HTMLElement
    const own = Object.getOwnPropertyDescriptor(prototype, 'clientWidth')
    Object.defineProperty(prototype, 'clientWidth', { configurable: true, get() { return this.hasAttribute('data-graph-tab') ? width : 0 } })
    cleanups.push(() => { if (own) Object.defineProperty(prototype, 'clientWidth', own); else delete prototype.clientWidth })
  }
  if (times) env.backend.swarm(swarms[0].id).posts.forEach((post, i) => { post.created_at = times(i) })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await openSwarm(env, pane, swarms[0].id)
  await showMap(pane)
  return { env, pane, backend: env.backend }
}
/** One Member of `sw1` retires. */
const retire = async (env, name) => {
  env.backend.setMembers('sw1', env.backend.swarm('sw1').members.map((m) => (m.name === name ? { ...m, ...gone(T + 900) } : m)))
  await poll(env)
}
const enlist = async (env, name, props = {}) => {
  const { members } = env.backend.swarm('sw1')
  env.backend.setMembers('sw1', [...members, { ...members[0], name, role: 'worker', run_state: 'running', killed_at: null, created_at: T + 950, ...props }])
  await poll(env)
}

for (const [language, label, line, group, show] of [
  ['en', 'Hide retired · 14', '14 retired and 28 Mentions are hidden.', 'Retired · 14', 'Show retired'],
  ['pt-BR', 'Ocultar encerrados · 14', '14 encerrados e 28 menções estão ocultos.', 'Encerrados · 14', 'Mostrar encerrados'],
]) {
  test(`a map in rows opens without the retired and says how many Members and Mentions are hidden (${language})`, async () => {
    const { pane } = await openMap([swarm('sw1', 20, firstOnes(14), { quiet: ['m-17'] })], { language })
    assert.deepEqual([textOf(box(pane)), ticked(pane)], [label, true])
    assert.deepEqual(reading(pane).sort(), [LEAD, 'm-15', 'm-16', 'm-17', 'm-18', 'm-19'], 'also the one who has not taken part')
    assert.deepEqual([hiddenLine(pane), groupLine(pane)], [line, null])
    const text = textOf(req(pane, '[data-mentions-alt]'))
    assert.deepEqual([/m-15\b/.test(text), /m-14\b/.test(text)], [true, false], 'the text says what is drawn')

    const button = req(pane, '[data-mentions-show-retired]')
    assert.equal(textOf(button), show)
    button.focus()
    await click(button)
    assert.deepEqual([ticked(pane), hiddenLine(pane), groupLine(pane), reading(pane).length], [false, null, group, 20])
    assert.equal(document.activeElement === req(pane, '[data-mentions-graph]'), true, 'the map has the focus of the button that went away')
    assert.equal(pane.querySelectorAll('[data-mentions-edge]').length, 36, 'every arrow')
    assert.equal(pane.querySelectorAll('[data-mentions-alt] li').length, 36)
    // Tab and a reader meet those who work, then the line, then the retired.
    assert.deepEqual(reading(pane).slice(0, 6).sort(), [LEAD, 'm-15', 'm-16', 'm-17', 'm-18', 'm-19'])
    const [last, first] = [5, 6].map((i) => pane.querySelectorAll('[data-mentions-node]')[i])
    const after = (a, b) => Boolean(a.compareDocumentPosition(b) & 4)
    assert.deepEqual([after(last, req(pane, '[data-mentions-group]')), after(req(pane, '[data-mentions-group]'), first)], [true, true])
  })
}

test('the number of hidden Mentions is the one that the arrows lose, written as the language does', async () => {
  const crowd = firstOnes(13)
  const talk = Array.from({ length: 100 }, () => ({ author: LEAD, text: crowd.map((name) => `@${name}`).join(' ') }))
  for (const [language, words] of [['en', '12 retired and 1,212 Mentions are hidden.'], ['pt-BR', '12 encerrados e 1.212 menções estão ocultos.']]) {
    const spec = swarm('sw1', 14, firstOnes(12), { quiet: crowd })
    const { pane } = await openMap([{ ...spec, posts: [...talk, ...firstOnes(12).map((name) => ({ author: name, text: `@${LEAD} done` })), { author: 'm-13', text: '@all sync' }] }], { language })
    assert.equal(hiddenLine(pane), words)
    // As arrows, the posts to everyone count too. The retired had left before this one.
    await click(req(pane, '[data-mentions-toggle="expand-all"]'))
    assert.match(hiddenLine(pane), /1.2\d\d/)
    await cleanup()
  }
})

test('nobody finds an empty map: a closed Swarm and a Swarm with only its Lead left open without the tick, and a ring with it', async () => {
  const ring = await openMap([swarm('sw1', 5, ['m-1', 'm-2'])])
  assert.deepEqual([ticked(ring.pane), reading(ring.pane).length, groupLine(ring.pane), hiddenLine(ring.pane) === null], [true, 3, null, false], 'a ring')
  await cleanup(); ring.env.unload(); cleanups.splice(0)
  for (const [what, spec, names, line] of [
    ['a closed Swarm', swarm('sw1', 20, firstOnes(10), { state: 'closed' }), 20, 'Retired · 10'],
    ['only the Lead left', swarm('sw1', 20, firstOnes(19)), 20, 'Retired · 19'],
  ]) {
    const { env, pane } = await openMap([spec])
    assert.deepEqual([ticked(pane), reading(pane).length, groupLine(pane), hiddenLine(pane)], [false, names, line, null], what)
    await click(box(pane))
    assert.deepEqual([ticked(pane), hiddenLine(pane) === null], [true, false], `${what}: the operator can hide them`)
    await cleanup(); env.unload(); cleanups.splice(0)
  }
})

test('the box is right from the first look, while the older posts still load', async () => {
  const spec = swarm('sw1', 20, firstOnes(14))
  const env = await setup({ swarms: [{ ...spec, posts: [...spec.posts, ...Array.from({ length: 260 }, () => ({ author: 'm-19', text: 'step', mentions: [] }))] }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await openSwarm(env, pane, 'sw1')
  const { handle } = env.backend
  let release
  const wait = new Promise((resolve) => { release = resolve })
  env.backend.handle = (url, opts) => (url.includes('/messages') ? wait.then(() => handle(url, opts)) : handle(url, opts))
  await showMap(pane)
  assert.deepEqual([absent(pane, '[data-mentions-graph]'), ticked(pane)], [true, true])
  await act(async () => { release() }); await settle()
  assert.deepEqual([absent(pane, '[data-mentions-graph]'), ticked(pane)], [false, true])
})

test('what the operator chose stays for that Swarm, through posts, new Members, retirements, tabs and other Swarms', async () => {
  const { env, pane, backend } = await openMap([swarm('sw1', 20, firstOnes(10)), swarm('sw2', 20, firstOnes(10))])
  await click(box(pane))
  assert.equal(ticked(pane), false)
  backend.addPost('sw1', { author: 'm-19', text: `@${LEAD} news` })
  await poll(env)
  await enlist(env, 'm-20'); await retire(env, 'm-12')
  assert.deepEqual([ticked(pane), groupLine(pane)], [false, 'Retired · 11'])
  await click(req(pane, '[data-graph-view="colony"]')); await showMap(pane)
  assert.equal(ticked(pane), false, 'the Colony and back')
  await click(req(pane, '[data-tab="board"]')); await showMap(pane)
  assert.equal(ticked(pane), false, 'another tab and back')
  const back = () => click([...pane.querySelectorAll('button')].find((el) => textOf(el) === 'Swarms'))
  await back(); await openSwarm(env, pane, 'sw2'); await showMap(pane)
  assert.equal(ticked(pane), true, 'the other Swarm has its own')
  await back(); await openSwarm(env, pane, 'sw1'); await showMap(pane)
  assert.equal(ticked(pane), false, 'the first Swarm again')
  // A tick that was chosen stays too, also when the Lead is the last one left.
  await click(box(pane))
  for (const name of ['m-11', 'm-13', 'm-14', 'm-15', 'm-16', 'm-17', 'm-18', 'm-19', 'm-20']) await retire(env, name)
  assert.deepEqual([ticked(pane), reading(pane)], [true, [LEAD]])
})

test('with the tick a new name comes last and moves nobody, and those after one that retires close up', async () => {
  const { env, pane, backend } = await openMap([swarm('sw1', 20, firstOnes(8))])
  const before = placesOf(pane)
  const names = reading(pane)
  await enlist(env, 'a-new')
  const { 'a-new': _, ...others } = placesOf(pane)
  assert.deepEqual([others, reading(pane).at(-1)], [before, 'a-new'])
  backend.addPost('sw1', { author: 'a-new', text: '@m-9 look' })
  await poll(env)
  assert.deepEqual(reading(pane), [...names, 'a-new'], 'a post')
  const out = names[4]
  await retire(env, out)
  assert.deepEqual([reading(pane), hiddenLine(pane)], [without([...names, 'a-new'], out), '9 retired and 18 Mentions are hidden.'])
  for (const name of names.slice(0, 4)) assert.equal(placesOf(pane)[name], before[name], `${name} stood before it`)
  assert.equal(placesOf(pane)[names[5]], before[out], 'the next one has its place')
})

// The number of columns follows the longest job label, so somebody who joins with a longer one can change it.
for (const hidden of [true, false]) {
  test(`a new name comes last and the others keep their order when its longer job label changes the columns, ${hidden ? 'with' : 'without'} the tick`, async () => {
    const retired = firstOnes(6)
    const ship = swarm('sw1', 13, retired)
    ship.members.at(-1).option_hint = 'summarize'
    const { env, pane, backend } = await openMap([ship], { width: 560 })
    if (ticked(pane) !== hidden) await click(box(pane))
    const columns = () => new Set(Object.entries(placesOf(pane)).filter(([name]) => name !== LEAD).map(([, place]) => place.split(' ')[0])).size
    const [before, names] = [columns(), reading(pane)]
    backend.addPost('sw1', { author: LEAD, text: '@m-9 start' })
    await enlist(env, 'a-new', { option_hint: 'summarize' })
    assert.deepEqual([before, columns()], [3, 2], 'the case changes the columns')
    const working = names.filter((name) => !retired.includes(name))
    assert.deepEqual(reading(pane), [...working, 'a-new', ...names.filter((name) => retired.includes(name))])
  })
}

test('without the tick a new name moves none of those who work, and one that retires goes to the end of the group', async () => {
  const { env, pane } = await openMap([swarm('sw1', 20, firstOnes(8))])
  const withTick = placesOf(pane)
  await click(box(pane))
  const [names, before] = [reading(pane), placesOf(pane)]
  const [working, retired] = [names.slice(0, 12), names.slice(12)]
  assert.deepEqual(Object.fromEntries(working.map((name) => [name, before[name]])), withTick, 'the tick moves none of those who work')
  assert.deepEqual([...retired].sort(), firstOnes(8).sort())

  await enlist(env, 'a-new')
  assert.deepEqual(reading(pane), [...working, 'a-new', ...retired])
  for (const name of working) assert.equal(placesOf(pane)[name], before[name], name)

  const out = working[3]
  await retire(env, out)
  assert.deepEqual([reading(pane), groupLine(pane)], [[...without([...working, 'a-new'], out), ...retired, out], 'Retired · 9'])
  for (const name of working.slice(0, 3)) assert.equal(placesOf(pane)[name], before[name], `${name} stood before it`)

  const now = placesOf(pane)
  await click(box(pane)); await click(box(pane))
  await click(req(pane, '[data-graph-view="colony"]')); await click(req(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual(placesOf(pane), now, 'the box twice, the Colony and back')
})

test('Replay starts with the live choice, hides who had retired by then, and shares the choice with the live map', async () => {
  const spec = swarm('sw1', 16, ['m-1', 'm-2', 'm-3'])
  // They leave one after the other while the others talk, a post in every 30 seconds.
  const members = spec.members.map((m) => ({ ...m, created_at: T, ...(m.killed_at ? { killed_at: T + 300 * Number(m.name.slice(2)) + 1 } : {}) }))
  const { pane } = await openMap([{ ...spec, members }], { times: (i) => T + 30 * i })
  assert.equal(ticked(pane), true)

  await click(req(pane, '[data-replay-control="start"]'))
  assert.deepEqual([ticked(pane), groupLine(pane), reading(pane)], [true, null, [LEAD]], 'nobody joins before the first post')
  await click(box(pane))
  await forward(pane); await forward(pane)
  assert.equal(reading(pane).length, 16)
  const order = reading(pane)
  await click(box(pane))
  assert.deepEqual([textOf(box(pane)), hiddenLine(pane), reading(pane)], ['Hide retired · 0', null, order], 'nobody had retired yet')
  for (let k = 2; k < 11; k += 1) await forward(pane)
  assert.equal(textOf(box(pane)), 'Hide retired · 0')
  await forward(pane)
  assert.deepEqual([textOf(box(pane)), reading(pane)], ['Hide retired · 1', without(order, 'm-1')])
  assert.match(hiddenLine(pane), /^1 retired and 2 Mentions/)
  await click(box(pane))
  assert.deepEqual([reading(pane), groupLine(pane)], [order, null], 'without the tick Replay keeps every place')

  await click(req(pane, '[data-replay-control="live"]'))
  assert.equal(ticked(pane), false, 'the live box has the choice of Replay')
  await click(box(pane))
  await click(req(pane, '[data-replay-control="start"]'))
  assert.equal(ticked(pane), true, 'each Replay starts with the live choice')
})

test('a larger number of retired Members moves no switch', async () => {
  const { env, pane } = await openMap([swarm('sw1', 20, firstOnes(9))])
  const room = () => box(pane).querySelector('span:last-child > span').style.minWidth
  assert.deepEqual([room(), textOf(box(pane))], ['2ch', 'Hide retired · 9'])
  await retire(env, 'm-10')
  assert.deepEqual([room(), textOf(box(pane))], ['2ch', 'Hide retired · 10'])
})
