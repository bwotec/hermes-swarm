// One click on a Member, in the Mentions map or on its card, opens its transcript, and Back leads to where the click was.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, fakeGateway, member, memberRow, openPane, run, setup, showRetired, textOf } from './harness.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const req = (root, selector) => {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}
const WORDS = {
  en: { graph: 'Graph', members: 'Members', toMap: 'Mentions map', toList: 'All Members', notStarted: /has not started a Run yet/, unavailable: /transcript is not available/ },
  'pt-BR': { graph: 'Grafo', members: 'Membros', toMap: 'Mapa de menções', toList: 'Todos os Membros', notStarted: /ainda não iniciou um Run/, unavailable: /transcrição não está disponível/ },
}
const said = (text) => ({ role: 'assistant', text, timestamp: 1_800_000_010 })

const crew = () => ({
  members: [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
    member('impl-2', { run_state: 'planned', status: 'queued' }),
    member('old-1', { run_state: 'killed', status: 'done', killed_at: 1_800_000_050, subagent_id: 'sa-old' }),
  ],
  runs: [run('impl-1', { subagent_id: 'sa-1' }), run('old-1', { subagent_id: 'sa-old', ended_at: 1_800_000_050, end_status: 'killed' })],
  posts: [
    { author: 'coordinator', text: '@impl-1 start' },
    { author: 'impl-1', text: '@coordinator started' },
    { author: 'old-1', text: '@coordinator wrapped' },
  ],
})
const gatewayOf = () =>
  fakeGateway()
    .child('sa-1', { rows: [said('Words of impl-1')], running: true })
    .child('sa-old', { rows: [said('Words of old-1')], running: false })

async function openTab(tab, { language = 'en', swarm = crew(), gateway = gatewayOf() } = {}) {
  const env = await setup({ language, gateway, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, `[data-tab="${tab}"]`))
  return { env, pane, words: WORDS[language] }
}
async function openMap(options) {
  const res = await openTab('graph', options)
  await click(req(res.pane, '[data-graph-view="mentions"]'))
  await showRetired(res.pane)
  return res
}
const node = (pane, name) => req(pane, `[data-mentions-node="${name}"]`)
const shownTab = (pane) => req(pane, '[role="tab"][aria-selected="true"]').getAttribute('data-tab')
const focused = () => document.activeElement?.getAttribute('data-mentions-node') ?? document.activeElement?.getAttribute('data-member-control') ?? null

for (const language of ['en', 'pt-BR']) {
  test(`a click on a name in the Mentions map opens its transcript, and Back leads to that name in the map (${language})`, async () => {
    const { pane, words } = await openMap({ language })
    for (const name of ['impl-1', 'old-1']) {
      await click(node(pane, name))
      assert.match(textOf(req(pane, `[data-transcript="${name}"]`)), new RegExp(`Words of ${name}`))
      await click(button(pane, words.toMap))
      assert.deepEqual([shownTab(pane), absent(pane, '[data-mentions-graph]'), focused()], ['graph', false, name])
    }
  })
}

/** The scrolling panel of the tabs starts at y = 100, and each name or card at `tops[its name]` in it. */
function fakeHeights(pane, tops) {
  const panel = req(pane, '[role="tabpanel"]')
  const proto = window.HTMLElement.prototype
  const original = proto.getBoundingClientRect
  proto.getBoundingClientRect = function getBoundingClientRect() {
    const name = this.getAttribute('data-mentions-node') ?? this.getAttribute('data-member-row')
    const top = this === panel ? 100 : name in tops ? 100 + tops[name] - panel.scrollTop : null
    return top === null ? original.call(this) : { top, bottom: top + 24, left: 0, right: 0, width: 0, height: 24, x: 0, y: top }
  }
  cleanups.push(() => { proto.getBoundingClientRect = original })
  return panel
}

test('Back puts the name at the height in the view that it had', async () => {
  const { pane, words } = await openMap()
  const panel = fakeHeights(pane, { 'impl-1': 700 })
  panel.scrollTop = 520
  await click(node(pane, 'impl-1'))
  panel.scrollTop = 0 // a browser does this when the short transcript takes the place of the map
  await click(button(pane, words.toMap))
  assert.equal(panel.scrollTop, 520)
})

