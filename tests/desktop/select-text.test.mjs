// Text that people read in the pane can be selected and copied, and selecting it triggers nothing. jsdom has no
// selection by mouse and no styles of the host, so each test fires what a browser sends and sets the selection
// itself; what a drag really selects is proven in a browser. Never pass a DOM node to assert.*.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { DESKTOP_SRC, act, button, cleanup, click, fakeFeedLayout, member, memberRow, openPane, settle, setup } from './harness.mjs'
import { laneSwarm } from './lanes.mjs'
import { decision, openDecisions } from './decisions-backend.mjs'

afterEach(async () => {
  window.getSelection().removeAllRanges()
  await cleanup()
})

const el = (root, selector) => {
  const node = root.querySelector(selector)
  if (!node) throw new Error(`missing ${selector}`)
  return node
}
const selection = () => window.getSelection()
const fire = (node, type, init = {}) => act(async () => {
  node.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 10, detail: 1, ...init }))
})
/** What a mouse sends for one press and release on `node`, moved by `drag` px between them. */
async function mouse(node, { drag = 0, detail = 1, during = () => {} } = {}) {
  await fire(node, 'pointerdown', { detail })
  during()
  await fire(node, 'click', { clientX: 10 + drag, detail })
  await settle()
}
const LANGUAGES = ['en', 'pt-BR']

/** The three ways of a mouse to select on `text` and to end that, and then the click that is only a click. */
async function selectsOnly(text, hasActed) {
  const did = {}
  await mouse(text, { drag: 40 })
  did.drag = hasActed()
  await mouse(text, { during: () => selection().selectAllChildren(text) })
  did['a click with text selected'] = hasActed()
  await mouse(text, { during: () => selection().removeAllRanges() }) // a browser drops the selection between the two
  did['the click that ends it'] = hasActed()
  await mouse(text, { detail: 2 })
  did['the second click of a double click'] = hasActed()
  await mouse(text)
  did['a plain click'] = hasActed()
  return did
}
const ONLY_THE_CLICK = {
  drag: false,
  'a click with text selected': false,
  'the click that ends it': false,
  'the second click of a double click': false,
  'a plain click': true,
}

/** The same on `text` of a label, each case from the start. There a selection of before holds nothing back: one click acts. */
async function labelActs(label, text, hasActed, reset) {
  const did = {}
  for (const [name, run] of Object.entries({
    drag: () => mouse(text, { drag: 40 }),
    'a press that selects': () => mouse(text, { during: () => selection().selectAllChildren(text) }),
    'the second click of a double click': () => mouse(text, { detail: 2 }),
    'one click with text of the label selected': async () => {
      selection().selectAllChildren(label)
      await mouse(text)
    },
    'one click that ends a selection of the label': async () => {
      selection().selectAllChildren(label)
      await mouse(text, { during: () => selection().removeAllRanges() })
    },
  })) {
    selection().removeAllRanges()
    await reset()
    assert.equal(hasActed(), false, `${name}: the start`)
    await run()
    did[name] = hasActed()
  }
  return did
}
const ONLY_PLAIN_CLICKS = {
  drag: false,
  'a press that selects': false,
  'the second click of a double click': false,
  'one click with text of the label selected': true,
  'one click that ends a selection of the label': true,
}

// == What is marked ===============================================================================

const MARK = '[data-selectable-text="true"]'
const ROSTER = [
  member('coordinator', { role: 'coordinator', session_id: 'lead-1' }),
  member('impl-1', { option_hint: 'code', session_id: 'session-1', subagent_id: 'sa-1', last_post_seq: 2 }),
]
const POSTS = [{ author: 'coordinator', text: 'Start with the parser' }, { author: 'impl-1', text: '[checkpoint] The parser reads #1' }]
const PLAN = { goal: 'Ship it', threads: [{ title: 'Parser', goal: 'Reads it all', tasks: [{ title: 'Write the parser', owner: 'impl-1' }] }] }
async function openSwarm({ language = 'en', swarm = {} } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', lead_session_id: 'lead-1', members: ROSTER, posts: POSTS, plan: PLAN, ...swarm }] })
  const { summary } = env.backend
  env.backend.summary = (s) => ({ ...summary(s), lead_session_title: 'My chat' })
  const pane = await openPane(env)
  await env.tick()
  return { env, pane }
}
const showTab = async (env, pane, tab) => {
  await click(el(pane, `[data-tab="${tab}"]`))
  await env.tick()
}

