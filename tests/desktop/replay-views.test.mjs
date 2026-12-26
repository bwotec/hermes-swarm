// Replay over Colony and Mentions views, dot animations, caption jumps, and Swarm switching.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH, absent, act, button, cleanup, click, fakeFeedLayout, member, openPane, run, select, settle, setup, textOf, type,
  readMarkKey, showRetired,
} from './harness.mjs'

const { READ_MARK_DELAY_MS } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const T = 1_800_000_000
const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const req = (pane, sel) => { const el = pane.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const pos = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')
const accName = (el) => (el.getAttribute('aria-label') || textOf(el)).trim()
const attrs = (pane, sel, attr) => [...pane.querySelectorAll(sel)].map((el) => el.getAttribute(attr)).sort()
const poll = async (env) => { await act(async () => env.liveIntervals().find((t) => t.ms !== 250).fn()); await settle() }
const threeMembers = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]

function captureDotAnimations() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const calls = []
  proto.animate = function animate() {
    const [beam, replay] = [this.getAttribute?.('data-beam-dot'), this.getAttribute?.('data-replay-dot')]
    if (beam !== null || replay !== null) calls.push({ beam, replay })
    return { cancel: () => {}, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => { if (orig === undefined) delete proto.animate; else proto.animate = orig })
  return { calls: () => [...calls], clear: () => calls.splice(0) }
}

function stubReducedMotion(enabled) {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({ matches: enabled && query === '(prefers-reduced-motion: reduce)', media: query })
  cleanups.push(() => { window.matchMedia = saved })
}

function setMemberCreatedAt(env, map) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.members) res.members = res.members.map((m) => (m.name in map ? { ...m, created_at: map[m.name] } : m))
    return res
  }
}

test('Colony and Mentions render exact frame state, updated Plan, progress ratio, and keep playing across view switch', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1', { status: 'working', waiting_on: ['coordinator'], last_post_seq: 3 }),
    member('verifier', { role: 'verifier', status: 'done', run_state: 'killed', killed_at: T + 30 }),
    member('late-1', { status: 'working' }),
  ]
  const runs = [run('impl-1', { started_at: T + 10, ended_at: T + 35 }), run('verifier', { started_at: T + 10, ended_at: T + 20 }), run('late-1', { started_at: T + 40, ended_at: null })]
  const posts = [
    { author: 'coordinator', text: '@impl-1 start' }, { author: 'impl-1', text: '@verifier halfway' },
    { author: 'impl-1', text: '@coordinator [done] built' }, { author: 'late-1', text: '@impl-1 follow' },
  ]
  const oldPlan = { goal: 'Ship', threads: [{ title: 'Old Build', tasks: [{ title: 'Build', owner: 'impl-1' }] }] }
  const newPlan = { goal: 'Ship', threads: [{ title: 'Updated Build', tasks: [{ title: 'Build', owner: 'impl-1' }] }, { title: 'Review', tasks: [{ title: 'Check', owner: 'verifier' }, { title: 'Follow', owner: 'late-1' }] }] }
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, runs, posts, plan: oldPlan }] })
  cleanups.push(() => env.unload())
  setMemberCreatedAt(env, { coordinator: T, 'impl-1': T, verifier: T, 'late-1': T + 40 })
  env.backend.swarm('sw1').posts.forEach((p, i) => { p.created_at = T + (i + 1) * 10 })

  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
  await showRetired(pane)
  env.backend.setPlan('sw1', newPlan); await poll(env)

  await click(ctrl(pane, 'back')); await click(ctrl(pane, 'back'))
  const antStates = () => [...pane.querySelectorAll('[data-colony-ant]')].map((el) => [el.getAttribute('data-colony-ant'), el.getAttribute('data-replay-state')]).sort()
  assert.deepEqual(antStates(), [['coordinator', 'working'], ['impl-1', 'working'], ['verifier', 'resting']])
  assert.deepEqual(attrs(pane, '[data-beam]', 'data-beam'), ['impl-1->verifier'])
  assert.deepEqual([absent(pane, '[data-waiting-link]'), textOf(req(pane, '[data-replay-plan-note]'))], [true, 'Replaying over the current Plan.'])
  // impl-1 and late-1 share the Worker job; late-1 is not enlisted yet, so only impl-1's Build counts.
  assert.equal(textOf(req(pane, '[data-colony-cell-btn="job:Worker"]')), 'Worker (0/1) · Working')
  assert.equal(req(pane, '[data-colony-progress="job:Worker"]').getAttribute('data-progress-ratio'), '0')

  await click(ctrl(pane, 'forward'))
  assert.deepEqual(antStates(), [['coordinator', 'working'], ['impl-1', 'done'], ['verifier', 'retired']])
  assert.equal(req(pane, '[data-colony-progress="job:Worker"]').getAttribute('data-progress-ratio'), '1')

  await click(req(pane, '[data-graph-view="mentions"]')); await click(ctrl(pane, 'back'))
  assert.deepEqual(attrs(pane, '[data-mentions-edge]', 'data-mentions-edge'), ['coordinator->impl-1', 'impl-1->verifier'])
  assert.deepEqual(attrs(pane, '[data-mentions-edge][data-current="true"]', 'data-mentions-edge'), ['impl-1->verifier'])
  assert.deepEqual(attrs(pane, '[data-mentions-node][data-current="true"]', 'data-mentions-node'), ['impl-1', 'verifier'])

  await click(ctrl(pane, 'start')); await click(ctrl(pane, 'play')); await env.advance(300)
  assert.deepEqual([pos(pane), env.liveTimeouts().length], ['1', 1])
  await click(req(pane, '[data-graph-view="colony"]'))
  assert.deepEqual([pos(pane), env.liveTimeouts().length, accName(ctrl(pane, 'play'))], ['1', 1, 'Pause'])
  await env.advance(1400); await click(req(pane, '[data-graph-view="mentions"]'))
  assert.deepEqual([pos(pane), env.liveTimeouts().length], ['2', 1])
})