test('Back finds the switches of the map as they were', async () => {
  const { pane, words } = await openMap()
  const isOn = (name) => req(pane, `[data-mentions-toggle="${name}"]`).getAttribute('aria-checked')
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  await click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  const before = [isOn('expand-all'), isOn('hide-retired')]
  assert.deepEqual(before, ['true', 'true'])
  await click(node(pane, 'impl-1'))
  await click(button(pane, words.toMap))
  assert.deepEqual([isOn('expand-all'), isOn('hide-retired')], before)
})

test('the place counts for one Back: a later change of view starts where the view is and keeps the focus', async () => {
  const { pane, words } = await openMap()
  const panel = fakeHeights(pane, { 'impl-1': 700 })
  panel.scrollTop = 520
  await click(node(pane, 'impl-1'))
  await click(button(pane, words.toMap))
  assert.equal(panel.scrollTop, 520)
  for (const view of ['colony', 'mentions']) {
    const control = req(pane, `[data-graph-view="${view}"]`)
    control.focus()
    panel.scrollTop = 0
    await click(control)
  }
  assert.deepEqual([panel.scrollTop, document.activeElement?.getAttribute('data-graph-view')], [0, 'mentions'])
})

test('a visit to Graph after Back is a visit like any other: nothing takes the focus', async () => {
  const { pane, words } = await openMap()
  await click(node(pane, 'impl-1'))
  await click(button(pane, words.toMap))
  await click(req(pane, '[data-tab="members"]'))
  assert.equal(absent(pane, '[data-transcript]'), true)
  document.activeElement?.blur()
  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-graph-view="mentions"]'))
  assert.equal(document.activeElement === document.body, true)
})

test('during a Replay a click on a name opens the conversation as it is now', async () => {
  const { env, pane } = await openMap()
  await click(req(pane, '[data-replay-control="start"]'))
  await click(req(pane, '[data-replay-control="forward"]'))
  env.backend.setMembers('sw1', crew().members.map((m) => (m.name === 'impl-1' ? { ...m, subagent_id: 'sa-2' } : m)))
  env.fake.gateway = (method, params) => fakeGateway().child('sa-2', { rows: [said('Words of today')], running: true }).handle(method, params)
  await env.tick()
  await click(node(pane, 'impl-1'))
  assert.match(textOf(req(pane, '[data-transcript="impl-1"]')), /Words of today/)
})

test('a click on the Lead in the map opens its chat and no transcript', async () => {
  const { env, pane } = await openMap()
  await click(node(pane, 'coordinator'))
  assert.deepEqual([env.fake.openedSessions.map((s) => s.sessionId), shownTab(pane), absent(pane, '[data-transcript]')], [['lead-session'], 'graph', true])
})

const failed = (name) => member(name, { run_state: 'ended', status: 'needs_attention', state_reason: 'run_failed', failure_kind: 'auth' })
for (const language of ['en', 'pt-BR']) {
  test(`a conversation that cannot be read says why, and Back still leads to the map (${language})`, async () => {
    const swarm = crew()
    swarm.members.push(failed('down-1'))
    swarm.runs.push(run('down-1', { subagent_id: null, ended_at: 1_800_000_020, end_status: 'failed' }))
    const { pane, words } = await openMap({ language, swarm, gateway: fakeGateway() })
    for (const [name, why] of [['impl-2', words.notStarted], ['impl-1', words.unavailable], ['down-1', words.unavailable]]) {
      await click(node(pane, name))
      const panel = req(pane, `[data-transcript="${name}"]`)
      assert.match(textOf(req(panel, '[role="status"]')), why, name)
      assert.equal(panel.querySelectorAll('input, textarea, [contenteditable]').length, 0, 'nothing to write in')
      await click(button(pane, words.toMap))
      assert.equal(focused(), name)
    }
  })
}

for (const [language, opens] of [['en', 'opens the transcript'], ['pt-BR', 'abre a transcrição']]) {
  test(`the name of a Member in the map says what a click opens (${language})`, async () => {
    const { pane } = await openMap({ language })
    const labels = ['coordinator', 'impl-1', 'old-1'].map((name) => node(pane, name).getAttribute('aria-label'))
    assert.deepEqual(labels.map((label) => label.endsWith(`, ${opens}`)), [false, true, true])
  })
}

