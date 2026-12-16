// Mentions view switch, toggles, badges/legend, text alternative, node clicks, and i18n.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, button, cleanup, click, hasButton, member, openPane, settle, setup, textOf } from './harness.mjs'

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const T = 1_800_000_000
const cleanups = []
async function resetAll() {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
}
afterEach(resetAll)
const requireEl = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const nodeNames = (pane) => [...pane.querySelectorAll('[data-mentions-node]')].map((el) => el.getAttribute('data-mentions-node')).sort()
const edgeKeys = (pane) => [...pane.querySelectorAll('[data-mentions-edge]')].map((el) => el.getAttribute('data-mentions-edge')).sort()
const pulseKeys = (pane) => [...pane.querySelectorAll('[data-mentions-pulse]')].map((el) => el.getAttribute('data-mentions-pulse')).sort()
const poll = async (env) => { await act(async () => { await env.liveIntervals().find((t) => t.ms !== 250).fn() }); await settle() }

function edgeCount(pane, from, to) {
  const el = pane.querySelector(`[data-mentions-count="${from}->${to}"]`)
  if (el) return Number(textOf(el))
  const m = new RegExp(`@${from} to @${to}: (\\d+)`).exec(textOf(requireEl(pane, '[data-mentions-alt]')))
  return m ? Number(m[1]) : 0
}

function visibleGraphText(pane) {
  const parts = []
  const walk = (node) => {
    if (node.nodeType === 3) { parts.push(node.nodeValue ?? ''); return }
    if (node.nodeType !== 1 || node.hasAttribute('data-mentions-alt')) return
    for (const child of node.childNodes) walk(child)
  }
  walk(requireEl(pane, '[data-graph-tab]'))
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function capturePulseAnimations() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const calls = []
  proto.animate = function animate(_frames, options) {
    const key = this.getAttribute?.('data-mentions-pulse') ?? null
    const replayKey = this.getAttribute?.('data-replay-dot') ?? null
    const iterations = typeof options === 'number' ? 1 : (options?.iterations ?? 1)
    if (key !== null || replayKey !== null) calls.push({ key, replayKey, iterations })
    return { cancel: () => {}, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => { if (orig === undefined) delete proto.animate; else proto.animate = orig })
  return { calls: () => [...calls], clear: () => calls.splice(0) }
}

function trackResizeObservers() {
  const [origRO, origWinRO] = [globalThis.ResizeObserver, window.ResizeObserver]
  const observers = []
  class TrackingRO {
    constructor() { this.disconnected = false; observers.push(this) }
    observe() {}
    unobserve() {}
    disconnect() { this.disconnected = true }
  }
  globalThis.ResizeObserver = window.ResizeObserver = TrackingRO
  cleanups.push(() => {
    if (origRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = origRO
    if (origWinRO === undefined) delete window.ResizeObserver; else window.ResizeObserver = origWinRO
  })
  return { liveCount: () => observers.filter((o) => !o.disconnected).length }
}

async function openSwarmGraph(swarmSpec, language = 'en', { postTimes } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...swarmSpec }] })
  cleanups.push(() => env.unload())
  if (Array.isArray(postTimes)) {
    env.backend.swarm('sw1').posts.forEach((p, i) => { if (postTimes[i] != null) p.created_at = postTimes[i] })
  }
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, language === 'pt-BR' ? 'Grafo' : 'Graph'))
  return { env, pane }
}

async function openMentionsView(swarmSpec, language = 'en', opts) {
  const res = await openSwarmGraph(swarmSpec, language, opts)
  await click(requireEl(res.pane, '[data-graph-view="mentions"]'))
  return res
}

