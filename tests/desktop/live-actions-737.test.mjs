// What a Member does now: a tool that runs since a time, or its last result, in the same words in Members, on the
// Running row, in the tooltip of the Team tile and on the Colony card.
// Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { WALL_START_SECONDS as NOW, absent, button, cleanup, click, fakeBackend, member, memberRow, mount, openPane, run, setup, textOf, unmount } from './harness.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const SINCE = NOW - 240 // 05:06 in the fixed zone of the harness
const PLAN = { goal: 'Ship', threads: [{ title: 'Work', tasks: [{ title: 'Parser', owner: 'coder-1' }] }] }
const edited = { kind: 'edit', at: NOW - 180 }
const working = (over = {}) => member('coder-1', { option_hint: 'code', rule: 'run_active', state: 'working', last_action: edited, ...over })
const stuck = () => member('coder-1', { option_hint: 'code', rule: 'run_unconfirmed', status: 'needs_attention', state: 'must_act', state_reason: 'silent_run', silent_after_seconds: 600 })
const running = (over = {}) => ({ running: { kind: 'run', since: SINCE, ...over } })

/** The pane of one Swarm whose engine says what `coder-1` does now: `backend.live` is that word. */
async function openSwarm({ live = null, language = 'en', coder = working(), state } = {}) {
  const members = [member('coordinator', { role: 'coordinator', status: 'idle', state: 'lead' }), coder]
  const backend = fakeBackend({ language, swarms: [{ id: 'sw1', title: 'Ship', plan: PLAN, state, members, posts: [{ text: 'first' }], runs: [run('coder-1', { started_at: NOW - 500, last_activity_at: NOW - 180 })] }] })
  const { overview, detail } = backend
  backend.overview = (record) => {
    const sent = overview(record)
    const byName = new Map(record.members.map((m) => [m.name, m]))
    const extra = ({ last_action, state_reason, silent_after_seconds }) => JSON.parse(JSON.stringify({ last_action, state_reason, silent_after_seconds }))
    return { ...sent, actions: true, members: sent.members.map((row) => ({ ...row, ...extra(byName.get(row.name)) })) }
  }
  backend.live = live
  backend.detail = (...args) => ({ ...detail.apply(backend, args), ...(backend.live ? { live_actions: { 'coder-1': backend.live } } : {}) })
  const env = await setup({ backend })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.advance(0)
  return { env, pane, backend }
}
const show = (pane, tab) => click(pane.querySelector(`[data-tab="${tab}"]`))
const words = (root, selector) => (root.querySelector(selector) ? textOf(root.querySelector(selector)) : null)
const news = async (env) => {
  await env.news()
}

async function tileTip(env, pane) {
  env.fake.tipLabels = []
  await show(pane, 'members')
  await show(pane, 'overview')
  const labels = env.fake.tipLabels
  env.fake.tipLabels = null
  for (const label of labels.reverse()) {
    const box = await mount(label)
    const [text, line] = [textOf(box), words(box, '[data-member-action]')]
    await unmount(box)
    if (text.includes('@coder-1 · ')) return line
  }
  return null
}

/** What each place says `coder-1` does: null where it says nothing. */
async function places({ env, pane }) {
  await show(pane, 'members')
  const members = words(memberRow(pane, 'coder-1') ?? pane, '[data-member-activity]')
  await show(pane, 'overview')
  const row = words(pane, '[data-running-row] [data-member-action]')
  const team = await tileTip(env, pane)
  await show(pane, 'graph')
  if (absent(pane, '[data-colony-card="job:Coder"]')) await click(pane.querySelector('[data-colony-cell-btn="job:Coder"]'))
  return { members, row, team, card: words(pane, '[data-colony-card-row="coder-1"] [data-member-action]') }
}
const everywhere = (text) => ({ members: text, row: text, team: text, card: text })

const LINES = {
  en: { runs: 'Running since 5:06 AM · command', bare: 'Running since 5:06 AM', silent: 'Started at 5:06 AM, no result since · command', done: 'Last active 1 min ago · read', stored: 'Last active 3 min ago · edit' },
  'pt-BR': { runs: 'Em execução desde 05:06 · comando', bare: 'Em execução desde 05:06', silent: 'Começou às 05:06, sem resultado desde então · comando', done: 'Última atividade há 1 min · leitura', stored: 'Última atividade há 3 min · edição' },
}
const plain = (value) => JSON.parse(JSON.stringify(value).replaceAll('\u202f', ' '))

for (const [language, line] of Object.entries(LINES)) {
  test(`${language}: the four places say that a tool runs and since when`, async () => {
    assert.deepEqual(plain(await places(await openSwarm({ language, live: running() }))), everywhere(line.runs))
  })

  test(`${language}: after the result they say the last action, newer than the one of the store`, async () => {
    const live = { done: { kind: 'read', at: NOW - 60 } }
    assert.deepEqual(await places(await openSwarm({ language, live })), everywhere(line.done))
  })

  test(`${language}: a tool that runs wins over the last result`, async () => {
    const live = { ...running(), done: { kind: 'read', at: NOW - 60 } }
    assert.deepEqual(plain(await places(await openSwarm({ language, live }))), everywhere(line.runs))
  })

  test(`${language}: a Stuck Member keeps its word, and its line says what started and gave no result`, async () => {
    const view = await openSwarm({ language, coder: stuck(), live: running() })
    const said = plain(await places(view))
    assert.deepEqual([said.members, said.team, said.card], [line.silent, line.silent, line.silent])
    await show(view.pane, 'members')
    assert.match(textOf(memberRow(view.pane, 'coder-1')), language === 'en' ? /Stuck/ : /Travado/)
  })
}