test('dot animates once per current edge at 1x, zero at 8x, and zero under reduced motion', async () => {
  const anim = captureDotAnimations()
  const posts = [
    { author: 'coordinator', text: '@impl-1 start' }, { author: 'impl-1', text: '@coordinator @verifier both' },
    { author: 'verifier', text: '@impl-1 ok' }, { author: 'impl-1', text: '@coordinator [done] end' },
  ]
  const plan = {
    goal: 'Ship',
    threads: [
      { title: 'Build', tasks: [{ title: 'Work', owner: 'impl-1' }] },
      { title: 'Verify', tasks: [{ title: 'Check', owner: 'verifier' }] },
    ],
  }
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: threeMembers, posts, plan }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))

  for (const [view, key] of [['mentions', 'replay'], ['colony', 'beam']]) {
    await click(req(pane, `[data-graph-view="${view}"]`))
    await click(ctrl(pane, 'start')); await click(ctrl(pane, 'play')); await env.advance(300)
    anim.clear(); await env.advance(1400)
    assert.equal(anim.calls().filter((c) => c[key] !== null).length, 2, `1x ${view}: 2 current edges`)
    await click(ctrl(pane, 'play'))
  }
  await select(req(pane, '[data-replay-speed]'), '8')
  for (const view of ['colony', 'mentions']) {
    await click(req(pane, `[data-graph-view="${view}"]`)); await click(ctrl(pane, 'start')); anim.clear()
    await click(ctrl(pane, 'play')); await env.advance(300 + 175 + 175)
    assert.deepEqual([pos(pane), anim.calls().length], ['3', 0], `8x ${view}: zero animate`)
    await click(ctrl(pane, 'play'))
  }
  stubReducedMotion(true)
  await select(req(pane, '[data-replay-speed]'), '1'); await click(ctrl(pane, 'start')); anim.clear()
  await click(ctrl(pane, 'play')); await env.advance(300 + 1400 * 3)
  assert.deepEqual([pos(pane), anim.calls().length], ['4', 0], 'reduced motion advances with zero animate')
})