test('A4: view switch defaults to Colony outside summary, keeps 1 live ResizeObserver, toggles switches, badges, legend, and alt text', async () => {
  const ro = trackResizeObservers()
  const members = [
    member('coordinator', { role: 'coordinator' }), member('impl-1'), member('silent-1'),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_050 }),
  ]
  const posts = [
    { author: 'coordinator', text: '@impl-1 start' },
    { author: 'coordinator', text: '@all first sync' },
    { author: 'coordinator', text: '@all second sync' },
    { author: 'impl-1', text: 'plain update mentioning @silent-1 only in text', mentions: [], mention_all: false },
    { author: 'old-1', text: '@coordinator wrapped' },
  ]
  const { pane } = await openSwarmGraph({ members, posts })

  assert.equal(absent(requireEl(pane, '[data-graph-summary]'), '[data-graph-view]'), true)
  const colonyBtn = requireEl(pane, '[data-graph-view="colony"]')
  const mentionsBtn = requireEl(pane, '[data-graph-view="mentions"]')
  assert.deepEqual([colonyBtn.getAttribute('aria-pressed'), mentionsBtn.getAttribute('aria-pressed')], ['true', 'false'])
  assert.deepEqual([absent(pane, '[data-colony-map]'), absent(pane, '[data-mentions-graph]'), ro.liveCount()], [false, true, 1])

  await click(mentionsBtn)
  assert.deepEqual([colonyBtn.getAttribute('aria-pressed'), mentionsBtn.getAttribute('aria-pressed')], ['false', 'true'])
  assert.deepEqual([absent(pane, '[data-colony-map]'), absent(pane, '[data-mentions-graph]'), ro.liveCount()], [true, false, 1])

  const implNode = requireEl(pane, '[data-mentions-node="impl-1"]')
  assert.deepEqual([implNode.tagName, implNode.getAttribute('aria-label'), textOf(implNode)], ['BUTTON', '@impl-1', 'impl-1'])
  assert.equal(requireEl(implNode, '[data-ant]').getAttribute('data-ant-pose'), 'still')
  assert.equal(requireEl(requireEl(pane, '[data-mentions-node="old-1"]'), '[data-ant]').getAttribute('data-ant-pose'), 'retired')
  const leadNode = requireEl(pane, '[data-mentions-node="coordinator"]')
  assert.deepEqual([leadNode.getAttribute('aria-label'), textOf(leadNode)], ['@coordinator', 'coordinator'])
  assert.match(textOf(requireEl(pane, '[data-mentions-graph]')), /@all\s*2/)

  const graphText = textOf(requireEl(pane, '[data-graph-tab]'))
  for (const pat of [/@mention/, /via @all/, /posted without a Mention/i, /posts to everyone/i]) assert.match(graphText, pat)

  const hideSwitch = button(pane, /Hide inactive/)
  const expandSwitch = button(pane, /Expand @all/)
  assert.deepEqual([hideSwitch.getAttribute('role'), hideSwitch.getAttribute('aria-checked')], ['switch', 'false'])
  assert.deepEqual([expandSwitch.getAttribute('role'), expandSwitch.getAttribute('aria-checked')], ['switch', 'false'])
  assert.equal(absent(pane, '[data-mentions-edge="coordinator->silent-1"]'), true)

  await click(expandSwitch)
  assert.equal(expandSwitch.getAttribute('aria-checked'), 'true')
  const dashedEdge = requireEl(pane, '[data-mentions-edge="coordinator->silent-1"]')
  assert.ok((dashedEdge.getAttribute('stroke-dasharray') ?? '').trim().length > 0, 'expanded @all edge is dashed')
  const altText = textOf(requireEl(pane, '[data-mentions-alt]'))
  for (const pat of [/coordinator.*impl-1/i, /\b1\b/, /\b2\b/, /@all/i]) assert.match(altText, pat)
  await click(expandSwitch)
  assert.deepEqual([expandSwitch.getAttribute('aria-checked'), absent(pane, '[data-mentions-edge="coordinator->silent-1"]')], ['false', true])

  const implPosBefore = `${implNode.style.left},${implNode.style.top}`
  await click(hideSwitch)
  assert.equal(hideSwitch.getAttribute('aria-checked'), 'true')
  assert.deepEqual(
    [absent(pane, '[data-mentions-node="old-1"]'), absent(pane, '[data-mentions-node="silent-1"]'), absent(pane, '[data-mentions-node="impl-1"]')],
    [true, true, false],
  )
  const implAfter = requireEl(pane, '[data-mentions-node="impl-1"]')
  assert.equal(`${implAfter.style.left},${implAfter.style.top}`, implPosBefore, 'hiding inactive moves no remaining node')

  await click(button(pane, 'Overview'))
  await click(button(pane, 'Graph'))
  assert.equal(requireEl(pane, '[data-graph-view="colony"]').getAttribute('aria-pressed'), 'true')
})