test('a transcript that closes because its Member got another worker goes where Back goes, and takes no focus from elsewhere', async () => {
  const rebind = async (env) => {
    env.backend.setMembers('sw1', crew().members.map((m) => (m.name === 'impl-1' ? { ...m, subagent_id: 'sa-9' } : m)))
    await env.tick()
  }
  const { env, pane } = await openMap()
  await click(node(pane, 'impl-1'))
  const composer = document.body.appendChild(document.createElement('textarea'))
  cleanups.push(() => composer.remove())
  composer.focus()
  await rebind(env)
  assert.deepEqual([shownTab(pane), absent(pane, '[data-mentions-graph]'), document.activeElement?.tagName], ['graph', false, 'TEXTAREA'])
})

const openCards = (options) => openTab('members', options)
const fire = (el, type, init = {}) => act(async () => {
  el.dispatchEvent(new window.MouseEvent(type, { bubbles: true, ...init }))
})
/** The press and the click of a mouse on `el`, moved by `drag` px between them. */
async function press(el, { drag = 0 } = {}) {
  await fire(el, 'pointerdown', { clientX: 10 })
  await fire(el, 'click', { clientX: 10 + drag })
}
const cardText = (pane, name) => req(memberRow(pane, name), '[data-member-handle]')

for (const language of ['en', 'pt-BR']) {
  test(`a click on a card opens the transcript, and Back leads to that card (${language})`, async () => {
    const { pane, words } = await openCards({ language })
    const panel = fakeHeights(pane, { 'impl-1': 700 })
    panel.scrollTop = 520
    await press(cardText(pane, 'impl-1'))
    assert.match(textOf(req(pane, '[data-transcript="impl-1"]')), /Words of impl-1/)
    panel.scrollTop = 0
    await click(button(pane, words.toList))
    assert.deepEqual([shownTab(pane), focused(), panel.scrollTop], ['members', 'transcript', 520])
    assert.equal(document.activeElement.closest('[data-member-row]').getAttribute('data-member-row'), 'impl-1')
  })
}

const noTranscript = (pane) => absent(pane, '[data-transcript]')

test('selecting text on a card opens nothing: a drag, a click while text is selected and the click that ends it', async () => {
  const { pane } = await openCards()
  const text = cardText(pane, 'impl-1')
  const selection = window.getSelection()
  cleanups.push(() => selection.removeAllRanges())
  const stays = (what) => assert.equal(noTranscript(pane), true, what)
  await press(text, { drag: 40 })
  stays('a drag')
  await fire(text, 'pointerdown', { clientX: 10 })
  selection.selectAllChildren(text)
  await fire(text, 'click', { clientX: 12 })
  stays('a short selection')
  await fire(text, 'pointerdown', { clientX: 10 })
  selection.removeAllRanges() // a browser clears the selection between the press and the click
  await fire(text, 'click', { clientX: 10 })
  stays('the click that ends the selection')
  selection.selectAllChildren(cardText(pane, 'impl-2'))
  await press(text)
  assert.equal(noTranscript(pane), false, 'text that is selected on another card is no matter here')
})

test('the controls of a card do what they did, and open no transcript with it', async () => {
  const swarm = crew()
  swarm.members[1].last_post_seq = 2
  const { pane } = await openCards({ swarm })
  const control = (name) => req(memberRow(pane, 'impl-1'), `[data-member-control="${name}"]`)
  await press(control('posts'))
  assert.deepEqual([shownTab(pane), noTranscript(pane)], ['board', true])
  await click(req(pane, '[data-tab="members"]'))
  await press(control('last-post'))
  assert.deepEqual([shownTab(pane), noTranscript(pane)], ['board', true])
  await click(req(pane, '[data-tab="members"]'))
  await press(control('transcript'))
  assert.equal(noTranscript(pane), false)
})

test('a press that starts on a control and ends beside it opens nothing', async () => {
  const { pane } = await openCards()
  const row = memberRow(pane, 'impl-1')
  await fire(req(row, '[data-member-control="posts"]'), 'pointerdown', { clientX: 10 })
  await fire(row, 'click', { clientX: 12 })
  assert.equal(noTranscript(pane), true)
})

test('a card opens only what its Transcript button opens: the Lead and a failed Member without a conversation have none', async () => {
  const swarm = crew()
  swarm.members.push(failed('down-1'))
  const { env, pane } = await openCards({ swarm })
  for (const name of ['coordinator', 'down-1']) {
    assert.equal(absent(memberRow(pane, name), '[data-member-control="transcript"]'), true, name)
    await fire(memberRow(pane, name), 'mouseover')
    await press(cardText(pane, name))
    assert.deepEqual([noTranscript(pane), env.fake.openedSessions.length, memberRow(pane, name).style.cursor], [true, 0, ''], name)
  }
  await press(cardText(pane, 'impl-2'))
  assert.match(textOf(req(pane, '[data-transcript="impl-2"]')), WORDS.en.notStarted)
})