/** The text under `root` that the operator sees and cannot select: outside a mark, or in a control inside one. */
const isOn = (node) => {
  const control = node.parentElement.closest('button, select, option, [data-ant], svg')
  if (control && !control.matches(MARK)) return false
  return Boolean(node.parentElement.closest(MARK))
}
const nodesWith = (root, words) => {
  const walker = document.createTreeWalker(root, window.NodeFilter.SHOW_TEXT)
  const found = []
  while (walker.nextNode()) if (walker.currentNode.nodeValue.includes(words)) found.push(walker.currentNode)
  return found
}

for (const language of LANGUAGES) {
  test(`the text of the list and of every tab is marked, and the maps, the header and the tab strip are not (${language})`, async () => {
    const { env, pane } = await openSwarm({ language })
    const row = el(pane, '[data-swarm-row="sw1"]')
    assert.deepEqual([...nodesWith(row, 'Ship'), ...nodesWith(pane, 'My chat')].map(isOn), [true, true])
    assert.equal(nodesWith(el(pane, '[data-list-filter="all"]'), '').some(isOn), false, 'the filter of the list')
    await click(row)
    await env.tick()
    const said = {}
    const see = (tab, words) => {
      const nodes = nodesWith(el(pane, '[role="tabpanel"]'), words)
      said[`${tab}: ${words}`] = nodes.length > 0 && nodes.every(isOn)
    }
    see('overview', 'Reads it all')
    await showTab(env, pane, 'board')
    for (const words of ['Start with the parser', 'reads', '#1']) see('board', words)
    await showTab(env, pane, 'members')
    see('members', '@impl-1')
    await showTab(env, pane, 'history')
    await click(el(pane, '[data-raw-segment="json"]'))
    see('raw', '"goal"')
    assert.deepEqual(Object.entries(said).filter(([, isMarked]) => !isMarked), [])
    await showTab(env, pane, 'graph')
    assert.equal(el(pane, '[data-colony-stage]').closest(MARK) === null && el(pane, '[data-colony-stage]').querySelector(MARK) === null, true, 'the map')
    assert.equal(el(pane, '[role="tablist"]').closest(MARK) === null && el(pane, '[data-swarm-header]').closest(MARK) === null, true)
  })
}

test('the caption and the opened card of the Graph are marked', async () => {
  const { env, pane } = await openSwarm()
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await showTab(env, pane, 'graph')
  await click(el(pane, '[data-colony-cell-btn]:not([data-colony-cell-btn="hub"])'))
  assert.equal(el(pane, '[data-colony-card]').matches(MARK), true)
  await click(el(pane, '[data-replay-control="back"]'))
  await env.tick()
  assert.equal(el(pane, '[data-replay-caption]').matches(MARK), true)
})

test('a transcript and the larger view of a picture are marked', async () => {
  const { env, pane } = await openSwarm()
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await showTab(env, pane, 'members')
  await click(el(memberRow(pane, 'impl-1'), '[data-member-control="transcript"]'))
  assert.equal(el(pane, '[data-transcript="impl-1"]').closest(MARK) !== null, true)
  await cleanup()
  const { pane: decisions } = await withImages([decision(1, { images: [{ k: 1, caption: 'Before' }] })])
  await click(el(decisions, '[data-decision-control="more"]'))
  await settle()
  await click(el(decisions, '[data-decision-image]'))
  const dialog = el(document, '[role="dialog"]')
  assert.deepEqual(nodesWith(dialog, 'Before').map(isOn).includes(true), true)
})

// == What is switched off =========================================================================

test('the rule that switches controls off beats the one of the host, on them and on all inside them', async () => {
  const { pane } = await openSwarm()
  const sheet = el(document, 'style[data-href^="swarm-board"]')
  assert.equal(pane.contains(sheet), false, 'its text is no text of the pane')
  // The rule of the host, from its own source, comes last here, so that only the weight of a selector can win.
  const host = readFileSync(path.join(DESKTOP_SRC, 'styles.css'), 'utf8').match(/\[data-selectable-text='true'\],\s*\[data-selectable-text='true'\] \* \{[^}]*\}/)[0]
  const style = document.createElement('style')
  style.textContent = host
  document.head.append(style)
  const how = (node) => window.getComputedStyle(node).getPropertyValue('user-select')
  const off = (selector) => ({ self: how(el(pane, selector)), inside: [...new Set([...el(pane, selector).querySelectorAll('*')].map(how))] })
  try {
    assert.deepEqual(off('[data-list-filter="all"]').self, 'none')
    assert.deepEqual(off('[data-ant]'), { self: 'none', inside: ['none'] })
    assert.equal(how(el(pane, '[data-swarm-row="sw1"]')), 'text')
    assert.equal(how(nodesWith(pane, 'Ship')[0].parentElement), 'text')
    await click(el(pane, '[data-swarm-row="sw1"]'))
    await settle()
    assert.deepEqual(off('[data-overview-section="progress"] button'), { self: 'none', inside: ['none'] })
  } finally {
    style.remove()
  }
})