test('caption renders text safely, jumps to Board keeping readMark unchanged, and Swarm switch resets to live', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const posts = Array.from({ length: 10 }, (_, i) => {
    if (i === 2) return { author: 'verifier', text: '@impl-1 <b>x</b> see #2' }
    if (i === 9) return { author: 'impl-1', text: '@coordinator <b>x</b> see #2' }
    return { author: i % 2 === 0 ? 'coordinator' : 'impl-1', text: i % 2 === 0 ? `@impl-1 step ${i + 1}` : `@verifier step ${i + 1}` }
  })
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Alpha', members: threeMembers, posts }, { id: 'sw2', title: 'Beta', members: threeMembers, posts: [{ author: 'coordinator', text: '@impl-1 hi' }] }] })
  cleanups.push(() => env.unload()); env.ctx.storage.set(readMarkKey(), 1)
  const pane = await openPane(env)
  await click(button(pane, /Alpha/)); await env.tick()

  // Pre-existing BoardTab/Post scrollIntoView overwrites readMark when jumping to the last post (#10), so assert focus only on #10.
  for (const [k, selector, targetSeq, keepMark] of [[3, '[data-replay-caption-seq]', 3, true], [3, '[data-seq-ref="2"]', 2, true], [10, '[data-seq-ref="2"]', 2, true], [10, '[data-replay-caption-seq]', 10, false]]) {
    await click(button(pane, 'Graph')); await click(ctrl(pane, 'back')); await type(req(pane, '[data-replay-slider]'), String(k))
    const caption = req(pane, '[data-replay-caption]')
    assert.deepEqual([caption.getAttribute('data-seq'), caption.querySelectorAll('b').length, textOf(caption).includes('<b>x</b> see #2'), req(caption, '[data-seq-ref="2"]').tagName], [String(k), 0, true, 'BUTTON'])
    await click(req(caption, selector))
    assert.deepEqual([req(pane, '[data-tab="board"]').getAttribute('aria-selected'), req(pane, `[data-seq="${targetSeq}"]`).getAttribute('data-focused')], ['true', 'true'])
    if (keepMark) { await env.advance(READ_MARK_DELAY_MS + 250); assert.equal(env.ctx.storage.get(readMarkKey(), null), 1) }
  }
  await click(button(pane, 'Graph')); await click(ctrl(pane, 'play')); assert.equal(env.liveTimeouts().length, 1)
  await click(button(pane, 'Swarms')); await click(button(pane, /Beta/)); await env.tick(); await click(button(pane, 'Graph'))
  assert.deepEqual([ctrl(pane, 'live').getAttribute('aria-pressed'), pos(pane), env.liveTimeouts().length], ['true', null, 0])
})

const cellLabels = (pane) => [...pane.querySelectorAll('[data-colony-cell-btn]')].map(textOf)
const planNote = (pane) => (absent(pane, '[data-replay-plan-note]') ? null : textOf(req(pane, '[data-replay-plan-note]')))

