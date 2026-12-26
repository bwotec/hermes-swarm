// Mentions says what a name and an arrow are: the words of a hover, the widths beside the busiest pair, the hints of the switches.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, button, cleanup, click, member, openPane, settle, setup, showRetired, textOf } from './harness.mjs'
import { crew, joinedHeads, pathPoints } from './mentions-rows-616-checks.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { mentionsInColumns, mentionsLayout, mentionsLines, mentionsRowOrder } = plugin
const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const all = (root, sel, name) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(name))

const T = 1_800_000_000
const LEAD = 'coordinator'
const lead = (more) => member(LEAD, { role: LEAD, ...more })
const killed = { status: 'done', run_state: 'killed', killed_at: T + 50 }
const workers = (n) => Array.from({ length: n }, (_, i) => member(`w-${i + 1}`))
const times = (n, author, text) => Array.from({ length: n }, () => ({ author, text }))
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((entry) => entry.ms !== 250).fn() }); await settle() }

async function openMentions({ members, posts = [], language = 'en', before, ...swarm }) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts, ...swarm }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(req(pane, '[data-tab="graph"]'))
  await showRetired(pane)
  before?.(env)
  await click(req(pane, '[data-graph-view="mentions"]'))
  return { env, pane }
}
const expandAll = (pane) => click(req(pane, '[data-mentions-toggle="expand-all"]'))
const nameTip = (pane, name) => req(pane, `[data-mentions-node="${name}"]`).getAttribute('title')
/** What the map says with the pointer at `[x, y]` of the stage, one entry for each arrow. */
async function arrowTip(pane, [x, y]) {
  const target = req(pane, '[data-mentions-hover]')
  await act(async () => { target.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y })) })
  return req(target, 'title').textContent.split('\n').filter(Boolean)
}
const middleOf = (pane, key) => { const points = pathPoints(req(pane, `[data-mentions-edge="${key}"]`).getAttribute('d')); return points[Math.floor(points.length / 2)] }
const widthsOf = (pane) => Object.fromEntries([...pane.querySelectorAll('[data-mentions-edge]')].map((el) => [el.getAttribute('data-mentions-edge'), Number(el.getAttribute('stroke-width'))]))
const boxesOf = (pane) => Object.fromEntries([...pane.querySelectorAll('[data-mentions-node]')].map((el) => [el.getAttribute('data-mentions-node'), ['left', 'top', 'width'].map((side) => el.style[side]).join(' ')]))

// -- names -------------------------------------------------------------------------------------

const crewOfStates = [
  lead({ unread_mentions: 1 }), member('w-1', { unread_mentions: 2 }), member('w-2', { status: 'waiting', waiting_on: ['w-1'] }),
  member('w-3', killed), member('w-4', killed),
]
const talkOfStates = [
  ...times(2, LEAD, '@w-1 start'), { author: 'w-1', text: `@${LEAD} ready` }, { author: 'w-1', text: 'plain update', mentions: [], mention_all: false },
  { author: 'w-3', text: `@${LEAD} wrapped` }, { author: 'w-4', text: 'plain goodbye', mentions: [], mention_all: false },
]

