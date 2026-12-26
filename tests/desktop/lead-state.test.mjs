// What the Lead does: the line under the title on every tab, the list, the other places that name the Lead, and the
// status chip, which stays as short as its label. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, cleanup, click, member, memberRow, mount, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const { formatShortTime } = await import(pathToFileURL(PLUGIN_PATH).href)
const NOW = 1_800_000_600
const SINCE = NOW - 900
const at = (language, seconds = SINCE) => formatShortTime(seconds, NOW, language)
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const TABS = ['overview', 'board', 'decisions', 'members', 'graph', 'history']

const COPY = {
  en: {
    working: 'Lead working',
    waiting: 'The Lead waits for your answer',
    idle: (time) => `Lead idle since ${time}`,
    idleLong: 'Lead idle',
    open: 'The Lead waits for your answer. Open the chat',
    you: 'Needs you',
    attention: 'Needs attention',
    active: 'Active',
    running: '1 running',
    chipRunning: 'Swarm: 1 running',
    call: 'Your call',
    decisions: '2 decisions in Ship',
  },
  'pt-BR': {
    working: 'Lead trabalhando',
    waiting: 'O Lead espera sua resposta',
    idle: (time) => `Lead parado desde ${time}`,
    idleLong: 'Lead parado',
    open: 'O Lead espera sua resposta. Abrir o chat',
    you: 'Precisa de você',
    attention: 'Precisa de atenção',
    active: 'Ativo',
    running: '1 em execução',
    chipRunning: 'Swarm: 1 em execução',
    call: 'Sua decisão',
    decisions: '2 decisões em Ship',
  },
}

const lead = () => member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active', state: 'lead' })
const done = () => member('impl-1', { run_state: 'stopped', status: 'done', rule: 'reported_done', state: 'done' })
const works = () => member('impl-1', { run_state: 'running', status: 'working', rule: 'run_active', state: 'working' })
const swarm = (id, title, rest = {}) => ({ id, title, members: [lead(), done()], posts: [{ text: 'hi' }], lead_session_id: `chat-${id}`, ...rest })
const does = (state, since = SINCE) => ({ lead_activity: { state, since } })

/** `setup` where the engine adds `facts[id]` to its answers. `env.say(id, facts)` changes them without a new revision. */
async function setupFacts(facts, { swarms = Object.keys(facts).map((id) => swarm(id, `Swarm ${id}`)), ...options } = {}) {
  const env = await setup({ swarms, ...options })
  const { summary, detail } = env.backend
  env.backend.summary = (s) => ({ ...summary(s), ...facts[s.id] })
  env.backend.detail = (s, query) => {
    const { lead_activity: activity, lead_ended: ended } = facts[s.id] ?? {}
    return { ...detail(s, query), ...(activity ? { lead_activity: activity } : {}), ...(ended === undefined ? {} : { lead_ended: ended }) }
  }
  env.say = (id, next) => {
    facts[id] = next
    return env.tick()
  }
  return env
}

const openSwarm = async (env, id = 'sw1') => {
  const pane = await openPane(env)
  await click(pane.querySelector(`[data-swarm-row="${id}"]`))
  await env.tick()
  return pane
}
const now = (pane) => pane.querySelector('[data-swarm-header] [data-lead-now]')
const tab = (pane, id) => pane.querySelector(`[data-tab="${id}"]`)
const row = (pane, id) => pane.querySelector(`[data-swarm-row="${id}"]`)