test('A6: clicking worker or retired node focuses Members row control; Lead opens session or falls back to Members', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }), member('impl-1'),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_050 }),
  ]
  const posts = [{ author: 'coordinator', text: '@impl-1 go' }, { author: 'old-1', text: '@coordinator done' }]
  const { env, pane } = await openSwarmGraph({ members, posts })
  const openMentions = async () => {
    await click(button(pane, 'Graph'))
    await click(requireEl(pane, '[data-graph-view="mentions"]'))
  }
  await click(requireEl(pane, '[data-graph-view="mentions"]'))

  for (const name of ['impl-1', 'old-1']) {
    const node = requireEl(pane, `[data-mentions-node="${name}"]`)
    await act(async () => { node.focus() })
    await click(node)
    const row = requireEl(pane, `[data-member-row="${name}"]`)
    assert.equal(document.activeElement === requireEl(row, '[data-member-control]'), true, `${name} focuses first control`)
    await openMentions()
  }

  await click(requireEl(pane, '[data-mentions-node="coordinator"]'))
  assert.deepEqual(env.fake.openedSessions.map((s) => s.sessionId), ['lead-session'])
  assert.equal(absent(pane, '[data-mentions-graph]'), false)

  env.backend.swarm('sw1').leadSessionId = null
  env.backend.swarm('sw1').rev += 1
  await env.tick()
  const leadNode = requireEl(pane, '[data-mentions-node="coordinator"]')
  await act(async () => { leadNode.focus() })
  await click(leadNode)
  const leadRow = requireEl(pane, '[data-member-row="coordinator"]')
  assert.equal(document.activeElement === requireEl(leadRow, '[data-member-control]'), true)
  assert.equal(env.fake.openedSessions.length, 1)
})

test('A8: Mentions catalog keys match between en and pt-BR and pt-BR labels render', async () => {
  const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
  const enKeys = Object.keys(MESSAGES.en).sort()
  assert.deepEqual(Object.keys(MESSAGES['pt-BR']).sort(), enKeys)
  const mentionsKeys = enKeys.filter((k) => k.startsWith('mentions.'))
  assert.ok(mentionsKeys.length >= 5, `expected mentions.* keys, got ${mentionsKeys.length}`)
  for (const key of mentionsKeys) {
    assert.ok(MESSAGES.en[key].trim() && MESSAGES['pt-BR'][key].trim(), key)
    assert.deepEqual(placeholders(MESSAGES['pt-BR'][key]), placeholders(MESSAGES.en[key]), key)
  }

  const { pane } = await openSwarmGraph({ members: [member('coordinator', { role: 'coordinator' }), member('impl-1')] }, 'pt-BR')
  assert.equal(textOf(requireEl(pane, '[data-graph-view="colony"]')), 'Formigueiro')
  assert.equal(textOf(requireEl(pane, '[data-graph-view="mentions"]')), 'Menções')
  await click(requireEl(pane, '[data-graph-view="mentions"]'))
  assert.equal(button(pane, /Ocultar inativos/).getAttribute('role'), 'switch')
  assert.equal(button(pane, /Expandir @all/).getAttribute('role'), 'switch')
  const ptText = textOf(requireEl(pane, '[data-graph-tab]'))
  for (const pat of [/@menção, espessura = quantidade/, /via @all/, /postou sem menção/, /posts para todos/]) assert.match(ptText, pat)
})

test('Hide inactive keeps directly-mentioned non-posting Member with its arrow and hides @all-only and retired Members', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('briefed-1', { role: 'verifier' }),
    member('all-only-1'),
    member('retired-poster', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
    member('retired-target', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
  ]
  const posts = [
    { author: 'coordinator', text: '@briefed-1 inspect this' },
    { author: 'coordinator', text: '@all status sync' },
    { author: 'retired-poster', text: '@coordinator wrapped up' },
    { author: 'coordinator', text: '@retired-poster @retired-target ack' },
  ]
  const { pane } = await openMentionsView({ members, posts })

  await click(requireEl(pane, '[data-mentions-toggle="hide-inactive"]'))
  assert.deepEqual(nodeNames(pane), ['briefed-1', 'coordinator'])
  assert.deepEqual(edgeKeys(pane), ['coordinator->briefed-1'])
  assert.equal(edgeCount(pane, 'coordinator', 'briefed-1'), 1)
  const altDirect = textOf(requireEl(pane, '[data-mentions-alt]'))
  assert.match(altDirect, /@coordinator to @briefed-1: 1 direct/)
  for (const hidden of ['all-only-1', 'retired-poster', 'retired-target']) {
    assert.equal(altDirect.includes(hidden), false, `alt text hides ${hidden}`)
  }

  await click(requireEl(pane, '[data-mentions-toggle="expand-all"]'))
  assert.deepEqual(nodeNames(pane), ['briefed-1', 'coordinator'])
  assert.deepEqual(edgeKeys(pane), ['coordinator->briefed-1'])
  assert.equal(edgeCount(pane, 'coordinator', 'briefed-1'), 2)
  assert.equal((requireEl(pane, '[data-mentions-edge="coordinator->briefed-1"]').getAttribute('stroke-dasharray') ?? '').trim(), '')
  const altExpanded = textOf(requireEl(pane, '[data-mentions-alt]'))
  for (const hidden of ['all-only-1', 'retired-poster', 'retired-target']) {
    assert.equal(altExpanded.includes(hidden), false, `expanded alt text hides ${hidden}`)
  }
})