for (const [language, want] of [
  ['en', {
    [LEAD]: 'Coordinator · @coordinator · {state} · 2 posts · 1 unread mention',
    'w-1': 'Worker 1 · @w-1 · {state} · 2 posts · posted without a Mention · 2 unread mentions',
    'w-2': 'Worker 2 · @w-2 · {state} · 0 posts · 0 unread mentions',
    'w-3': 'Worker 3 · @w-3 · {state} · 1 post · 0 unread mentions',
    'w-4': 'Worker 4 · @w-4 · {state} · 1 post · posted without a Mention · 0 unread mentions',
  }],
  ['pt-BR', {
    [LEAD]: 'Coordenador · @coordinator · {state} · 2 posts · 1 menção não lida',
    'w-1': 'Worker 1 · @w-1 · {state} · 2 posts · postou sem menção · 2 menções não lidas',
    'w-2': 'Worker 2 · @w-2 · {state} · 0 posts · 0 menções não lidas',
    'w-3': 'Worker 3 · @w-3 · {state} · 1 post · 0 menções não lidas',
    'w-4': 'Worker 4 · @w-4 · {state} · 1 post · postou sem menção · 0 menções não lidas',
  }],
]) {
  test(`a name says its job, handle, state of the Members tab, posts and unread Mentions (${language})`, async () => {
    const { pane } = await openMentions({ members: crewOfStates, posts: talkOfStates, language })
    const said = Object.fromEntries(Object.keys(want).map((name) => [name, nameTip(pane, name)]))
    const spoken = req(pane, '[data-mentions-node="w-4"]').getAttribute('aria-label')
    assert.equal(spoken, language === 'en' ? 'Worker 4 @w-4, retired, posted without a Mention, opens the transcript' : 'Worker 4 @w-4, encerrado, postou sem menção, abre a transcrição')
    await click(req(pane, '[data-tab="members"]'))
    const retired = pane.querySelector('[data-member-row="w-3"]') === null
    if (retired) await click(button(pane, language === 'en' ? /Retired/ : /Encerrados/))
    for (const [name, words] of Object.entries(want)) {
      const state = textOf(req(pane, `[data-member-row="${name}"] [data-status]`))
      assert.ok(state.length > 0, `${name} has a state in the Members tab`)
      assert.equal(said[name], words.replace('{state}', state))
    }
  })
}

for (const [language, posts, unread] of [['en', '1 post', '2 unread when closed'], ['pt-BR', '1 post', '2 não lidas ao encerrar']]) {
  test(`a name of a closed Swarm says what was unread when it closed (${language})`, async () => {
    const { pane } = await openMentions({ members: [lead(), member('w-1', { status: 'idle', run_state: 'stopped', unread_mentions: 2 })], posts: times(1, 'w-1', `@${LEAD} done`), state: 'closed', language })
    assert.ok(nameTip(pane, 'w-1').endsWith(` · ${posts} · ${unread}`), nameTip(pane, 'w-1'))
  })
}

for (const [language, part, whole] of [['en', '100 posts in the loaded history', '150 posts'], ['pt-BR', '100 posts no histórico carregado', '150 posts']]) {
  test(`with part of the history loaded, a name says that its posts are those of that part (${language})`, async () => {
    let fail = true
    const { pane } = await openMentions({
      members: [lead(), member('w-1')], posts: [...times(50, 'w-1', `@${LEAD} old`), ...times(100, LEAD, '@w-1 go'), ...times(100, 'w-1', `@${LEAD} new`)], language,
      before: (env) => { const { handle } = env.backend; env.backend.handle = (url, opts) => { if (fail && url.includes('/messages')) throw new Error('temporary failure'); return handle(url, opts) } },
    })
    assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-partial'), 'true')
    assert.ok(nameTip(pane, 'w-1').includes(` · ${part} · `), nameTip(pane, 'w-1'))
    fail = false
    await click(req(pane, '[data-mentions-status] button'))
    assert.ok(nameTip(pane, 'w-1').includes(` · ${whole} · `), nameTip(pane, 'w-1'))
  })
}

test('in Replay a name says that it was already retired, in the word of the Members tab', async () => {
  const { pane } = await openMentions({ members: [lead(), member('w-1', { ...killed, killed_at: T + 2 })], posts: [{ author: 'w-1', text: `@${LEAD} bye` }, ...times(2, LEAD, '@w-1 ok')] })
  await click(req(pane, '[data-replay-control="back"]'))
  assert.equal(nameTip(pane, 'w-1'), 'Worker · @w-1 · Retired · 1 post')
})

test('in Replay a name says what the frame knows and no live fact', async () => {
  const { pane } = await openMentions({ members: crewOfStates, posts: talkOfStates })
  await click(req(pane, '[data-replay-control="start"]'))
  for (let k = 0; k < 4; k += 1) await click(req(pane, '[data-replay-control="forward"]'))
  assert.deepEqual([LEAD, 'w-1', 'w-2'].map((name) => nameTip(pane, name)), [
    'Coordinator · @coordinator · 2 posts', 'Worker 1 · @w-1 · 2 posts · posted without a Mention', 'Worker 2 · @w-2 · 0 posts',
  ])
  await click(req(pane, '[data-replay-control="forward"]')); await click(req(pane, '[data-replay-control="forward"]'))
  assert.equal(nameTip(pane, 'w-3'), 'Worker 3 · @w-3 · 1 post')
})