// == Selecting triggers nothing ===================================================================

for (const [what, selector, moved] of [
  ['the title of a row of the list opens no Swarm', '[data-swarm-row="sw1"]', (pane) => pane.querySelector('[data-swarm-row]') === null],
  ['the conversation of a row opens no chat', '[data-row-conversation]', (_pane, env) => env.fake.openedSessions.length > 0],
]) {
  test(`selecting ${what}`, async () => {
    const { env, pane } = await openSwarm()
    const text = el(pane, `${selector} span:not([data-ant])`)
    assert.deepEqual(await selectsOnly(text, () => moved(pane, env)), ONLY_THE_CLICK)
  })
}

test('the keyboard opens a row also when its text is selected, or after a press that ended elsewhere', async () => {
  for (const before of ['selected', 'pressed']) {
    const { pane } = await openSwarm()
    const row = el(pane, '[data-swarm-row="sw1"]')
    if (before === 'selected') selection().selectAllChildren(row)
    else await fire(row, 'pointerdown', { clientX: 300 })
    // Enter and Space send a click of no pointer, which an element's own click() is too.
    await act(async () => row.dispatchEvent(Object.assign(new window.MouseEvent('click', { bubbles: true, cancelable: true }), { pointerType: '' })))
    assert.equal(pane.querySelector('[data-swarm-row]') === null, true, before)
    selection().removeAllRanges()
    await cleanup()
  }
})

test('selecting a citation in a post jumps nowhere', async () => {
  const { env, pane } = await openSwarm()
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await showTab(env, pane, 'board')
  const jumped = () => el(pane, '[data-seq="1"]').getAttribute('data-focused') === 'true'
  assert.deepEqual(await selectsOnly(el(pane, '[data-seq="2"] [data-post-body] [data-seq-ref="1"]'), jumped), ONLY_THE_CLICK)
})

test('selecting on a folded post and on a Member card does nothing, and the second click of a double click folds nothing again', async () => {
  fakeFeedLayout({ clientHeight: 600, clientWidth: 360, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq === 2 ? 400 : 40) })
  const { env, pane } = await openSwarm()
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await showTab(env, pane, 'board')
  const body = el(pane, '[data-seq="2"] [data-post-body]')
  const isOpen = () => body.getAttribute('data-folded') !== 'true'
  assert.deepEqual(await selectsOnly(body, isOpen), ONLY_THE_CLICK)
  await mouse(body, { detail: 2 })
  assert.equal(isOpen(), true)
  await showTab(env, pane, 'members')
  const card = el(memberRow(pane, 'impl-1'), '[data-member-handle]')
  assert.deepEqual(await selectsOnly(card, () => pane.querySelector('[data-transcript]') !== null), ONLY_THE_CLICK)
})

test('selecting on the opened card of the Graph opens no Member', async () => {
  const { env, pane } = await openSwarm()
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await showTab(env, pane, 'graph')
  await click(el(pane, '[data-colony-cell-btn]:not([data-colony-cell-btn="hub"])'))
  const left = () => pane.querySelector('[data-colony-card]') === null
  assert.deepEqual(await selectsOnly(el(pane, '[data-colony-card-row] [data-colony-card-handle]'), left), ONLY_THE_CLICK)
})