for (const language of ['en', 'pt-BR']) {
  const copy = COPY[language]
  test(`the line under the title says on every tab what the Lead does, without a new revision (${language})`, async () => {
    const env = await setupFacts({ sw1: {} }, { language })
    const pane = await openSwarm(env)
    assert.equal(absent(pane, '[data-lead-now]'), true, 'before its first turn, and with an older engine')
    for (const [state, words] of [['working', copy.working], ['waiting', copy.waiting], ['idle', copy.idle(at(language))]]) {
      await env.say('sw1', does(state))
      for (const id of TABS) {
        await click(tab(pane, id))
        assert.deepEqual([now(pane).getAttribute('data-lead-now'), textOf(now(pane))], [state, words], id)
      }
      assert.equal(pane.querySelectorAll('[data-lead-now] button').length, state === 'waiting' ? 1 : 0, 'only a wait calls the operator')
      assert.equal(now(pane).querySelector('[title]').getAttribute('title').includes(at(language)), true, 'since when')
    }
    await env.say('sw1', does('idle', null))
    assert.equal(textOf(now(pane)), copy.idleLong, 'the process is gone and nobody knows since when')
  })

  test(`a waiting Lead is loud, and its words open the chat (${language})`, async () => {
    const env = await setupFacts({ sw1: does('waiting') }, { language })
    const pane = await openSwarm(env)
    const button = now(pane).querySelector('button')
    assert.equal(button.style.background, ATTENTION)
    assert.equal(button.getAttribute('aria-label'), copy.open)
    await click(button)
    assert.equal(env.fake.openedSessions.at(-1).sessionId, 'chat-sw1')
  })

  test(`the list calls the operator for a waiting Lead, and says the two quiet states where nobody runs (${language})`, async () => {
    const env = await setupFacts(
      { sw1: does('waiting'), sw2: does('idle'), sw3: does('working'), sw4: does('idle'), sw5: {} },
      { language, swarms: ['sw1', 'sw2', 'sw3', 'sw4', 'sw5'].map((id) => swarm(id, id, id === 'sw4' ? { members: [lead(), works()] } : {})) },
    )
    const pane = await openPane(env)
    await env.tick()
    assert.equal(textOf(row(pane, 'sw1').querySelector('[data-needs-you]')), copy.you)
    const word = (id) => textOf(row(pane, id).querySelector('[data-row-state]'))
    assert.deepEqual([word('sw2'), word('sw3'), word('sw5')], [copy.idle(at(language)), copy.working, copy.active])
    assert.match(textOf(row(pane, 'sw4')), new RegExp(copy.running), 'a Member runs: it is their turn')
    assert.equal(textOf(row(pane, 'sw4')).includes(copy.idleLong), false)
    await click(pane.querySelector('[data-list-filter="action"]'))
    const reasons = [...pane.querySelectorAll('[data-row-reason]')]
    assert.deepEqual(reasons.map(textOf), [copy.waiting])
    await click(reasons[0])
    assert.equal(env.fake.openedSessions.length, 1, 'the reason opens the chat, where the form is')
  })

  test(`the chip is as short as its label, and its tooltip and its name say why (${language})`, async () => {
    const env = await setupFacts({ sw1: {} }, { language, swarms: [swarm('sw1', 'Ship', { members: [lead(), works()] })] })
    const chip = await mount(env.contribution('statusBar.right').render())
    await env.tick()
    const button = () => chip.querySelector('button')
    for (const state of ['working', 'idle']) {
      await env.say('sw1', does(state))
      assert.deepEqual([textOf(button()), button().hasAttribute('title'), button().hasAttribute('aria-label')], [copy.chipRunning, false, false], state)
    }
    await env.say('sw1', does('waiting'))
    assert.deepEqual([textOf(button()), button().getAttribute('title')], [copy.you, `Ship: ${copy.waiting}`])
    assert.equal(button().getAttribute('aria-label'), `${copy.you}. Ship: ${copy.waiting}`, 'the name begins with the words that show')
    env.backend.swarm('sw1').rev += 1
    await env.say('sw1', { ...does('waiting'), open_decisions: 2 })
    assert.deepEqual([textOf(button()), button().getAttribute('title')], [copy.you, `Ship: ${copy.waiting}\n${copy.decisions}`], 'the form first: it can expire')
    env.backend.swarm('sw1').rev += 1
    await env.say('sw1', { failed_members: 1 })
    assert.equal(textOf(button()), copy.attention, 'no other reason stands beside the label either')
    await env.say('sw1', { ...does('idle'), open_decisions: 2 })
    assert.equal(button().getAttribute('title'), copy.decisions)
    assert.deepEqual([textOf(button()), button().getAttribute('aria-label')], [`${copy.call} (2)`, `${copy.call}. ${copy.decisions}`], 'the number and the Swarm, as the tooltip')
  })
}