// -- arrows ------------------------------------------------------------------------------------

test('one split of the Mentions of an arrow makes the words of the hover and of the text list', async () => {
  const { mentionsEdgeSplit } = plugin
  assert.deepEqual(
    [{ direct: 3, broadcast: 2, count: 5 }, { direct: 0, broadcast: 2, count: 2 }, { direct: 3, broadcast: 2, count: 3 }].map(mentionsEdgeSplit),
    [{ direct: 3, broadcast: 2 }, { direct: 0, broadcast: 2 }, { direct: 3, broadcast: 0 }],
    'without Expand @all an arrow counts only what was written to that name',
  )
  const posts = [...times(3, LEAD, '@w-1 go'), ...times(2, LEAD, '@all note'), { author: 'w-1', text: `@${LEAD} done` }]
  for (const [language, wanted] of [
    ['en', {
      before: [['Coordinator to Worker 1: 3 direct'], '@coordinator to @w-1: 3 direct'],
      mixed: [['Coordinator to Worker 1: 3 direct · 2 to everyone'], '@coordinator to @w-1: 5 (3 direct, 2 via @all)'],
      everyone: [['Coordinator to Worker 2: 2 to everyone'], '@coordinator to @w-2: 2 via @all'],
      one: [['Worker 1 to Coordinator: 1 direct'], '@w-1 to @coordinator: 1 direct'],
    }],
    ['pt-BR', {
      before: [['Coordenador para Worker 1: 3 diretas'], '@coordinator para @w-1: 3 diretas'],
      mixed: [['Coordenador para Worker 1: 3 diretas · 2 para todos'], '@coordinator para @w-1: 5 (3 diretas, 2 via @all)'],
      everyone: [['Coordenador para Worker 2: 2 para todos'], '@coordinator para @w-2: 2 via @all'],
      one: [['Worker 1 para Coordenador: 1 direta'], '@w-1 para @coordinator: 1 direta'],
    }],
  ]) {
    const { pane } = await openMentions({ members: [lead(), ...workers(2)], posts, language })
    const says = async ([hover, listed], key) => {
      assert.deepEqual(await arrowTip(pane, middleOf(pane, key)), hover)
      assert.ok([...pane.querySelectorAll('[data-mentions-alt] li')].map(textOf).includes(listed), listed)
    }
    await says(wanted.before, `${LEAD}->w-1`)
    await expandAll(pane)
    await says(wanted.mixed, `${LEAD}->w-1`); await says(wanted.everyone, `${LEAD}->w-2`); await says(wanted.one, `w-1->${LEAD}`)
    await cleanup()
  }
})

const rowTalk = [
  { author: LEAD, text: `${workers(13).map(({ name }) => `@${name}`).join(' ')} start` },
  ...workers(13).map(({ name }) => ({ author: name, text: `@${LEAD} ready` })),
  ...times(4, 'w-9', '@w-1 look'), ...times(2, 'w-1', '@w-9 done'),
]