test('Replay Hide inactive keeps directly-mentioned non-posting Member across later frames and hides @all-only and retired Members', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('briefed-1', { role: 'verifier' }),
    member('impl-1'),
    member('all-only-1'),
    member('retired-1', { status: 'done', run_state: 'killed', killed_at: T + 25 }),
  ]
  const posts = [
    { author: 'coordinator', text: '@briefed-1 check build' },
    { author: 'retired-1', text: '@coordinator last report' },
    { author: 'coordinator', text: '@all sync wave' },
    { author: 'coordinator', text: '@impl-1 start next' },
  ]
  const { pane } = await openMentionsView({ members, posts }, 'en', {
    postTimes: [T + 10, T + 20, T + 30, T + 40],
  })

  await click(requireEl(pane, '[data-mentions-toggle="hide-inactive"]'))
  await click(requireEl(pane, '[data-replay-control="start"]'))

  await click(requireEl(pane, '[data-replay-control="forward"]'))
  assert.deepEqual(nodeNames(pane), ['briefed-1', 'coordinator'], 'k=1 shows directly-mentioned verifier')
  assert.deepEqual(edgeKeys(pane), ['coordinator->briefed-1'], 'k=1 shows direct arrow')

  await click(requireEl(pane, '[data-replay-control="forward"]'))
  assert.deepEqual(nodeNames(pane), ['briefed-1', 'coordinator', 'retired-1'], 'k=2 keeps briefed-1 while retired-1 is not yet retired')
  assert.deepEqual(edgeKeys(pane), ['coordinator->briefed-1', 'retired-1->coordinator'], 'k=2 keeps earlier direct arrow')

  await click(requireEl(pane, '[data-replay-control="forward"]'))
  assert.deepEqual(nodeNames(pane), ['briefed-1', 'coordinator'], 'k=3 hides @all-only member and retired-1')
  assert.deepEqual(edgeKeys(pane), ['coordinator->briefed-1'], 'k=3 keeps briefed-1 arrow only')

  await click(requireEl(pane, '[data-replay-control="forward"]'))
  assert.deepEqual(nodeNames(pane), ['briefed-1', 'coordinator', 'impl-1'], 'k=4 keeps briefed-1 across later frames')
  assert.deepEqual(edgeKeys(pane), ['coordinator->briefed-1', 'coordinator->impl-1'], 'k=4 keeps both direct arrows')

  await click(requireEl(pane, '[data-replay-control="start"]'))
  assert.deepEqual(nodeNames(pane), ['coordinator'], 'k=0 keeps Lead anchor')
  assert.deepEqual(edgeKeys(pane), [], 'k=0 has no edges')
})

