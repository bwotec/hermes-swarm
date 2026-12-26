// The last action of a working Member and its age, in the same words in Members, on the Running row, in the tooltip
// of the Team tile and on the Colony card; and the start screen that leaves at the first step of a worker.
// Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { WALL_START_SECONDS as NOW, absent, act, cleanup, click, button, fakeBackend, member, memberRow, mount, openPane, run, setup, settle, showRetired, textOf, type, unmount } from './harness.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const TABS = ['members', 'overview', 'graph']
const lead = () => member('coordinator', { role: 'coordinator', status: 'idle', state: 'lead' })
const coder = (over = {}) => member('coder-1', { option_hint: 'code', rule: 'run_active', state: 'working', ...over })
const verifier = (posts) => member('verifier-1', { role: 'verifier', run_state: 'stopped', status: 'queued', state: 'queued', last_post_seq: posts.findIndex((post) => post.author === 'verifier-1') + 1 || null })
const open = (over = {}) => run('coder-1', { started_at: T + 100, ...over })
const edited = { kind: 'edit', at: NOW - 180 }
const editedRun = open({ last_activity_at: NOW - 180 })
const fresh = { kind: null, at: null }
const PLAN = { goal: 'Ship', threads: [{ title: 'Work', tasks: [{ title: 'Parser', owner: 'coder-1' }] }] }

/** The pane of one Swarm on an engine that sends the last action (`on`), or on one that does not. */
async function openSwarm({ on = true, language = 'en', members = [coder()], posts = [], state, ...swarm }) {
  const backend = fakeBackend({ language, swarms: [{ id: 'sw1', title: 'Ship', plan: PLAN, state, members: [lead(), verifier(posts), ...members], posts, ...swarm }] })
  const { overview } = backend
  backend.overview = (record) => {
    const sent = overview(record)
    if (!backend.on) return sent
    const actionOf = new Map(record.members.map((m) => [m.name, m.last_action]))
    return { ...sent, actions: true, members: sent.members.map((row) => (actionOf.get(row.name) ? { ...row, last_action: actionOf.get(row.name) } : row)) }
  }
  backend.on = on
  const env = await setup({ backend })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.advance(0)
  return { env, pane, backend }
}
const poll = async (env) => {
  await act(async () => {
    for (const timer of env.liveIntervals().filter((t) => t.ms > 1000)) await timer.fn()
  })
  await settle()
}
const show = (pane, tab) => click(pane.querySelector(`[data-tab="${tab}"]`))
const words = (root, selector) => root.querySelector(selector) ? textOf(root.querySelector(selector)) : null

/** The last line of the tooltip of `coder-1`'s tile, as the host mounts it outside the pane: null when the
 *  tooltip has no line of its own for the last action. */
async function tileTip(env, pane) {
  env.fake.tipLabels = []
  await show(pane, 'members')
  await show(pane, 'overview')
  const labels = env.fake.tipLabels
  env.fake.tipLabels = null
  for (const label of labels.reverse()) {
    const box = await mount(label)
    const text = textOf(box)
    const line = box.querySelector('[data-member-action]')
    const own = line ? [line.style.display, textOf(line)] : null
    await unmount(box)
    if (!text.startsWith('Coder · @coder-1 · ')) continue
    if (own) assert.deepEqual([own[0], text.endsWith(` ${own[1]}`)], ['block', true])
    return own && own[1]
  }
  return null
}

/** What each place says of the last action of `coder-1`: null where it says nothing. */
async function places({ env, pane }) {
  await show(pane, 'members')
  const members = words(memberRow(pane, 'coder-1') ?? pane, '[data-member-activity]')
  await show(pane, 'overview')
  const running = words(pane, '[data-running-row] [data-member-action]')
  const tip = await tileTip(env, pane)
  await show(pane, 'graph')
  if (absent(pane, '[data-colony-card="job:Coder"]')) await click(pane.querySelector('[data-colony-cell-btn="job:Coder"]'))
  const card = words(pane, '[data-colony-card-row="coder-1"] [data-member-action]')
  return { members, running, team: tip, card }
}
const everywhere = (text) => ({ members: text, running: text, team: text, card: text })
const NOWHERE = everywhere(null)