// The rows have thousands of points: each part takes every sixth arrow, and has the time limit of one test for itself.
for (const [mode, parts, members, posts] of [['rows', 6, [lead(), ...workers(13)], rowTalk], ['ring', 1, [lead(), ...workers(4)], [{ author: LEAD, text: '@w-1 @w-2 @w-3 @w-4 go' }, ...workers(4).map(({ name }) => ({ author: name, text: `@${LEAD} @${name === 'w-1' ? 'w-2' : 'w-1'} ready` }))]]]) for (let part = 0; part < parts; part += 1) {
  test(`in the ${mode} the hover works on the whole way of an arrow and says which one it is${parts > 1 ? ` (part ${part + 1} of ${parts})` : ''}`, async () => {
    const { pane } = await openMentions({ members, posts })
    assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), mode)
    const word = (name) => (name === LEAD ? 'Coordinator' : `Worker ${name.slice(2)}`)
    const ways = new Map([...pane.querySelectorAll('[data-mentions-edge]')].map((el) => [el.getAttribute('data-mentions-edge'), pathPoints(el.getAttribute('d'))]))
    const lineOf = (key) => new Map([...ways.keys()].map((other) => [other, `${other.split('->').map(word).join(' to ')}: `])).get(key)
    let shared = 0
    for (const [i, [key, points]] of [...ways].entries()) {
      if (i % parts !== part) continue
      let alone = 0
      for (const point of points) for (const [dx, dy] of [[0, 0], [1, 1]]) {
        const said = await arrowTip(pane, [point[0] + dx, point[1] + dy])
        if (dx === 0) assert.ok(said.some((line) => line.startsWith(lineOf(key))), `${key} at ${point.map(Math.round)} says ${JSON.stringify(said)}`)
        assert.ok(said.length > 0, `beside ${key}`)
        if (said.length === 1) alone += 1
        else shared += 1
        // Only arrows whose line is there are named.
        for (const [other, way] of ways) if (said.some((line) => line.startsWith(lineOf(other)))) assert.ok(way.some(([x, y]) => Math.hypot(x - point[0], y - point[1]) < 6), `${other} is not at ${point.map(Math.round)}`)
      }
      assert.ok(alone > 0, `${key} has a part of its own that says only it`)
    }
    if (mode === 'rows') assert.ok(shared > 20, 'arrows that leave as one line are all named there')
    assert.deepEqual(await arrowTip(pane, [2, 2]), [], 'away from every arrow it says nothing')
  })
}

test('a number says the same as its arrow, and a bold sum names the arrows that it adds', async () => {
  const { pane } = await openMentions({ members: [lead(), ...workers(13)], posts: rowTalk })
  const at = (el) => [Number(el.getAttribute('x')), Number(el.getAttribute('y'))]
  assert.deepEqual(await arrowTip(pane, at(req(pane, '[data-mentions-count="w-9->w-1"]'))), ['Worker 9 to Worker 1: 4 direct'])
  const sum = req(pane, `[data-mentions-sum="${LEAD}"]`)
  const said = await arrowTip(pane, at(sum))
  assert.equal(said.length, Number(textOf(sum)), 'each of these arrows counts one')
  assert.ok(said.every((line) => / to Coordinator: 1 direct$/.test(line)), JSON.stringify(said))
})

test('the arrows stay out of the Tab order, and the text list has them all', async () => {
  const { pane } = await openMentions({ members: [lead(), ...workers(13)], posts: rowTalk })
  const graph = req(pane, '[data-mentions-graph]')
  assert.deepEqual([...graph.querySelectorAll('button, a, input, [tabindex]')].filter((el) => !el.hasAttribute('data-mentions-node')).map((el) => el.tagName), [])
  assert.equal(req(graph, 'svg').getAttribute('aria-hidden'), 'true')
  assert.equal(req(graph, '[data-mentions-hover]').closest('svg') !== null, true)
  assert.equal(pane.querySelectorAll('[data-mentions-alt] li').length, graph.querySelectorAll('[data-mentions-edge]').length)
})

// -- widths ------------------------------------------------------------------------------------

test('an arrow is as wide as its share of the busiest pair in view', () => {
  const { mentionsStrokeWidth } = plugin
  for (const thickest of [6, 3, 1.4]) {
    const [one, two, sixteen] = [1, 2, 16].map((count) => mentionsStrokeWidth(count, 16, thickest))
    assert.deepEqual([one, sixteen], [1, thickest])
    assert.ok(two > one && two < sixteen, `2 of 16 is ${two} px`)
    assert.equal(mentionsStrokeWidth(1, 1, thickest), 1, 'with only ones, all are the smallest')
    for (let count = 1; count < 60; count += 1) assert.ok(mentionsStrokeWidth(count, 60, thickest) <= mentionsStrokeWidth(count + 1, 60, thickest))
  }
  assert.ok(mentionsStrokeWidth(20, 60, 6) < mentionsStrokeWidth(60, 60, 6) - 1, 'busy pairs differ too')
})