test('Members no longer says that an idle Lead works', async () => {
  const env = await setupFacts({ sw1: does('idle') })
  const pane = await openSwarm(env)
  await click(tab(pane, 'members'))
  const said = async (facts) => {
    await env.say('sw1', facts)
    return textOf(memberRow(pane, 'coordinator'))
  }
  assert.match(await said(does('idle')), /Idle/)
  assert.doesNotMatch(await said(does('idle')), /Working/)
  assert.match(await said(does('working')), /Working/)
  assert.match(await said(does('waiting')), /Waiting for you/)
  assert.match(await said({}), /Working/, 'an older engine: as before')
})

test('a wait has no second mark on the Overview, and a failed Member keeps its ring beside it', async () => {
  const env = await setupFacts({ sw1: does('waiting') })
  const pane = await openSwarm(env)
  const mark = () => pane.querySelector('[role="tablist"] [data-action-mark]')?.getAttribute('data-action-mark') ?? null
  assert.equal(mark(), null)
  env.backend.swarm('sw1').rev += 1
  await env.say('sw1', { ...does('waiting'), failed_members: 1 })
  assert.equal(mark(), 'lead')
})

test('a form is loud once, in the header: the Lead card keeps the words, and a Stall that needs you keeps its badge', async () => {
  const plan = { goal: { title: 'Ship it' }, stage: { name: 'Review', position: 3, total: 3 } }
  const posted = { ...done(), last_post_seq: 1 } // before that the Overview is the start guide
  const swarms = [swarm('sw1', 'Ship', { plan, members: [lead(), posted], posts: [{ author: 'impl-1', text: 'Ready' }] })]
  const env = await setupFacts({ sw1: { ...does('waiting'), open_decisions: 2 } }, { swarms })
  const pane = await openSwarm(env)
  const card = () => pane.querySelector('[data-team-lead]')
  const loud = () => [now(pane).querySelectorAll('button').length, card().querySelectorAll('[data-needs-you]').length]
  assert.deepEqual(loud(), [1, 0])
  assert.equal(card().getAttribute('aria-label'), 'Coordinator · Needs you')
  assert.match(textOf(card()), /Coordinator · Needs you/)
  assert.equal(textOf(pane.querySelector('[data-overview-stage]')), 'Review, stage 3 of 3')
  await env.say('sw1', does('idle'))
  env.backend.setStall('sw1', { stalled: true, reason: 'stopped_with_handoff', next_actor: 'coordinator', needs_you: true })
  await env.tick()
  assert.deepEqual(loud(), [0, 2], 'the badge and the mark on the ant')
})

test('the hub of the Colony shows its count while the Lead waits in a form, and warns for a Stall that needs you', async () => {
  const env = await setupFacts({ sw1: does('waiting') })
  const pane = await openSwarm(env)
  await click(tab(pane, 'graph'))
  const hub = () => textOf(pane.querySelector('[data-colony-label="hub"]'))
  assert.doesNotMatch(hub(), /needs you/i)
  env.backend.setStall('sw1', { stalled: true, reason: 'stopped_with_handoff', next_actor: 'coordinator', needs_you: true })
  await env.say('sw1', does('idle'))
  assert.match(hub(), /needs you/i)
})

test('an ended Lead and a closed Swarm say only that', async () => {
  const env = await setupFacts({ sw1: { ...does('idle'), lead_ended: true } })
  const pane = await openSwarm(env)
  assert.equal(absent(pane, '[data-lead-now]'), true, 'ended')
  await env.say('sw1', does('waiting'))
  assert.equal(absent(pane, '[data-lead-now]'), false)
  env.backend.setState('sw1', 'closed')
  await env.say('sw1', {})
  assert.equal(absent(pane, '[data-lead-now]'), true, 'closed')
})

test('without news the words stay, and a wait loses its fill and says that it may be old', async () => {
  const env = await setupFacts({ sw1: does('waiting') })
  const pane = await openSwarm(env)
  const { handle } = env.backend
  env.backend.handle = () => {
    throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'locked' } } })
  }
  await env.tick()
  const button = now(pane).querySelector('button')
  assert.equal(textOf(button), COPY.en.waiting)
  assert.equal(button.style.background, 'transparent')
  assert.match(button.getAttribute('aria-label'), /May be old/)
  env.backend.handle = handle
  await env.tick()
  assert.equal(now(pane).querySelector('button').style.background, ATTENTION)
})