const LINES = {
  en: { age: 'Last active 3 min ago', edit: 'Last active 3 min ago · edit', contact: 'Last contacted by Verifier @verifier-1 · #1' },
  'pt-BR': { age: 'Última atividade há 3 min', edit: 'Última atividade há 3 min · edição', contact: 'Último contato de Verifier @verifier-1 · #1' },
}
const KINDS = {
  en: { read: 'read', edit: 'edit', run: 'command', search: 'search', delegate: 'delegation', board: 'Board', other: 'other tool' },
  'pt-BR': { read: 'leitura', edit: 'edição', run: 'comando', search: 'busca', delegate: 'delegação', board: 'Board', other: 'outra ferramenta' },
}
const ASK = { author: 'verifier-1', text: '@coder-1 Look at the empty line.' }

for (const [language, line] of Object.entries(LINES)) {
  test(`${language}: the four places say the last action and its age in the same words`, async () => {
    assert.deepEqual(await places(await openSwarm({ language, members: [coder({ last_action: edited })], runs: [editedRun] })), everywhere(line.edit))
  })

  test(`${language}: an action recorded while the setting was off has its age and no kind`, async () => {
    assert.deepEqual(await places(await openSwarm({ language, members: [coder({ last_action: { ...edited, kind: null } })], runs: [editedRun] })), everywhere(line.age))
  })

  test(`${language}: before the first step the four places say who contacted the Member last`, async () => {
    assert.deepEqual(await places(await openSwarm({ language, members: [coder({ last_action: fresh })], runs: [open()], posts: [ASK] })), everywhere(line.contact))
  })

  test(`${language}: each kind has its noun`, async () => {
    const { env, pane, backend } = await openSwarm({ language, members: [coder({ last_action: edited })], runs: [editedRun] })
    await show(pane, 'members')
    const said = {}
    for (const kind of Object.keys(KINDS[language])) {
      backend.swarm('sw1').members.find((m) => m.name === 'coder-1').last_action = { ...edited, kind }
      await poll(env)
      said[kind] = words(pane, '[data-member-activity]').split(' · ')[1]
    }
    assert.deepEqual(said, KINDS[language])
  })
}

test('a kind that this pane does not know shows the age alone, never the raw word', async () => {
  assert.deepEqual(await places(await openSwarm({ members: [coder({ last_action: { ...edited, kind: 'some_later_kind' } })], runs: [editedRun] })), everywhere(LINES.en.age))
})

test('without the fields the four places are those of today', async () => {
  for (const over of [{ on: false }, { on: false, members: [coder({ last_action: edited })] }]) {
    const view = await openSwarm({ members: [coder()], runs: [editedRun], posts: [ASK], ...over })
    assert.deepEqual(await places(view), { ...NOWHERE, members: LINES.en.age })
    await show(view.pane, 'overview')
    assert.equal(view.pane.querySelector('[data-team-tile="coder-1"]').parentElement.getAttribute('data-tip').startsWith('Coder · @coder-1 · '), true)
    await cleanup()
  }
})

test('the age ticks in each place without a request', async () => {
  const { env, pane } = await openSwarm({ members: [coder({ last_action: edited })], runs: [editedRun] })
  for (const [tab, selector] of [['members', '[data-member-activity]'], ['overview', '[data-running-row] [data-member-action]'], ['graph', '[data-colony-card-row] [data-member-action]']]) {
    await show(pane, tab)
    if (tab === 'graph') await click(pane.querySelector('[data-colony-cell-btn="job:Coder"]'))
    const before = words(pane, selector)
    env.clearCalls()
    await env.advance(60_000)
    env.clearCalls()
    await env.fireIntervals(1000)
    const minute = TABS.indexOf(tab) + 3
    assert.deepEqual([before, words(pane, selector), env.calls.length], [`Last active ${minute} min ago · edit`, `Last active ${minute + 1} min ago · edit`, 0], tab)
  }
})