for (const [mode, count] of [['ring', 3], ['rows', 13]]) {
  test(`in the ${mode} the widths follow the busiest pair in view, and no name moves with them`, async () => {
    const { env, pane } = await openMentions({ members: [lead(), ...workers(count)], posts: [{ author: LEAD, text: '@w-1 @w-2 go' }, { author: 'w-2', text: '@w-3 go' }] })
    assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), mode)
    assert.deepEqual([...new Set(Object.values(widthsOf(pane)))], [1], 'only ones: all the smallest')
    const places = boxesOf(pane)
    env.backend.addPost('sw1', { author: LEAD, text: '@w-2 again' })
    for (let i = 0; i < 15; i += 1) env.backend.addPost('sw1', { author: 'w-2', text: '@w-3 more' })
    await poll(env)
    const widths = widthsOf(pane)
    const [one, two, sixteen] = [`${LEAD}->w-1`, `${LEAD}->w-2`, 'w-2->w-3'].map((key) => widths[key])
    assert.equal(one, 1)
    assert.ok(one < two && two < sixteen, JSON.stringify(widths))
    assert.ok(sixteen <= (mode === 'ring' ? 6 : 3), `${sixteen} px`)
    assert.deepEqual(boxesOf(pane), places)
    for (let i = 0; i < 48; i += 1) env.backend.addPost('sw1', { author: LEAD, text: '@w-1 much more' })
    await poll(env)
    assert.ok(widthsOf(pane)['w-2->w-3'] < sixteen, 'a pair gets thinner when another one gets busier')
    assert.equal(widthsOf(pane)[`${LEAD}->w-1`], sixteen, 'the busiest pair has the largest width')
    assert.deepEqual(boxesOf(pane), places)
  })
}

// Fourteen names who all write to everyone: with Expand @all on, 182 arrows.
const mesh = { members: [lead(), ...workers(13)], posts: [lead(), ...workers(13)].map(({ name }) => ({ author: name, text: '@all sync' })) }

test('one more post of the busiest pair leaves the other arrows as they are, so the page draws only what is new', async () => {
  const { env, pane } = await openMentions({ members: [lead(), ...workers(13)], posts: [...times(21, LEAD, '@w-1 go'), ...times(2, LEAD, '@w-2 go'), ...times(3, 'w-2', '@w-3 go'), ...times(4, 'w-4', '@w-5 go')] })
  const seen = []
  for (let i = 0; i < 8; i += 1) { seen.push(JSON.stringify(widthsOf(pane))); env.backend.addPost('sw1', { author: LEAD, text: '@w-1 more' }); await poll(env) }
  assert.ok(new Set(seen).size <= 3, `${new Set(seen).size} sets of widths in 8 posts`)
})

test('in rows no arrow is wider than the lanes allow', async () => {
  const { pane } = await openMentions({ ...mesh, posts: [...mesh.posts, ...times(8, 'w-4', '@w-9 go')] })
  await expandAll(pane)
  const slots = mesh.members.map(({ name }) => name)
  const edges = [...pane.querySelectorAll('[data-mentions-edge]')].map((el) => { const key = el.getAttribute('data-mentions-edge'), [from, to] = key.split('->'); return { key, from, to, count: key === 'w-4->w-9' ? 9 : 1, direct: key === 'w-4->w-9' ? 8 : 0, broadcast: 1 } })
  const labelOf = (name) => (name === LEAD ? 'Coordinator' : `Worker ${name.slice(2)}`)
  const { thickest } = mentionsLines(mentionsLayout(slots, 380, { labelOf, shown: mentionsInColumns(mentionsRowOrder([], slots, Object.fromEntries(edges.map((edge) => [edge.key, edge]))), 2), snap: 8 }), edges)
  assert.ok(edges.length === 182 && thickest < 2.5, `the lanes are full: ${thickest} px`)
  const widths = widthsOf(pane)
  assert.ok(Math.abs(widths['w-4->w-9'] - thickest) < 0.006, `${widths['w-4->w-9']} px where the lanes allow ${thickest} px`)
  assert.deepEqual([...new Set(Object.values(widths))].sort(), [1, widths['w-4->w-9']])
})