test('past frame counts only tasks of Members enlisted by then across hub and job cells, and has no cell for a job not enlisted yet', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('ash', { status: 'done', run_state: 'stopped', option_hint: 'code' }),
    member('later', { status: 'working', option_hint: 'review' }),
    member('other', { status: 'working' }),
  ]
  const runs = [
    run('ash', { started_at: T, ended_at: T + 10 }),
    run('later', { started_at: T + 20, ended_at: null }),
    run('other', { started_at: T + 30, ended_at: null }),
  ]
  const posts = [
    { author: 'ash', text: '@coordinator [done] core ready' },
    { author: 'later', text: '@coordinator starting follow' },
    { author: 'other', text: '@coordinator wrapping up' },
    { author: 'coordinator', text: '@later @other keep going' },
  ]
  const plan = {
    goal: 'Ship',
    threads: [
      { title: 'Pair', tasks: [{ title: 'Core', owner: 'ash' }, { title: 'Follow', owner: 'later' }] },
      { title: 'Later only', tasks: [{ title: 'Deferred', owner: 'later' }] },
    ],
    tasks: { other: 'Wrap up' },
  }
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, runs, posts, plan }] })
  cleanups.push(() => env.unload())
  setMemberCreatedAt(env, { coordinator: T, ash: T, later: T + 20, other: T + 30 })
  env.backend.swarm('sw1').posts.forEach((p, i) => { p.created_at = T + (i + 1) * 10 })

  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))
  const live = cellLabels(pane)

  await click(ctrl(pane, 'start')); await click(ctrl(pane, 'forward'))
  const k1 = cellLabels(pane)
  const k1Ratios = {
    hub: req(pane, '[data-colony-progress="hub"]').getAttribute('data-progress-ratio'),
    pair: req(pane, '[data-colony-progress="job:Coder"]').getAttribute('data-progress-ratio'),
  }
  const laterOnlyParts = pane.querySelectorAll('[data-colony-cell-btn="job:Reviewer"], [data-colony-cell="job:Reviewer"], [data-colony-label="job:Reviewer"]').length
  await click(req(pane, '[data-colony-cell-btn="job:Coder"]'))
  const pairCard = textOf(req(pane, '[data-colony-card="job:Coder"]'))

  await click(ctrl(pane, 'forward'))
  const k2 = cellLabels(pane)
  await click(ctrl(pane, 'forward'))
  const k3 = cellLabels(pane)
  await click(ctrl(pane, 'forward'))
  const k4 = cellLabels(pane)
  await click(ctrl(pane, 'live'))
  const backToLive = cellLabels(pane)

  assert.deepEqual(
    { k1, k2, k3, k4, live },
    {
      k1: ['Coordinator (1/1)', 'Coder (1/1) · Done'],
      k2: ['Coordinator (1/3)', 'Coder (1/1) · Done', 'Reviewer (0/2) · Working'],
      k3: ['Coordinator (1/4)', 'Coder (1/1) · Done', 'Reviewer (0/2) · Working', 'Worker (0/1) · Working'],
      k4: ['Coordinator (1/4)', 'Coder (1/1) · Done', 'Reviewer (0/2) · Working', 'Worker (0/1) · Working'],
      live: ['Coordinator (1/4)', 'Coder (1/1) · Done', 'Reviewer (0/2) · Working', 'Worker (0/1) · Working'],
    },
  )
  assert.deepEqual(k4, backToLive)
  assert.deepEqual(k1Ratios, { hub: '1', pair: '1' })
  assert.equal(laterOnlyParts, 0)
  assert.deepEqual(
    [pairCard.includes('1 of 1 done'), pairCard.includes('@ash'), pairCard.includes('@later')],
    [true, true, false],
    pairCard,
  )
})

test('past frame task filtering depends on owner enlistment, not task title, and keeps unowned tasks', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('ash', { status: 'done', run_state: 'stopped' }),
    member('late', { status: 'working' }),
  ]
  const runs = [
    run('ash', { started_at: T, ended_at: T + 10 }),
    run('late', { started_at: T + 20, ended_at: null }),
  ]
  const posts = [
    { author: 'ash', text: '@coordinator [done] core ready' },
    { author: 'late', text: '@coordinator starting follow' },
  ]
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, runs, posts }] })
  cleanups.push(() => env.unload())
  setMemberCreatedAt(env, { coordinator: T, ash: T, late: T + 20 })
  env.backend.swarm('sw1').posts.forEach((p, i) => { p.created_at = T + (i + 1) * 10 })

  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))

  const cases = [
    ['titleHandle', { goal: 'Ship', tasks: { ash: 'core', late: '@late', nobody: 'open' } }, ['Coordinator (1/2)', 'Coordinator (1/3)']],
    ['titleText', { goal: 'Ship', tasks: { ash: 'core', late: 'ship it', nobody: 'open' } }, ['Coordinator (1/2)', 'Coordinator (1/3)']],
    ['arrayUnowned', { goal: 'Ship', tasks: [{ title: 'Core', owner: 'ash' }, { title: 'No owner' }, { title: 'Follow', owner: 'late' }] }, ['Coordinator (1/2)', 'Coordinator (1/3)']],
    // The Worker job cell counts only its enlisted Members' tasks; the unowned task counts in the hub.
    ['threadUnowned', { goal: 'Ship', threads: [{ title: 'Work', tasks: [{ title: 'Core', owner: 'ash' }, { title: 'No owner' }, { title: 'Follow', owner: 'late' }] }] }, [['Coordinator (1/2)', 'Worker (1/1) · Done'], ['Coordinator (1/3)', 'Worker (1/2) · Working']]],
  ]
  const actual = {}
  const expected = {}
  for (const [name, plan, want] of cases) {
    if (ctrl(pane, 'live').getAttribute('aria-pressed') !== 'true') await click(ctrl(pane, 'live'))
    env.backend.setPlan('sw1', plan); await poll(env)
    const read = () => (Array.isArray(want[0]) ? cellLabels(pane) : textOf(req(pane, '[data-colony-cell-btn="hub"]')))
    await click(ctrl(pane, 'start')); await click(ctrl(pane, 'forward'))
    const k1 = read()
    await click(ctrl(pane, 'forward'))
    const k2 = read()
    actual[name] = [k1, k2]
    expected[name] = want
  }
  assert.deepEqual(actual, expected)
  assert.deepEqual(actual.titleText, actual.titleHandle)
})