test('a card is no control itself: the keyboard has the Transcript button, with a name that says what opens', async () => {
  const { pane } = await openCards()
  const row = memberRow(pane, 'impl-1')
  assert.deepEqual([row.tagName, row.getAttribute('role'), row.getAttribute('tabindex')], ['DIV', null, null])
  const opener = req(row, '[data-member-control="transcript"]')
  assert.deepEqual([opener.tagName, opener.tabIndex, opener.getAttribute('aria-label')], ['BUTTON', 0, 'Transcript for @impl-1'])
})

/** The crew in two Groups: the one of `impl-1` has work, with a retired Member in it, and the one of `end-1` is finished. */
const groupedCrew = () => {
  const swarm = crew()
  const past = (name, extra = {}) => member(name, { run_state: 'stopped', status: 'done', state: 'done', rule: 'latest_post_done', subagent_id: `sa-${name}`, ...extra })
  swarm.members = [
    ...swarm.members.map((m) => (m.name === 'impl-1' ? { ...m, state: 'working' } : m.name === 'old-1' ? { ...m, state: 'retired', rule: 'member_killed' } : m)),
    past('end-1'), past('end-2'),
  ]
  swarm.member_groups = [
    { title: 'Write the parser', members: ['impl-1', 'old-1'] },
    { title: 'Read the old one', members: ['end-1', 'end-2'] },
  ]
  return swarm
}
const foldIn = (pane, selector) => req(pane, `${selector} button[aria-expanded]`)
const isFoldOpen = (pane, selector) => foldIn(pane, selector).getAttribute('aria-expanded') === 'true'
/** Which card has the focus, on which of its controls, and how far the panel is scrolled. */
const returnedTo = (panel) => [document.activeElement?.closest('[data-member-row]')?.getAttribute('data-member-row') ?? null, focused(), panel.scrollTop]
const GROUP = '[data-work-group="impl-1"]'

for (const [what, name, folds] of [
  ['a Group in work', 'impl-1', []],
  ['the retired of a Group in work', 'old-1', [`${GROUP} [data-group-retired]`]],
  ['a finished Group', 'end-1', ['[data-finished-groups]', '[data-work-group="end-1"]']],
]) {
  test(`Back leads to the card in ${what}, with its folds as they were`, async () => {
    const { pane, words } = await openCards({ swarm: groupedCrew() })
    for (const fold of folds) await click(foldIn(pane, fold))
    const panel = fakeHeights(pane, { [name]: 700 })
    panel.scrollTop = 520
    await press(cardText(pane, name))
    panel.scrollTop = 0
    await click(button(pane, words.toList))
    assert.deepEqual(returnedTo(panel), [name, 'transcript', 520])
    assert.deepEqual(folds.map((fold) => isFoldOpen(pane, fold)), folds.map(() => true))
  })
}

test('Back leads to the card of a Member whose Group finished, or that retired, while its transcript was read', async () => {
  for (const change of [
    { run_state: 'stopped', status: 'done', state: 'done', rule: 'latest_post_done' },
    { run_state: 'killed', status: 'done', state: 'retired', rule: 'member_killed', killed_at: 1_800_000_060 },
  ]) {
    const swarm = groupedCrew()
    swarm.members.push(member('impl-3', { run_state: 'running', status: 'working', state: 'working' }))
    if (change.state === 'retired') swarm.member_groups[0].members.push('impl-3') // the Group goes on without it
    const { env, pane, words } = await openCards({ swarm })
    const panel = fakeHeights(pane, { 'impl-1': 700 })
    panel.scrollTop = 520
    await press(cardText(pane, 'impl-1'))
    env.backend.setMembers('sw1', swarm.members.map((m) => (m.name === 'impl-1' ? { ...m, ...change } : m)))
    await env.tick()
    panel.scrollTop = 0
    await click(button(pane, words.toList))
    assert.deepEqual(returnedTo(panel), ['impl-1', 'transcript', 520], change.state)
    await cleanup()
  }
})