test('when Hide inactive hides all Mentions, visible caption and alt list say so and Show inactive turns Hide inactive off', async () => {
  const cases = [
    {
      label: 'mentions only between retired Members',
      members: [
        member('coordinator', { role: 'coordinator' }),
        member('old-1', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
        member('old-2', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
      ],
      posts: [{ author: 'old-1', text: '@old-2 handoff' }],
      expectedEdges: ['old-1->old-2'],
      expectedBroadcast: null,
    },
    {
      label: 'direct Mention from active Lead to retired Member',
      members: [
        member('coordinator', { role: 'coordinator' }),
        member('old-1', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
      ],
      posts: [{ author: 'coordinator', text: '@old-1 wrap up' }],
      expectedEdges: ['coordinator->old-1'],
      expectedBroadcast: null,
    },
    {
      label: '@all broadcast only from retired Member',
      members: [
        member('coordinator', { role: 'coordinator' }),
        member('old-1', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
      ],
      posts: [{ author: 'old-1', text: '@all sync' }],
      expectedEdges: [],
      expectedBroadcast: 'old-1',
    },
  ]

  for (const spec of cases) {
    const { pane } = await openMentionsView({ members: spec.members, posts: spec.posts })
    assert.equal(hasButton(pane, 'Show inactive'), false, `${spec.label}: no Show inactive before hiding`)
    assert.equal(visibleGraphText(pane).includes('All Mentions are hidden by Hide inactive.'), false, `${spec.label}: no hidden caption before hiding`)

    const hideSwitch = requireEl(pane, '[data-mentions-toggle="hide-inactive"]')
    await click(hideSwitch)
    assert.deepEqual(edgeKeys(pane), [], `${spec.label}: all edges hidden`)

    const visibleText = visibleGraphText(pane)
    const altText = textOf(requireEl(pane, '[data-mentions-alt]'))
    assert.equal(visibleText.includes('All Mentions are hidden by Hide inactive.'), true, `${spec.label}: visible caption explains hidden Mentions`)
    assert.equal(visibleText.includes('No Mentions yet.'), false, `${spec.label}: visible caption does not say No Mentions yet`)
    assert.equal(altText.includes('All Mentions are hidden by Hide inactive.'), true, `${spec.label}: alt list explains hidden Mentions`)
    assert.equal(altText.includes('No Mentions yet.'), false, `${spec.label}: alt list does not say No Mentions yet`)
    assert.equal(hasButton(pane, 'Show inactive'), true, `${spec.label}: Show inactive button offered`)
    const showBtn = button(pane, 'Show inactive')
    assert.equal(showBtn.closest('[data-mentions-alt]') === null, true, `${spec.label}: Show inactive button is outside srOnly alt list`)
    assert.equal(requireEl(pane, '[data-mentions-alt]').querySelectorAll('button').length, 0, `${spec.label}: no duplicate button in srOnly alt list`)
    assert.deepEqual(nodeNames(pane), ['coordinator'], `${spec.label}: Lead stays visible`)

    await click(showBtn)
    assert.equal(hideSwitch.getAttribute('aria-checked'), 'false', `${spec.label}: Show inactive turns Hide inactive off`)
    assert.deepEqual(edgeKeys(pane), spec.expectedEdges, `${spec.label}: edges restored`)
    if (spec.expectedBroadcast) {
      assert.equal(absent(pane, `[data-mentions-broadcast="${spec.expectedBroadcast}"]`), false, `${spec.label}: broadcast badge restored`)
    }
    assert.equal(hasButton(pane, 'Show inactive'), false, `${spec.label}: Show inactive disappears once off`)
    assert.equal(visibleGraphText(pane).includes('All Mentions are hidden by Hide inactive.'), false, `${spec.label}: hidden caption disappears once off`)
    await resetAll()
  }
})

test('Swarm with zero posts or unmentioned-only posts keeps Lead anchor under Hide inactive and still says No Mentions yet', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1'),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
  ]

  const { pane: emptyPane } = await openMentionsView({ members, posts: [] })
  assert.equal(textOf(requireEl(emptyPane, '[data-mentions-alt]')), 'No Mentions yet.')
  assert.equal(hasButton(emptyPane, 'Show inactive'), false)
  assert.equal(visibleGraphText(emptyPane).includes('All Mentions are hidden by Hide inactive.'), false)

  await click(requireEl(emptyPane, '[data-mentions-toggle="hide-inactive"]'))
  assert.deepEqual(nodeNames(emptyPane), ['coordinator'], 'zero posts with Hide inactive keeps Lead anchor')
  assert.equal(textOf(requireEl(emptyPane, '[data-mentions-alt]')), 'No Mentions yet.')
  assert.equal(hasButton(emptyPane, 'Show inactive'), false)
  assert.equal(visibleGraphText(emptyPane).includes('All Mentions are hidden by Hide inactive.'), false)
  await resetAll()

  const { pane: unmentionedPane } = await openMentionsView({
    members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
    posts: [{ author: 'coordinator', text: 'working quietly', mentions: [], mention_all: false }],
  })
  await click(requireEl(unmentionedPane, '[data-mentions-toggle="hide-inactive"]'))
  assert.deepEqual(nodeNames(unmentionedPane), ['coordinator'])
  assert.equal(textOf(requireEl(unmentionedPane, '[data-mentions-alt]')), 'No Mentions yet.')
  assert.equal(hasButton(unmentionedPane, 'Show inactive'), false)
  assert.equal(visibleGraphText(unmentionedPane).includes('All Mentions are hidden by Hide inactive.'), false)
})

test('Member becoming visible via direct Mention does not flash or animate earlier @all edges', async () => {
  const anim = capturePulseAnimations()
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('a'),
    member('b'),
    member('quiet'),
    member('retired-1', { status: 'done', run_state: 'killed', killed_at: T }),
  ]
  const posts = [
    { author: 'coordinator', text: '@a kickoff' },
    { author: 'a', text: '@b init' },
    { author: 'coordinator', text: '@all earlier sync' },
  ]
  const { env, pane } = await openMentionsView({ members, posts })

  await click(requireEl(pane, '[data-mentions-toggle="hide-inactive"]'))
  await click(requireEl(pane, '[data-mentions-toggle="expand-all"]'))
  assert.equal(absent(pane, '[data-mentions-node="quiet"]'), true)
  assert.equal(absent(pane, '[data-mentions-edge="coordinator->quiet"]'), true)

  env.backend.addPost('sw1', { author: 'b', text: '@all mid sync' })
  await poll(env)
  assert.equal(absent(pane, '[data-mentions-node="quiet"]'), true)
  assert.deepEqual(pulseKeys(pane), ['b->a', 'b->coordinator'])
  anim.clear()

  env.backend.addPost('sw1', { author: 'a', text: '@quiet please review' })
  await poll(env)
  assert.equal(absent(pane, '[data-mentions-node="quiet"]'), false, 'quiet becomes visible after direct Mention')
  for (const key of ['a->quiet', 'b->quiet', 'coordinator->quiet']) {
    assert.equal(absent(pane, `[data-mentions-edge="${key}"]`), false, `edge ${key} renders once quiet is visible`)
  }
  assert.deepEqual(pulseKeys(pane), ['a->quiet'], 'only the new direct Mention pulses, not earlier @all edges')
  assert.deepEqual(
    anim.calls().filter((c) => c.key !== null).map((c) => [c.key, c.iterations]),
    [['a->quiet', 1]],
    'earlier @all edges do not animate when quiet becomes visible',
  )

  anim.clear()
  env.backend.addPost('sw1', { author: 'a', text: '@retired-1 ping' })
  await poll(env)
  assert.equal(absent(pane, '[data-mentions-node="retired-1"]'), true, 'retired Member stays hidden after live direct Mention')
  assert.equal(absent(pane, '[data-mentions-edge="a->retired-1"]'), true, 'edge to retired Member stays absent under Hide inactive')
  assert.deepEqual(pulseKeys(pane), [], 'direct Mention to retired Member does not render a pulse')
  assert.equal(anim.calls().filter((c) => c.key !== null).length, 0, 'direct Mention to retired Member does not animate')

  await click(requireEl(pane, '[data-replay-control="start"]'))
  for (let i = 0; i < 4; i += 1) await click(requireEl(pane, '[data-replay-control="forward"]'))
  anim.clear()
  await click(requireEl(pane, '[data-replay-control="forward"]'))
  for (const key of ['a->quiet', 'b->quiet', 'coordinator->quiet']) {
    assert.equal(absent(pane, `[data-mentions-edge="${key}"]`), false, `replay edge ${key} renders at direct-Mention frame`)
  }
  const currentEdges = [...pane.querySelectorAll('[data-mentions-edge][data-current="true"]')]
    .map((el) => el.getAttribute('data-mentions-edge'))
    .sort()
  const replayDots = [...pane.querySelectorAll('[data-replay-dot]')]
    .map((el) => el.getAttribute('data-replay-dot'))
    .sort()
  assert.deepEqual(currentEdges, ['a->quiet'], 'replay marks only the new direct Mention edge current')
  assert.deepEqual(replayDots, ['a->quiet'], 'replay renders travel dot only on the new direct Mention edge')
  assert.deepEqual(
    anim.calls().filter((c) => c.replayKey !== null).map((c) => [c.replayKey, c.iterations]),
    [['a->quiet', 1]],
    'replay animates only the new direct Mention edge, not earlier @all edges',
  )
})

test('Expand @all with Hide inactive does not pile up hidden-Member @all traffic onto a later edge', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('a'),
    member('b'),
    member('quiet'),
    member('silent-1'),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
  ]
  const posts = [
    { author: 'old-1', text: '@all legacy sync 1' },
    { author: 'old-1', text: '@all legacy sync 2' },
    { author: 'old-1', text: '@all legacy sync 3' },
    { author: 'coordinator', text: '@all coord sync 1' },
    { author: 'a', text: '@b start' },
  ]
  const { env, pane } = await openMentionsView({ members, posts })

  await click(requireEl(pane, '[data-mentions-toggle="hide-inactive"]'))
  await click(requireEl(pane, '[data-mentions-toggle="expand-all"]'))
  assert.deepEqual(nodeNames(pane), ['a', 'b', 'coordinator'])
  assert.deepEqual(edgeKeys(pane), ['a->b', 'coordinator->a', 'coordinator->b'])
  assert.equal(absent(pane, '[data-mentions-broadcast="old-1"]'), true)
  assert.deepEqual(
    [edgeCount(pane, 'a', 'b'), edgeCount(pane, 'coordinator', 'a'), edgeCount(pane, 'coordinator', 'b')],
    [1, 1, 1],
  )

  env.backend.addPost('sw1', { author: 'b', text: '@a follow-up' })
  env.backend.addPost('sw1', { author: 'a', text: '@quiet review this' })
  await poll(env)

  assert.deepEqual(nodeNames(pane), ['a', 'b', 'coordinator', 'quiet'])
  assert.deepEqual(edgeKeys(pane), ['a->b', 'a->quiet', 'b->a', 'coordinator->a', 'coordinator->b', 'coordinator->quiet'])
  assert.equal(absent(pane, '[data-mentions-broadcast="old-1"]'), true)
  assert.deepEqual(
    {
      ab: edgeCount(pane, 'a', 'b'),
      ba: edgeCount(pane, 'b', 'a'),
      aq: edgeCount(pane, 'a', 'quiet'),
      ca: edgeCount(pane, 'coordinator', 'a'),
      cb: edgeCount(pane, 'coordinator', 'b'),
      cq: edgeCount(pane, 'coordinator', 'quiet'),
    },
    { ab: 1, ba: 1, aq: 1, ca: 1, cb: 1, cq: 1 },
  )
  const altText = textOf(requireEl(pane, '[data-mentions-alt]'))
  assert.equal(altText.includes('old-1'), false, 'retired @all author stays absent from alt text')
  assert.equal(altText.includes('silent-1'), false, 'hidden @all-only member stays absent from alt text')
})