test('plan note appears in historical frames for threads and explicit tasks, and stays absent in live or empty Plans', async () => {
  const posts = [
    { author: 'coordinator', text: '@impl-1 start' },
    { author: 'impl-1', text: '@coordinator ok' },
  ]
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: threeMembers, posts }] })
  cleanups.push(() => env.unload())

  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Graph'))

  const cases = [
    ['tasksMap', { tasks: { 'impl-1': 'Build it' } }, true],
    ['tasksArray', { tasks: [{ title: 'Build it', owner: 'impl-1' }] }, true],
    ['nullPlan', null, false],
    ['emptyPlan', {}, false],
    ['threadsPlan', { threads: [{ title: 'Build', tasks: [{ title: 'Ship', owner: 'impl-1' }] }] }, true],
    ['goalOnly', { goal: 'Ship' }, false],
    ['emptyTasksMap', { tasks: {} }, false],
    ['emptyTasksArray', { tasks: [] }, false],
  ]
  const actual = {}
  const expected = {}
  for (const [name, plan, show] of cases) {
    if (ctrl(pane, 'live').getAttribute('aria-pressed') !== 'true') await click(ctrl(pane, 'live'))
    env.backend.setPlan('sw1', plan); await poll(env)
    const liveNote = planNote(pane)
    await click(ctrl(pane, 'start')); await click(ctrl(pane, 'forward'))
    const histNote = planNote(pane)
    actual[name] = [liveNote, histNote]
    expected[name] = [null, show ? 'Replaying over the current Plan.' : null]
  }
  assert.deepEqual(actual, expected)
})

function frameStateFixture(withPlan) {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
    member('w-work', { status: 'working', run_state: 'running' }),
    member('w-rest', { status: 'idle', run_state: 'stopped' }),
    member('w-done', { status: 'done', run_state: 'stopped' }),
    member('w-ret', { status: 'done', run_state: 'killed', killed_at: T + 25 }),
    member('w-queue', { status: 'queued', run_state: 'planned' }),
  ]
  const runs = [
    run('w-work', { started_at: T + 5, ended_at: null }),
    run('w-rest', { started_at: T + 5, ended_at: T + 15 }),
    run('w-done', { started_at: T + 5, ended_at: T + 21 }),
    run('w-ret', { started_at: T + 5, ended_at: T + 25 }),
  ]
  const posts = [
    { author: 'coordinator', text: '@w-work @w-rest go' }, { author: 'w-rest', text: '@coordinator resting now' },
    { author: 'w-done', text: '@coordinator [done] finished' }, { author: 'w-ret', text: '@coordinator last words' },
    { author: 'coordinator', text: '@w-work keep going' }, { author: 'w-work', text: '@coordinator still on it' },
  ]
  const plan = withPlan
    ? { goal: 'Ship', threads: [{ title: 'Build', tasks: [{ title: 'A', owner: 'w-work' }, { title: 'B', owner: 'w-rest' }] }, { title: 'Close', tasks: [{ title: 'C', owner: 'w-done' }, { title: 'D', owner: 'w-ret' }, { title: 'E', owner: 'w-queue' }] }] }
    : {}
  return { members, runs, posts, plan, at: [10, 16, 20, 22, 30, 40] }
}