test('a row that turns Stuck loses the kind at that poll, and Members keeps the age', async () => {
  const view = await openSwarm({ members: [coder({ last_action: edited })], runs: [editedRun], posts: [ASK] })
  await show(view.pane, 'members')
  assert.equal(words(view.pane, '[data-member-activity]'), LINES.en.edit)
  const row = view.backend.swarm('sw1').members.find((m) => m.name === 'coder-1')
  Object.assign(row, { status: 'needs_attention', rule: 'run_unconfirmed', state: 'must_act', state_reason: 'silent_run', last_action: undefined })
  await poll(view.env)
  assert.equal(words(view.pane, '[data-member-activity]'), LINES.en.age)
  assert.deepEqual(await places(view), { ...NOWHERE, members: LINES.en.age })
})

test('a closed or abandoned Swarm and a retired Member show no line, and today\'s age only with the setting off', async () => {
  const retired = { run_state: 'killed', killed_at: T + 300, status: 'done', rule: 'member_killed', state: 'retired' }
  const cases = {
    closed: { state: 'closed', members: [coder({ last_action: edited })] },
    abandoned: { state: 'abandoned', members: [coder({ last_action: edited })] },
    retired: { members: [coder({ ...retired, last_action: edited })] },
  }
  for (const [name, spec] of Object.entries(cases)) {
    for (const on of [true, false]) {
      const { pane } = await openSwarm({ on, runs: [editedRun], posts: [ASK], ...spec })
      assert.equal(absent(pane, '[data-member-action]'), true, `${name} Overview`)
      await show(pane, 'members')
      if (name === 'retired') await click(pane.querySelector('[data-member-group="retired"] button'))
      assert.equal(words(memberRow(pane, 'coder-1'), '[data-member-activity]'), on ? null : LINES.en.age, `${name} ${on}`)
      await show(pane, 'graph')
      await showRetired(pane)
      await click(pane.querySelector('[data-colony-cell-btn="job:Coder"]'))
      assert.equal(absent(pane, '[data-member-action]'), true, `${name} Colony`)
      await cleanup()
    }
  }
})

test('Replay shows no action, only who contacted the Member after its own last post, and the live card shows the action again', async () => {
  const { env, pane } = await openSwarm({ members: [coder({ last_action: edited, last_post_seq: 2 })], runs: [editedRun], posts: [ASK, { author: 'coder-1', text: 'On it' }] })
  await show(pane, 'graph')
  await env.tick()
  const openCard = async () => {
    if (absent(pane, '[data-colony-card="job:Coder"]')) await click(pane.querySelector('[data-colony-cell-btn="job:Coder"]'))
    return words(pane, '[data-colony-card-row="coder-1"] [data-member-action]')
  }
  assert.equal(await openCard(), LINES.en.edit)
  for (const [k, line] of [['1', LINES.en.contact], ['2', null]]) {
    await type(pane.querySelector('[data-replay-slider]'), k)
    assert.equal(await openCard(), line, k)
    assert.equal(absent(pane, '[data-colony-card-row="coder-1"]'), false, k)
  }
  await click(pane.querySelector('[data-replay-control="live"]'))
  assert.equal(await openCard(), LINES.en.edit)
})