test('a kind that this pane does not know leaves the time alone', async () => {
  assert.deepEqual(plain(await places(await openSwarm({ live: running({ kind: 'some_later_kind' }) }))), everywhere(LINES.en.bare))
})

test('a tool that started on another day says the day', async () => {
  const { members } = await places(await openSwarm({ live: running({ since: NOW - 86400 }) }))
  assert.equal(plain(members), 'Running since 1/14/27, 5:10 AM · command')
  const silent = await places(await openSwarm({ language: 'pt-BR', coder: stuck(), live: running({ since: NOW - 86400 }) }))
  assert.equal(plain(silent.members), 'Começou em 14/01/2027, 05:10, sem resultado desde então · comando')
})

test('an older engine, or one with the setting off, shows what the row has', async () => {
  assert.deepEqual(await places(await openSwarm()), everywhere(LINES.en.stored))
})

test('a post of the past does not say what runs now, and the last post says it again', async () => {
  const view = await openSwarm({ live: running() })
  const line = () => words(view.pane, '[data-colony-card-row="coder-1"] [data-member-action]')
  assert.equal(plain(await places(view)).card, LINES.en.runs)
  await click(view.pane.querySelector('[data-replay-control="back"]'))
  assert.equal(absent(view.pane, '[data-colony-card-row="coder-1"]'), false, 'the card is still open')
  assert.equal(line(), null)
  await click(view.pane.querySelector('[data-replay-control="live"]'))
  assert.equal(plain(line()), LINES.en.runs)
})

test('a Swarm that ended has no such line', async () => {
  const { members, row, team } = await places(await openSwarm({ live: running(), state: 'closed' }))
  assert.deepEqual([members, row, team], [null, null, null])
})

test('an answer that says nothing changed still moves the line, and takes it away', async () => {
  const { env, pane, backend } = await openSwarm({ live: running() })
  await show(pane, 'members')
  const said = () => plain(words(memberRow(pane, 'coder-1'), '[data-member-activity]'))
  assert.equal(said(), LINES.en.runs)
  backend.live = { done: { kind: 'read', at: NOW - 60 } }
  await news(env)
  assert.equal(said(), LINES.en.done)
  backend.live = null
  await news(env)
  assert.equal(said(), LINES.en.stored)
})

test('the same word again draws nothing, and a new one keeps the line, its place and the focus', async () => {
  const { env, pane, backend } = await openSwarm({ live: running() })
  await show(pane, 'members')
  const row = memberRow(pane, 'coder-1')
  const line = row.querySelector('[data-member-activity]')
  const focus = pane.querySelector('[data-tab="members"]')
  focus.focus()
  const style = line.getAttribute('style')
  let changes = 0
  const watch = new row.ownerDocument.defaultView.MutationObserver((list) => (changes += list.length))
  watch.observe(pane, { subtree: true, childList: true, attributes: true, characterData: true })
  await news(env)
  assert.equal(changes, 0)
  backend.live = { done: { kind: 'read', at: NOW - 60 } }
  await news(env)
  watch.disconnect()
  const now = memberRow(pane, 'coder-1').querySelector('[data-member-activity]')
  assert.equal(now === line, true, 'the same element')
  assert.equal(now.getAttribute('style'), style)
  assert.equal(row.ownerDocument.activeElement === focus, true)
})

test('a line that changes each second keeps one row, and the still one of a Stuck Member shows all of it', async () => {
  for (const [spec, isOneRow] of [[{ live: running() }, true], [{ live: { done: edited } }, true], [{ coder: stuck(), live: running() }, false]]) {
    const { pane } = await openSwarm(spec)
    await show(pane, 'members')
    const lines = [memberRow(pane, 'coder-1').querySelector('[data-member-activity]')]
    await show(pane, 'graph')
    await click(pane.querySelector('[data-colony-cell-btn="job:Coder"]'))
    lines.push(pane.querySelector('[data-colony-card-row="coder-1"] [data-member-action]'))
    for (const { style } of lines) assert.deepEqual([style.whiteSpace === 'nowrap', style.textOverflow === 'ellipsis', style.display], [isOneRow, isOneRow, 'block'])
    await cleanup()
  }
})

test('where a line is cut, its tooltip has all of it and follows each change, and a reader gets the whole text', async () => {
  const { env, pane, backend } = await openSwarm({ language: 'pt-BR', live: { done: { kind: 'other', at: NOW - 60 } } })
  const whole = 'Última atividade há 1 min · outra ferramenta'
  await show(pane, 'graph')
  await click(pane.querySelector('[data-colony-cell-btn="job:Coder"]'))
  const card = pane.querySelector('[data-colony-card-row="coder-1"] [data-member-action]')
  assert.deepEqual([card.title, textOf(card)], [whole, whole])
  await show(pane, 'members')
  const line = () => memberRow(pane, 'coder-1').querySelector('[data-member-activity]')
  assert.deepEqual([line().title, textOf(line()), line().hasAttribute('aria-label'), line().hasAttribute('aria-hidden')], [whole, whole, false, false])
  await env.advance(60_000)
  await env.fireIntervals(1000)
  assert.equal(line().title, 'Última atividade há 2 min · outra ferramenta')
  backend.live = running()
  await env.news()
  assert.equal(plain(line().title), LINES['pt-BR'].runs)
})

test('no reader is told each change, and nothing in the line moves', async () => {
  const { pane } = await openSwarm({ live: running() })
  for (const [tab, selector] of [['members', '[data-member-activity]'], ['overview', '[data-running-row] [data-member-action]']]) {
    await show(pane, tab)
    const line = pane.querySelector(selector)
    assert.equal(line.closest('[aria-live], [role="status"], [role="alert"], [role="log"]') === null, true, tab)
    assert.doesNotMatch(line.getAttribute('style') ?? '', /animation|transition/)
  }
})