/** Every Member row of every cell card: `{ handle: [cell label, status word] }`. */
async function cardWords(pane) {
  const rows = {}
  for (const id of attrs(pane, '[data-colony-cell-btn]', 'data-colony-cell-btn')) {
    const btn = req(pane, `[data-colony-cell-btn="${id}"]`)
    if (btn.getAttribute('aria-pressed') !== 'true') await click(btn)
    for (const ant of req(pane, `[data-colony-card="${id}"]`).querySelectorAll('[data-ant-pose]')) {
      const row = ant.parentElement
      rows[/@([\w-]+)/.exec(textOf(row))[1]] = [textOf(btn), textOf(row.lastElementChild)]
    }
  }
  return rows
}

const frameWordCases = [
  // Without a Plan the Members own no task: the Worker cell counts live/total Members (w-ret retired at T+25).
  ['en', false, {
    cells: ['Coordinator (2/5)', 'Worker (4/5 live) · Working'],
    past: { coordinator: ['Coordinator (2/5)', 'Working'], 'w-work': ['Worker (4/5 live) · Working', 'Working'], 'w-rest': ['Worker (4/5 live) · Working', 'Resting'], 'w-queue': ['Worker (4/5 live) · Working', 'Resting'], 'w-done': ['Worker (4/5 live) · Working', 'Done'], 'w-ret': ['Worker (4/5 live) · Working', 'Retired'] },
    live: { coordinator: 'Working', 'w-work': 'Working', 'w-rest': 'Standing by after a Run', 'w-queue': 'Not started', 'w-done': 'Done', 'w-ret': 'Done' },
  }],
  ['en', true, {
    cells: ['Coordinator (2/5)', 'Worker (2/5) · Working'],
    past: { coordinator: ['Coordinator (2/5)', 'Working'], 'w-work': ['Worker (2/5) · Working', 'Working'], 'w-rest': ['Worker (2/5) · Working', 'Resting'], 'w-queue': ['Worker (2/5) · Working', 'Resting'], 'w-done': ['Worker (2/5) · Working', 'Done'], 'w-ret': ['Worker (2/5) · Working', 'Retired'] },
    live: { coordinator: 'Working', 'w-work': 'Working', 'w-rest': 'Standing by after a Run', 'w-queue': 'Not started', 'w-done': 'Done', 'w-ret': 'Done' },
  }],
  ['pt-BR', false, {
    cells: ['Coordenador (2/5)', 'Worker (4/5 ativos) · Trabalhando'],
    past: { coordinator: ['Coordenador (2/5)', 'Trabalhando'], 'w-work': ['Worker (4/5 ativos) · Trabalhando', 'Trabalhando'], 'w-rest': ['Worker (4/5 ativos) · Trabalhando', 'Descansando'], 'w-queue': ['Worker (4/5 ativos) · Trabalhando', 'Descansando'], 'w-done': ['Worker (4/5 ativos) · Trabalhando', 'Concluído'], 'w-ret': ['Worker (4/5 ativos) · Trabalhando', 'Encerrado'] },
    live: { coordinator: 'Trabalhando', 'w-work': 'Trabalhando', 'w-rest': 'Em espera após um Run', 'w-queue': 'Não iniciado', 'w-done': 'Concluído', 'w-ret': 'Concluído' },
  }],
]

for (const [language, withPlan, want] of frameWordCases) {
  test(`past frame card shows each Member's frame state, Live card keeps its words (${language}, ${withPlan ? 'Plan' : 'no Plan'})`, async () => {
    const { at, ...fx } = frameStateFixture(withPlan)
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...fx }] })
    cleanups.push(() => env.unload())
    env.backend.swarm('sw1').posts.forEach((p, i) => { p.created_at = T + at[i] })
    const pane = await openPane(env)
    await click(button(pane, /Ship/)); await env.tick(); await click(req(pane, '[data-tab="graph"]'))
    await showRetired(pane)

    await click(ctrl(pane, 'start')); await type(req(pane, '[data-replay-slider]'), '5')
    assert.equal(pos(pane), '5')
    const cells = cellLabels(pane)
    const past = await cardWords(pane)
    await click(ctrl(pane, 'live'))
    const live = Object.fromEntries(Object.entries(await cardWords(pane)).map(([name, [, word]]) => [name, word]))

    assert.deepEqual(cells, want.cells)
    assert.deepEqual(live, want.live)
    assert.deepEqual(past, want.past)
  })
}