for (const [mode, count] of [['ring', 3], ['rows', 13]]) {
  test(`in the ${mode} an arrow of posts to everyone stays dashed at its largest width`, async () => {
    const { pane } = await openMentions({ members: [lead(), ...workers(count)], posts: [...times(5, LEAD, '@all sync'), { author: 'w-1', text: '@all sync' }] })
    await expandAll(pane)
    const dashed = [...pane.querySelectorAll('[data-mentions-edge]')].map((el) => ({ width: Number(el.getAttribute('stroke-width')), gap: Number(el.getAttribute('stroke-dasharray').split(' ')[1]) }))
    assert.ok(Math.max(...dashed.map(({ width }) => width)) > 2)
    // The round ends of two dashes take one width of the gap between them.
    for (const { width, gap } of dashed) assert.ok(gap - width >= 2.4, `${gap - width} px of gap in a line of ${width} px`)
  })
}

test('a full map of ones says only that sums do not fit', async () => {
  const { pane } = await openMentions(mesh)
  await expandAll(pane)
  assert.deepEqual([pane.querySelectorAll('[data-mentions-edge]').length, absent(pane, '[data-mentions-count]')], [182, true])
  const edges = [...pane.querySelectorAll('[data-mentions-edge]')].map((el) => { const key = el.getAttribute('data-mentions-edge'); return { key, to: key.split('->')[1], d: el.getAttribute('d') } })
  const sumsLeft = joinedHeads(edges, edges).length - pane.querySelectorAll('[data-mentions-sum]').length
  assert.match(textOf(req(pane, '[data-mentions-left-out]')), new RegExp(`^${sumsLeft} numbers do not fit`))
  assert.equal(pane.querySelectorAll('[data-mentions-alt] li').length, 182 + 14)
})

for (const [mode, count] of [['ring', 3], ['rows', 13]]) {
  test(`in the ${mode} an arrow that counts 1 has no number, and says it on hover and in the text list`, async () => {
    const { env, pane } = await openMentions({ members: [lead(), ...workers(count)], posts: [...times(2, LEAD, '@w-1 go'), { author: 'w-1', text: '@w-2 @w-3 go' }] })
    assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), mode)
    const numbers = () => [...pane.querySelectorAll('[data-mentions-count]')].map((el) => [el.getAttribute('data-mentions-count'), textOf(el)])
    assert.deepEqual(numbers(), [[`${LEAD}->w-1`, '2']])
    assert.equal(absent(pane, '[data-mentions-left-out]'), true, 'a number that is left out on purpose is not one that does not fit')
    assert.deepEqual(await arrowTip(pane, middleOf(pane, 'w-1->w-2')), ['Worker 1 to Worker 2: 1 direct'])
    assert.ok([...pane.querySelectorAll('[data-mentions-alt] li')].map(textOf).includes('@w-1 to @w-2: 1 direct'))
    env.backend.addPost('sw1', { author: 'w-1', text: '@w-2 again' })
    await poll(env)
    assert.deepEqual(numbers().sort(), [[`${LEAD}->w-1`, '2'], ['w-1->w-2', '2']], 'the second Mention brings the number')
  })
}

test('the bold sum also adds the arrows that have no number', async () => {
  const { pane } = await openMentions({ members: [lead(), ...workers(13)], posts: workers(13).map(({ name }) => ({ author: name, text: `@${LEAD} ready` })) })
  assert.deepEqual([[...pane.querySelectorAll('[data-mentions-sum]')].map(textOf), absent(pane, '[data-mentions-count]')], [['13'], true])
})

// -- Expand @all -------------------------------------------------------------------------------

for (const [mode, count] of [['ring', 4], ['rows', 13]]) {
  test(`with Expand @all on the ${mode} has no badge of the posts to everyone, and keeps no space for one`, async () => {
    const members = [lead(), ...workers(count)]
    const names = members.map(({ name }) => name)
    const everyone = names.flatMap((author) => times(2, author, '@all sync'))
    const each = names.flatMap((author) => times(2, author, names.filter((name) => name !== author).map((name) => `@${name}`).join(' ')))
    const drawn = []
    for (const posts of [everyone, each]) {
      const { pane } = await openMentions({ members, posts })
      if (posts === everyone) assert.equal(pane.querySelectorAll('[data-mentions-broadcast]').length, names.length)
      const said = textOf(req(pane, '[data-mentions-legend]'))
      await expandAll(pane)
      assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), mode)
      assert.equal(absent(pane, '[data-mentions-broadcast]'), true)
      assert.equal(/@all \d/.test(textOf(req(pane, '[data-mentions-graph]'))), false)
      assert.deepEqual([said, textOf(req(pane, '[data-mentions-legend]'))].map((words) => words.includes('@all N')), [true, false], 'the legend explains a badge only while there are some')
      drawn.push({ numbers: [...pane.querySelectorAll('[data-mentions-count], [data-mentions-sum]')].map((el) => [textOf(el), el.getAttribute('x'), el.getAttribute('y')].join(' ')).sort(), boxes: boxesOf(pane), rects: pane.querySelectorAll('[data-mentions-graph] svg rect').length })
      await cleanup()
    }
    // The same talk without a single @all: the same picture.
    assert.deepEqual(drawn[0], drawn[1])
  })
}