// Post number n of a Swarm is made at T + n, and the Run starts at T + 100.
const own = { author: 'coder-1', text: '[done] First part' }
const noise = (n) => Array.from({ length: n }, () => ({ author: 'coordinator', text: 'note' }))
const contacts = [
  ['a resumed Member shows the post that came after its own last one', [ASK, own, ASK], 'Last contacted by Verifier @verifier-1 · #3'],
  ['one resumed without a post shows no line', [ASK, own], null],
  ['a brief counts', [{ kind: 'brief', author: 'coordinator', text: '@coder-1 @coordinator Do it' }], 'Last contacted by Coordinator @coordinator · #1'],
  ['the newest of two posts counts', [{ author: 'coordinator', text: '@coder-1 first' }, ASK, ...noise(3)], 'Last contacted by Verifier @verifier-1 · #2'],
  ['a post to everyone names nobody', [{ author: 'coordinator', text: '@all stop' }], null],
  ['its own mention, a system post and a control post do not count', [{ author: 'coder-1', text: '@coder-1 me' }, { ...ASK, kind: 'system' }, { ...ASK, kind: 'control' }], null],
  ['a post after the start of the Run does not count', [ASK, ...noise(120), { author: 'coordinator', text: '@coder-1 later' }], 'Last contacted by Verifier @verifier-1 · #1'],
  ['a post that is not loaded gives no line', [ASK, ...noise(205)], null],
]
for (const [title, posts, expected] of contacts) {
  test(`before the first step: ${title}`, async () => {
    const { env, pane, backend } = await openSwarm({ members: [coder({ last_action: fresh })], runs: [open()], posts })
    await show(pane, 'members')
    assert.equal(env.paths().some((path) => path.includes('/messages')), false)
    assert.equal(words(pane, '[data-member-activity]'), expected)
    // The first step ends it.
    const swarm = backend.swarm('sw1')
    swarm.members.find((m) => m.name === 'coder-1').last_action = edited
    swarm.runs[0].last_activity_at = edited.at
    swarm.rev += 1
    await poll(env)
    assert.equal(words(pane, '[data-member-activity]'), LINES.en.edit)
  })
}

test('no line while newer posts are missing: one of them can be the last contact', async () => {
  const { env, pane, backend } = await openSwarm({ members: [coder({ last_action: fresh })], runs: [open({ started_at: T + 400 })], posts: [ASK] })
  await show(pane, 'members')
  assert.equal(words(pane, '[data-member-activity]'), LINES.en.contact)
  backend.addPosts('sw1', 220)
  backend.addPost('sw1', { author: 'coordinator', text: '@coder-1 newer' })
  const { handle } = backend
  // The first page of 200 posts arrives, and the second one fails.
  backend.handle = (path, opts) => {
    if (path.includes('since=201')) throw new Error('down')
    return handle(path, opts)
  }
  await poll(env)
  assert.equal(words(pane, '[data-member-activity]'), null)
  backend.handle = handle
  await poll(env)
  assert.equal(words(pane, '[data-member-activity]'), 'Last contacted by Coordinator @coordinator · #222')
})

test('no line without an open Run', async () => {
  const { pane } = await openSwarm({ members: [coder({ last_action: fresh })], runs: [], posts: [ASK] })
  await show(pane, 'members')
  assert.equal(words(pane, '[data-member-activity]'), null)
})

test('the start screen leaves at the first step of a worker, with the setting on only', async () => {
  const started = (pane) => !absent(pane, '[data-overview-start]')
  for (const on of [true, false]) {
    const { env, pane, backend } = await openSwarm({ on, members: [coder({ last_action: fresh })], runs: [open()] })
    assert.equal(started(pane), true, `${on}: a Run without a step`)
    const swarm = backend.swarm('sw1')
    swarm.runs.push({ ...run('coordinator', { id: 2, started_at: T + 100, last_activity_at: NOW }) })
    swarm.rev += 1
    await poll(env)
    assert.equal(started(pane), true, `${on}: a step of the Lead`)
    swarm.runs[0].last_activity_at = NOW
    swarm.rev += 1
    await poll(env)
    assert.equal(started(pane), !on, `${on}: the first step`)
    if (on) assert.equal(env.liveTimeouts().filter((t) => t.ms > 1000).length, 0, 'its 30 s timer is gone')
    await env.advance(30_000)
    assert.equal(started(pane), false, `${on}: 30 s`)
    await cleanup()
  }
})

test('with the setting on and no step the start screen still leaves after 30 s', async () => {
  const { env, pane } = await openSwarm({ members: [coder({ last_action: fresh })], runs: [open()] })
  await env.advance(29_999)
  assert.equal(absent(pane, '[data-overview-start]'), false)
  await env.advance(1)
  assert.equal(absent(pane, '[data-overview-start]'), true)
})