test('the title of a thread, of a Group, of a Lane and of a group of Decisions is text: selecting it folds nothing', async () => {
  const past = { name: 'end-1', state: 'done', status: 'done', run_state: 'stopped', rule: 'latest_post_done', subagent_id: 'sa-end-1', last_post_seq: 2 }
  const groups = [{ title: 'Write the parser', members: ['impl-1'] }, { title: 'Read the old one', members: ['end-1'] }]
  const { env, pane } = await openSwarm({ swarm: { members: [...ROSTER, member('end-1', past)], member_groups: groups } })
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  const check = async (head, words) => {
    const text = nodesWith(head(), words)[0].parentElement
    const before = head().getAttribute('aria-expanded')
    assert.equal(isOn(text.firstChild), true, words)
    assert.deepEqual(await selectsOnly(text, () => head().getAttribute('aria-expanded') !== before), ONLY_THE_CLICK, words)
    await click(head()) // a script, as Enter and Space: no pointer
    assert.equal(head().getAttribute('aria-expanded'), before, `${words}: the keyboard`)
    assert.equal(head().tagName, 'BUTTON')
  }
  await check(() => el(pane, '[data-thread-card] button[aria-expanded]'), 'Parser')
  await showTab(env, pane, 'members')
  await check(() => el(pane, '[data-work-group="impl-1"] button[aria-expanded]'), 'Write the parser')
  await act(async () => env.unload())
  await cleanup()
  const lane = await openSwarm({ swarm: laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [['Login', { 'coder-1': 'working', 'rev-1': 'done' }], ['Search', { 'coder-2': 'working', 'rev-2': 'done' }]] }] }) })
  await click(el(lane.pane, '[data-swarm-row="sw1"]'))
  await lane.env.tick()
  await showTab(lane.env, lane.pane, 'members')
  await check(() => el(lane.pane, '[data-lane] button[aria-expanded]'), el(lane.pane, '[data-lane-title]').textContent)
  await act(async () => lane.env.unload())
  await cleanup()
  const { pane: decisions } = await openDecisions([decision(1), decision(2, { status: 'answered', answer: { choice: 'A', note: null }, answered_at: 1_800_000_100 })])
  await check(() => el(decisions, '[data-decisions-group="answered"] button[aria-expanded]'), 'Answered')
})

test('headings with fixed words of the pane stay labels of their buttons', async () => {
  const { env, pane } = await openSwarm({ swarm: { members: [...ROSTER, member('old-1', { killed_at: 1_800_000_100, run_state: 'killed' })] } })
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  assert.equal(el(pane, '[data-overview-section="progress"] button').matches(MARK), false)
  await showTab(env, pane, 'members')
  const heads = [...pane.querySelectorAll('[role="heading"] button[aria-expanded]')]
  assert.deepEqual([heads.length > 0, heads.some((head) => head.matches(MARK))], [true, false])
})

// == Decisions: a drag never answers ==============================================================

const IMAGES = { images: [{ k: 1, caption: 'Before' }, { k: 2, caption: 'After' }] }
const chosen = (pane) => pane.querySelector('[data-decision="1"] input[type="radio"]:checked')?.value ?? null
const withImages = (decisions, options = {}) => openDecisions(decisions, { ...options, before: (_env, api) => Object.assign(api.images, { '1:1': { mime: 'image/png', data: 'QUFB' }, '1:2': { mime: 'image/png', data: 'QkJC' } }) })
async function openForm(language) {
  const opened = await openDecisions([decision(1, IMAGES), decision(2)], { language })
  await click(el(opened.pane, '[data-decision="1"] [data-decision-control="choose"]'))
  return opened
}
const optionOf = (pane, value) => el(pane, `[data-decision="1"] input[type="radio"][value="${value}"]`).closest('label')

for (const language of LANGUAGES) {
  test(`selecting on an option marks nothing and clears nothing: on its title, its consequence and the space around (${language})`, async () => {
    for (const [name, part] of [['title', 'span > span:first-child'], ['consequence', 'span > span:last-child'], ['space around', null]]) {
      const { env, pane } = await openForm(language)
      const before = chosen(pane)
      const other = [...pane.querySelectorAll('[data-decision="1"] input[type="radio"]')].map((input) => input.value).find((value) => value !== before)
      const label = optionOf(pane, other)
      const text = part ? el(label, part) : label
      const isMarked = () => chosen(pane) !== before
      assert.deepEqual(await labelActs(label, text, isMarked, () => click(optionOf(pane, before).querySelector('input'))), ONLY_PLAIN_CLICKS, name)
      // On the option that is marked now the same drag clears nothing.
      await mouse(text, { drag: 40 })
      assert.equal(chosen(pane), other, name)
      await act(async () => env.unload())
      await cleanup()
    }
  })
}

test('a drag from the circle of an option to its text marks nothing, and a click on the circle or a key marks it', async () => {
  const { pane } = await openForm()
  const before = chosen(pane)
  const label = [...pane.querySelectorAll('[data-decision="1"] label')].find((other) => other.querySelector('input[type="radio"]') && other.querySelector('input').value !== before)
  const circle = el(label, 'input')
  await fire(circle, 'pointerdown')
  await fire(label, 'click', { clientX: 60 })
  assert.equal(chosen(pane), before)
  selection().selectAllChildren(label)
  await click(circle)
  assert.equal(chosen(pane), circle.value)
})