// -- the Lead ----------------------------------------------------------------------------------

// Widths of the words at 12 px and weight 500 in the pane's own font, measured in the installed Desktop.
const LEAD_WORDS = { en: ['Coordinator', 69.4], 'pt-BR': ['Coordenador', 76.1] }
const BESIDE_THE_WORD = 37 // the ant, its gap, the padding and the border

test('the name of the Lead has room in the ring at every width, in both languages, and no other name moves for it', () => {
  for (const [word, width] of Object.values(LEAD_WORDS)) for (let stage = 306; stage <= 1076; stage += 1) for (let n = 1; n <= 16; n += 1) {
    const { slots, labelOf } = crew(n, word)
    const layout = mentionsLayout(slots, stage, { labelOf })
    if (layout.mode !== 'ring') continue
    const before = mentionsLayout(slots, stage)
    const [box, ...others] = layout.nodes
    const at = `${n} names at ${stage} px`
    assert.ok(box.w >= width + BESIDE_THE_WORD, `${word} in ${box.w} px, ${at}`)
    assert.equal(box.x + box.w / 2, before.nodes[0].x + before.nodes[0].w / 2, `the middle of the Lead, ${at}`)
    assert.deepEqual([others, box.y, layout.height, layout.width], [before.nodes.slice(1), before.nodes[0].y, before.height, before.width], at)
    assert.ok(box.x >= 5 && box.x + box.w <= stage - 5, at)
    for (const other of others) assert.ok(box.x + box.w + 8 <= other.x || other.x + other.w + 8 <= box.x || box.y + box.h + 8 <= other.y, `beside ${other.name}, ${at}`)
  }
})

for (const [language, [word]] of Object.entries(LEAD_WORDS)) {
  test(`no style cuts the name of the Lead, in the ring and in rows (${language})`, async () => {
    for (const count of [5, 13]) {
      const { pane } = await openMentions({ members: [lead(), ...workers(count)], posts: times(1, LEAD, '@w-1 go'), language })
      const styleOf = (name) => { const { overflow, textOverflow, whiteSpace } = req(pane, `[data-mentions-node="${name}"] span:last-child`).style; return [overflow, textOverflow, whiteSpace] }
      assert.equal(textOf(req(pane, `[data-mentions-node="${LEAD}"]`)), word)
      assert.deepEqual(styleOf(LEAD), ['', '', 'nowrap'])
      assert.deepEqual(styleOf('w-1'), ['hidden', 'ellipsis', 'nowrap'], 'a Member still ends in an ellipsis')
      await cleanup()
    }
  })
}

// -- switches ----------------------------------------------------------------------------------

for (const [language, hints] of [
  ['en', ['Hides Members who retired, and their arrows', 'Draws posts to everyone as arrows']],
  ['pt-BR', ['Oculta os Membros encerrados e as setas deles', 'Mostra os posts para todos como setas']],
]) {
  test(`each switch has a hint of one line through the shared Tip (${language})`, async () => {
    const { pane } = await openMentions({ members: [lead(), ...workers(2)], language })
    const switches = [...pane.querySelectorAll('[data-mentions-toggle]')]
    assert.deepEqual(switches.map((el) => el.parentElement.getAttribute('data-tip')), hints)
    assert.deepEqual(switches.map((el) => el.getAttribute('title')), [null, null])
    assert.equal(all(pane, '[data-mentions-toggle]', 'role').join(), 'switch,switch')
  })
}