test('en and pt-BR add hidden-all and Show inactive strings while preserving existing mentions.* entries and pt-BR behavior', async () => {
  const existingEn = {
    'mentions.graphLabel': 'Mentions graph',
    'mentions.hideInactive': 'Hide inactive',
    'mentions.expandAll': 'Expand @all',
    'mentions.loading': 'Loading full Board history…',
    'mentions.partialCap': 'Showing partial history: page limit reached.',
    'mentions.partialError': 'Showing partial history: could not load earlier posts.',
    'mentions.loadMore': 'Load more',
    'mentions.retry': 'Retry',
    'mentions.legend.direct': '@mention, thickness = count',
    'mentions.legend.broadcast': 'via @all',
    'mentions.legend.unmentioned': 'posted without a Mention',
    'mentions.legend.allPosts': 'posts to everyone',
    'mentions.alt.edgeDirect': '@{from} to @{to}: {n} direct',
    'mentions.alt.edgeDirect.one': '@{from} to @{to}: {n} direct',
    'mentions.alt.edgeBroadcast': '@{from} to @{to}: {count} via @all',
    'mentions.alt.edgeMixed': '@{from} to @{to}: {count} ({direct} direct, {broadcast} via @all)',
    'mentions.alt.broadcast': '@{author}: @all {n} posts to everyone',
    'mentions.alt.broadcast.one': '@{author}: @all {n} post to everyone',
    'mentions.alt.empty': 'No Mentions yet.',
  }
  const existingPt = {
    'mentions.graphLabel': 'Grafo de menções',
    'mentions.hideInactive': 'Ocultar inativos',
    'mentions.expandAll': 'Expandir @all',
    'mentions.loading': 'Carregando histórico completo do Board…',
    'mentions.partialCap': 'Exibindo histórico parcial: limite de páginas atingido.',
    'mentions.partialError': 'Exibindo histórico parcial: não foi possível carregar posts anteriores.',
    'mentions.loadMore': 'Carregar mais',
    'mentions.retry': 'Tentar novamente',
    'mentions.legend.direct': '@menção, espessura = quantidade',
    'mentions.legend.broadcast': 'via @all',
    'mentions.legend.unmentioned': 'postou sem menção',
    'mentions.legend.allPosts': 'posts para todos',
    'mentions.alt.edgeDirect': '@{from} para @{to}: {n} diretas',
    'mentions.alt.edgeDirect.one': '@{from} para @{to}: {n} direta',
    'mentions.alt.edgeBroadcast': '@{from} para @{to}: {count} via @all',
    'mentions.alt.edgeMixed': '@{from} para @{to}: {count} ({direct} diretas, {broadcast} via @all)',
    'mentions.alt.broadcast': '@{author}: @all {n} posts para todos',
    'mentions.alt.broadcast.one': '@{author}: @all {n} post para todos',
    'mentions.alt.empty': 'Nenhuma menção ainda.',
  }
  for (const [key, val] of Object.entries(existingEn)) {
    assert.equal(MESSAGES.en[key], val, `existing en key untouched: ${key}`)
  }
  for (const [key, val] of Object.entries(existingPt)) {
    assert.equal(MESSAGES['pt-BR'][key], val, `existing pt-BR key untouched: ${key}`)
  }

  const enMentionsKeys = Object.keys(MESSAGES.en).filter((k) => k.startsWith('mentions.'))
  const hiddenKey = enMentionsKeys.find((k) => MESSAGES.en[k] === 'All Mentions are hidden by Hide inactive.')
  const showKey = enMentionsKeys.find((k) => MESSAGES.en[k] === 'Show inactive')
  assert.equal(typeof hiddenKey, 'string', 'en catalog defines hidden-all mentions.* string')
  assert.equal(typeof showKey, 'string', 'en catalog defines Show inactive mentions.* string')
  assert.equal(MESSAGES['pt-BR'][hiddenKey], 'Todas as menções estão ocultas por Ocultar inativos.')
  assert.equal(MESSAGES['pt-BR'][showKey], 'Mostrar inativos')

  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
    member('old-2', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
  ]
  const { pane } = await openMentionsView({ members, posts: [{ author: 'old-1', text: '@old-2 handoff' }] }, 'pt-BR')
  const hideSwitch = requireEl(pane, '[data-mentions-toggle="hide-inactive"]')
  await click(hideSwitch)
  assert.deepEqual(nodeNames(pane), ['coordinator'])
  assert.equal(visibleGraphText(pane).includes('Todas as menções estão ocultas por Ocultar inativos.'), true)
  assert.equal(visibleGraphText(pane).includes('Nenhuma menção ainda.'), false)
  assert.equal(textOf(requireEl(pane, '[data-mentions-alt]')).includes('Todas as menções estão ocultas por Ocultar inativos.'), true)
  assert.equal(textOf(requireEl(pane, '[data-mentions-alt]')).includes('Nenhuma menção ainda.'), false)
  assert.equal(hasButton(pane, 'Mostrar inativos'), true)
  const showBtn = button(pane, 'Mostrar inativos')
  assert.equal(showBtn.closest('[data-mentions-alt]') === null, true)
  await click(showBtn)
  assert.equal(hideSwitch.getAttribute('aria-checked'), 'false')
  assert.deepEqual(edgeKeys(pane), ['old-1->old-2'])
  await resetAll()

  const { pane: emptyPt } = await openMentionsView({ members, posts: [] }, 'pt-BR')
  await click(requireEl(emptyPt, '[data-mentions-toggle="hide-inactive"]'))
  assert.deepEqual(nodeNames(emptyPt), ['coordinator'])
  assert.equal(textOf(requireEl(emptyPt, '[data-mentions-alt]')), 'Nenhuma menção ainda.')
  assert.equal(hasButton(emptyPt, 'Mostrar inativos'), false)
  assert.equal(visibleGraphText(emptyPt).includes('Todas as menções estão ocultas por Ocultar inativos.'), false)
})