test('the wishes, the ways to refuse, the marks for a check and the picks of the larger view follow the same rule', async () => {
  const checked = (input) => () => input().checked
  const cases = {
    async wish({ pane }) {
      await click(el(pane, '[data-decision="1"] [data-decision-control="context"]'))
      return () => el(pane, '[data-decision-control="wish"]')
    },
    async refusal({ pane }) {
      await click(el(pane, '[data-decision="1"] [data-decision-control="refuse"]'))
      return () => el(pane, '[data-decision-control="refusal"]')
    },
    async check({ pane }) {
      await click(el(pane, '[data-decisions-bar="check"]'))
      return () => el(pane, '[data-decision="1"] [data-decision-control="check-mark"]')
    },
    async picks({ pane }) {
      await click(el(pane, '[data-decision="1"] [data-decision-control="more"]'))
      await settle()
      await click(el(pane, '[data-decision-image]'))
      await click(button(document, 'Side by side'))
      const pick = () => el(document, '[role="dialog"] label input')
      await click(pick()) // all are picked at first
      return pick
    },
  }
  for (const [name, open] of Object.entries(cases)) {
    const opened = await withImages([decision(1, IMAGES), decision(2)])
    const input = await open(opened)
    assert.equal(input().checked, false, name)
    const label = input().closest('label')
    // A radio is cleared by another one of its group.
    const reset = async () => input().checked && click(input().type === 'radio' ? el(opened.pane, `input[name="${input().name}"]:not(:checked)`) : input())
    assert.deepEqual(await labelActs(label, el(label, 'span'), checked(input), reset), ONLY_PLAIN_CLICKS, name)
    await reset()
    let turns = 0
    label.addEventListener('change', () => { turns += 1 })
    await mouse(el(label, 'span'))
    await mouse(el(input().closest('label'), 'span'), { detail: 2 })
    assert.deepEqual([input().checked, turns], [true, 1], `${name}: a double click turns it once`)
    selection().removeAllRanges()
    await act(async () => opened.env.unload())
    await cleanup()
  }
})

test('a selected title of an option holds back no click there: on the consequence, on the title, and with the selection cleared by the press', async () => {
  for (const [part, clears] of [['span > span:last-child', false], ['span > span:first-child', false], ['span > span:first-child', true]]) {
    const { env, pane } = await openForm()
    const before = chosen(pane)
    const label = [...pane.querySelectorAll('[data-decision="1"] label')].find((other) => other.querySelector('input[type="radio"]') && other.querySelector('input').value !== before)
    selection().selectAllChildren(el(label, 'span > span:first-child'))
    await mouse(el(label, part), { during: () => clears && selection().removeAllRanges() })
    assert.equal(chosen(pane), label.querySelector('input').value, `${part} ${clears}`)
    await act(async () => env.unload())
    await cleanup()
  }
})

test('text selected on one option does not hold back a click on another one', async () => {
  const { pane } = await openForm()
  const before = chosen(pane)
  const labels = [...pane.querySelectorAll('[data-decision="1"] label')].filter((label) => label.querySelector('input[type="radio"]'))
  selection().selectAllChildren(labels.find((label) => label.querySelector('input').value === before))
  const other = labels.find((label) => label.querySelector('input').value !== before)
  await mouse(other.querySelector('span'))
  assert.equal(chosen(pane), other.querySelector('input').value)
})

// == A refresh ====================================================================================

test('a selection stays while posts arrive, and nothing breaks when its text leaves the page', async () => {
  const { env, pane } = await openSwarm()
  await click(el(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  await showTab(env, pane, 'board')
  selection().setBaseAndExtent(nodesWith(el(pane, '[data-seq="1"] [data-post-body]'), 'Start')[0], 0, nodesWith(el(pane, '[data-seq="2"] [data-post-body]'), 'parser')[0], 5)
  const words = selection().toString()
  await env.tick()
  assert.equal(selection().toString(), words, 'no news')
  env.backend.addPost('sw1', { author: 'impl-1', text: 'One more' })
  await env.tick()
  assert.equal(el(pane, '[data-seq="3"] [data-post-body]').textContent, 'One more')
  assert.equal(selection().toString(), words, 'a new post')
  await showTab(env, pane, 'members')
  await mouse(el(memberRow(pane, 'impl-1'), '[data-member-handle]'))
  assert.equal(pane.querySelector('[data-transcript]') !== null, true, 'a plain click after that')
})
