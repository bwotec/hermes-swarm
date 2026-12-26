// What needs an action: the mark on the Overview tab and on the pane's tab in the host, the reason on the status chip
// and its click, and the filter of the Swarm list. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, act, cleanup, click, fakeBackend, loadFakeSdk, makeCtx, member, mount, openPane, settle, setup, textOf } from './harness.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const { formatClock } = await import(pathToFileURL(PLUGIN_PATH).href)
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const QUIET = 'var(--portal-nav-ink, var(--ui-text-secondary))'

// A copy of the plugin imported with `?portal=true|false` runs on a host that says which shell it draws.
const FAKE_SDK = new URL('./fake-sdk.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const portal = /[?&]portal=(true|false)$/.exec(context.parentURL ?? '')?.[1]
    if (specifier !== '@hermes/plugin-sdk' || !portal) return nextResolve(specifier, context)
    const source = `export * from ${JSON.stringify(FAKE_SDK)}; export const usePortalShell = () => ${portal}`
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})

const lead = () => member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active' })
const swarm = (id, title, rest = {}) => ({ id, title, members: [lead(), member('impl-1')], posts: [{ text: 'hi' }], lead_session_id: `chat-${id}`, ...rest })

/** What the engine says of a Swarm in its list, by the case it is in. */
const FACTS = {
  nothing: {},
  message: { stalled: true, reason: 'stopped_with_handoff', next_actor: 'coordinator', needs_you: true, needs_attention: 1, stall_episode: 'ep-1' },
  decisions: { open_decisions: 2 },
  failed: { failed_members: 1 },
  attention: { needs_attention: 2 },
  stopped: { stalled: true, reason: 'unknown', next_actor: 'coordinator', stall_episode: 'ep-1' },
  both: { open_decisions: 2, failed_members: 1 },
}
const WHY = {
  en: {
    message: 'The Lead waits for a message',
    decisions: '2 decisions wait for your answer',
    failed: '1 Member failed',
    attention: '2 Members need a next step',
    stopped: 'The work has stopped',
  },
  'pt-BR': {
    message: 'O Lead espera uma mensagem',
    decisions: '2 decisões esperam a sua resposta',
    failed: '1 Membro falhou',
    attention: '2 Membros precisam de um próximo passo',
    stopped: 'O trabalho parou',
  },
}
const MARK = {
  en: { tab: 'Overview', you: 'Needs you', lead: 'For the Lead', old: (time) => `May be old. Not updating since ${time}.` },
  'pt-BR': { tab: 'Visão geral', you: 'Precisa de você', lead: 'Para o Lead', old: (time) => `Pode estar desatualizado. Sem atualizar desde ${time}.` },
}

/** `setup` where the list says `facts[id]` of each Swarm. `env.say(id, facts)` changes them; `portal` names the shell. */
async function setupFacts(facts, { language = 'en', portal, swarms = Object.keys(facts).map((id) => swarm(id, `Swarm ${id}`)) } = {}) {
  let env
  if (portal === undefined) env = await setup({ language, swarms })
  else {
    const { fake } = await loadFakeSdk()
    fake.reset()
    const backend = fakeBackend({ language, swarms })
    env = { backend, fake, ...makeCtx(backend) }
    ;(await import(`${pathToFileURL(PLUGIN_PATH).href}?portal=${portal}`)).default.register(env.ctx)
  }
  const { summary } = env.backend
  env.backend.summary = (s) => ({ ...summary(s), open_decisions: 0, failed_members: 0, ...facts[s.id] })
  env.say = (id, next) => {
    facts[id] = next
    env.backend.swarm(id).rev += 1
    return env.tick()
  }
  return env
}

/** Fail every read that `match` accepts until the returned function runs. */
function breakReads(env, match = () => true) {
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    if (match(path)) throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'locked' } } })
    return handle(path, opts)
  }
  return () => {
    env.backend.handle = handle
  }
}

const openSwarm = async (env, id) => {
  const pane = await openPane(env)
  await click(pane.querySelector(`[data-swarm-row="${id}"]`))
  await env.tick()
  return pane
}
const tab = (pane, id = 'overview') => pane.querySelector(`[data-tab="${id}"]`)
const strip = (pane) => pane.querySelector('[role="tablist"]')
const selectedTab = (pane) => pane.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab') ?? null
const markOf = (root) => root.querySelector('[data-action-mark]')?.getAttribute('data-action-mark') ?? null
const markStyle = (root) => root.querySelector('[data-action-mark]').style
/** What a screen reader says of the Overview tab. */
const nameOf = (el) => el.getAttribute('aria-label') ?? textOf(el)
const TABS = ['overview', 'board', 'decisions', 'members', 'graph', 'history']

// -- the mark on the Overview tab ---------------------------------------------------------------

for (const language of ['en', 'pt-BR']) {
  const words = MARK[language]
  test(`every tab shows the mark of the Overview, strong for the operator and quiet for the Lead, with words and no number (${language})`, async () => {
    const env = await setupFacts({ sw1: FACTS.nothing }, { language })
    const pane = await openSwarm(env, 'sw1')
    assert.equal(markOf(pane), null)
    assert.equal(nameOf(tab(pane)), words.tab, 'nothing to do: the name of today')
    for (const [name, who] of [['message', 'you'], ['failed', 'lead'], ['attention', 'lead'], ['stopped', 'lead']]) {
      await env.say('sw1', FACTS[name])
      for (const id of TABS) {
        await click(tab(pane, id))
        assert.equal(markOf(strip(pane)), who, `${name}, seen from ${id}`)
        assert.equal(pane.querySelectorAll('[data-action-mark]').length, 1, `${name}, seen from ${id}: one mark`)
        assert.equal(nameOf(tab(pane)), `${words.tab}. ${words[who]}: ${WHY[language][name]}`)
      }
      assert.equal(textOf(tab(pane)), words.tab, 'the mark has no number and no text')
      assert.equal(tab(pane).querySelector('[data-tab-label]').getAttribute('title'), `${words[who]}: ${WHY[language][name]}`, 'the pointer gets the words too')
      const { background, borderColor } = markStyle(pane)
      assert.deepEqual([background, borderColor], [who === 'you' ? ATTENTION : 'transparent', ATTENTION], 'filled, or only a ring')
      await env.say('sw1', FACTS.nothing)
      assert.equal(markOf(pane), null, `${name} is over`)
    }
  })
}

test('the mark takes no room, sticks to the edge of a strip that scrolls, and is no stop for the keyboard', async () => {
  const env = await setupFacts({ sw1: FACTS.message })
  const pane = await openSwarm(env, 'sw1')
  const place = strip(pane).querySelector('[data-action-mark]').parentElement
  assert.deepEqual([place.getAttribute('aria-hidden'), place.style.position, place.style.width], ['true', 'sticky', '0px'])
  assert.equal(place.previousElementSibling.getAttribute('data-tab'), 'overview')
  assert.equal(markStyle(pane).position, 'absolute')
  const press = (key) => act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
  await act(async () => tab(pane).focus())
  for (const [key, id] of [['ArrowRight', 'board'], ['ArrowRight', 'decisions'], ['End', 'history'], ['ArrowRight', 'overview'], ['ArrowLeft', 'history'], ['Home', 'overview']]) {
    await press(key)
    assert.deepEqual([selectedTab(pane), document.activeElement.getAttribute('data-tab')], [id, id], key)
  }
})

test('open Decisions keep the count of their tab and add no mark; with a failure beside them the mark is the one of the Lead', async () => {
  const env = await setupFacts({ sw1: { ...FACTS.decisions, stalled: true, reason: 'awaiting_decision', next_actor: 'operator', stall_episode: 'ep-1' } })
  const pane = await openSwarm(env, 'sw1')
  assert.equal(markOf(pane), null)
  assert.equal(textOf(tab(pane, 'decisions').querySelector('[data-tab-count]')), '2')
  await env.say('sw1', FACTS.both)
  assert.equal(markOf(pane), 'lead')
  assert.equal(textOf(tab(pane, 'decisions').querySelector('[data-tab-count]')), '2')
})

test('an acknowledged Stall takes the mark away, a failure stays, and the next Stall brings the mark back', async () => {
  const stall = { stalled: true, reason: 'unknown', next_actor: 'coordinator', needs_you: false, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1_800_000_000, evidence_seq: null }
  const env = await setupFacts({ sw1: {} }, { swarms: [swarm('sw1', 'Ship', { members: [lead(), member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended' })], stall })] })
  const pane = await openSwarm(env, 'sw1')
  assert.equal(markOf(pane), 'lead')
  await click(pane.querySelector('[data-stall-acknowledge]'))
  assert.equal(markOf(pane), null)
  await env.say('sw1', { failed_members: 1 })
  assert.equal(markOf(pane), 'lead', 'an acknowledgement is of the Stall alone')
  await env.say('sw1', {})
  assert.equal(markOf(pane), null)
  env.backend.setStall('sw1', { last_activity_at: 1_800_000_300 })
  await env.tick()
  assert.equal(markOf(pane), 'lead', 'another episode')
})

test('a closed Swarm, one whose Lead has ended and an older engine without the count have no mark', async () => {
  const env = await setupFacts({ sw1: { ...FACTS.message, ...FACTS.failed, lead_ended: true }, sw2: { failed_members: undefined } })
  const pane = await openSwarm(env, 'sw1')
  assert.equal(markOf(pane), null, 'the Lead has ended')
  await env.say('sw1', FACTS.message)
  assert.equal(markOf(pane), 'you')
  env.backend.setState('sw1', 'closed')
  await env.tick()
  assert.equal(markOf(pane), null, 'closed')
  await click(pane.querySelector('[data-crumbs] button'))
  await click(pane.querySelector('[data-swarm-row="sw2"]'))
  await env.tick()
  assert.equal(markOf(pane), null, 'older engine')
})

test('after a failed read the mark stays, without its colour, and says that it may be old; the next good read ends that', async () => {
  for (const [language, words] of Object.entries(MARK)) {
    for (const [what, match] of [['the list', () => true], ['the open Swarm', (path) => path.startsWith('/swarms/')]]) {
      const env = await setupFacts({ sw1: FACTS.message }, { language })
      const pane = await openSwarm(env, 'sw1')
      const fresh = nameOf(tab(pane))
      const repair = breakReads(env, match)
      await env.tick()
      const at = formatClock(1_800_000_600, language)
      assert.equal(markOf(pane), 'you', `${what}: the mark does not vanish`)
      assert.equal(nameOf(tab(pane)), `${fresh}. ${words.old(at)}`, `${language}, ${what}`)
      assert.deepEqual([markStyle(pane).background, markStyle(pane).borderColor], [QUIET, QUIET], 'the same shape in quiet ink')
      repair()
      await env.tick()
      assert.equal(nameOf(tab(pane)), fresh)
      assert.equal(markStyle(pane).background, ATTENTION)
      await cleanup()
    }
  }
})

test('nothing that comes to need an action changes the tab, opens the pane or notifies', async () => {
  const env = await setupFacts({ sw1: FACTS.nothing })
  const pane = await openSwarm(env, 'sw1')
  await click(tab(pane, 'board'))
  const opened = env.fake.workspaces.length
  for (const facts of Object.values(FACTS)) {
    await env.say('sw1', facts)
    assert.equal(selectedTab(pane), 'board')
  }
  assert.equal(env.fake.workspaces.length, opened)
  assert.equal(absent(pane, '[data-pane-notice]'), true)
})

// -- the chip -----------------------------------------------------------------------------------

async function mountChip(env) {
  const chip = await mount(env.contribution('statusBar.right').render())
  await env.tick()
  return () => chip.querySelector('button')
}

for (const [language, cues] of [['en', ['Needs you', 'Needs attention', 'Your call (2)', '2 decisions in Ship']], ['pt-BR', ['Precisa de você', 'Precisa de atenção', 'Sua decisão (2)', '2 decisões em Ship']]]) {
  test(`the chip has its label alone, and its tooltip and its name say why and in which Swarm (${language})`, async () => {
    const [you, attention, call, callTitle] = cues
    const env = await setupFacts({ sw1: FACTS.nothing }, { language, swarms: [swarm('sw1', 'Ship')] })
    const chip = await mountChip(env)
    assert.equal(chip().hasAttribute('title'), false)
    for (const [name, cue] of [['message', you], ['failed', attention], ['attention', attention], ['stopped', attention]]) {
      await env.say('sw1', FACTS[name])
      const reason = `Ship: ${WHY[language][name]}`
      assert.deepEqual([textOf(chip()), chip().getAttribute('title'), chip().getAttribute('aria-label')], [cue, reason, `${cue}. ${reason}`])
    }
    await env.say('sw1', FACTS.both)
    assert.deepEqual([textOf(chip()), chip().getAttribute('title')], [call, callTitle], 'the Decisions first, as before')

    breakReads(env)
    await env.tick()
    const old = MARK[language].old(formatClock(1_800_000_600, language))
    assert.deepEqual([textOf(chip()), chip().getAttribute('title')], [call, `${callTitle}\n${old}`], 'the last facts stay, and the tooltip says that they may be old')
  })
}

test('a click on the chip opens the tab of the reason, whatever tab of that Swarm is open', async () => {
  const env = await setupFacts({ sw1: FACTS.nothing })
  const pane = await openSwarm(env, 'sw1')
  const chip = await mountChip(env)
  for (const [name, target] of [['message', 'overview'], ['failed', 'overview'], ['stopped', 'overview'], ['nothing', 'overview'], ['decisions', 'decisions'], ['both', 'decisions']]) {
    await env.say('sw1', FACTS[name])
    for (const id of TABS) {
      await click(tab(pane, id))
      await click(chip())
      assert.equal(selectedTab(pane), target, `${name}, from ${id}`)
      assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Swarm sw1')
    }
  }
})

test('a click on the chip leaves another Swarm for the one that needs you, on its Overview', async () => {
  const env = await setupFacts({ sw1: FACTS.failed, sw2: FACTS.message, sw3: FACTS.nothing })
  const pane = await openSwarm(env, 'sw3')
  await click(tab(pane, 'graph'))
  const chip = await mountChip(env)
  assert.deepEqual([textOf(chip()), chip().getAttribute('title')], ['Needs you', 'Swarm sw2: The Lead waits for a message'], 'you come before the Lead')
  await click(chip())
  await env.tick()
  assert.deepEqual([textOf(pane.querySelector('[data-swarm-title]')), selectedTab(pane)], ['Swarm sw2', 'overview'])
})

// -- the lead of the pane's tab in the host -----------------------------------------------------

/** What the host draws in front of the pane's title, as its tab strip does. */
const mountLead = async (env) => {
  await openPane(env)
  return mount(env.fake.lastWorkspace().options.tabLead())
}

for (const language of ['en', 'pt-BR']) {
  test(`in the new layout the ant of the pane tab has the mark of the open Swarm, open Decisions included (${language})`, async () => {
    const words = MARK[language]
    const env = await setupFacts({ sw1: FACTS.nothing, sw2: FACTS.nothing }, { language, portal: true })
    const root = await mountLead(env)
    assert.equal(root.firstElementChild.hasAttribute('data-ant'), true, 'nothing to do: the ant alone, as before')
    const pane = await mount(env.fake.lastWorkspace().options.render())
    await click(pane.querySelector('[data-swarm-row="sw1"]'))
    for (const [name, who] of [['message', 'you'], ['decisions', 'you'], ['both', 'you'], ['failed', 'lead'], ['stopped', 'lead']]) {
      await env.say('sw1', FACTS[name])
      assert.equal(markOf(root), who, name)
      assert.equal(textOf(root), `${words[who]}: ${WHY[language][name === 'both' ? 'decisions' : name]}.`)
      assert.equal(root.querySelectorAll('[data-ant="queen"]').length, 1)
    }
    const repair = breakReads(env)
    await env.tick()
    assert.equal(markOf(root), 'lead')
    assert.match(textOf(root), new RegExp(words.old('').slice(0, 8)))
    assert.equal(markStyle(root).borderColor, QUIET)
    repair()
    await env.say('sw1', FACTS.nothing)
    assert.equal(markOf(root), null)
    await env.say('sw2', FACTS.message)
    assert.equal(markOf(root), null, 'the open Swarm is quiet, also when another one is not: the chip says that')
    await click(pane.querySelector('[data-crumbs] button'))
    assert.equal(markOf(root), 'you', 'over the list it speaks for every Swarm')
  })
}

test('the ant keeps the mark of the open Swarm and takes a new one while the pane is hidden', async () => {
  const env = await setupFacts({ a: { ...FACTS.nothing }, b: { ...FACTS.nothing } }, { portal: true })
  const pane = await openPane(env)
  const lead = await mount(env.fake.lastWorkspace().options.tabLead())
  await click(pane.querySelector('[data-swarm-row="a"]'))
  await env.tick()
  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
  for (const [reason, words] of Object.entries(WHY.en)) {
    await env.say('a', FACTS.nothing)
    assert.equal(textOf(lead), '', reason)
    await env.say('a', FACTS[reason])
    assert.match(textOf(lead), new RegExp(words), reason)
    env.clearCalls()
    await env.tick()
    assert.match(textOf(lead), new RegExp(words), `${reason}, an answer that says nothing new`)
    assert.deepEqual(env.paths().map((path) => path.split('&')[0]), ['/swarms?state=active'])
  }
})

test('in Classic, and on a host that cannot say its shell, the lead stays the ant alone', async () => {
  for (const portal of [false, undefined]) {
    const env = await setupFacts({ sw1: FACTS.message }, { portal })
    const root = await mountLead(env)
    await env.tick()
    assert.equal(markOf(root), null)
    assert.equal(textOf(root), '')
    assert.equal(root.firstElementChild.hasAttribute('data-ant'), true)
    await cleanup()
  }
})

test('the lead lives without the pane: it follows the list before and after the pane is mounted, and a reload ends it', async () => {
  const env = await setupFacts({ sw1: FACTS.failed }, { portal: true })
  const root = await mountLead(env)
  await env.tick()
  assert.equal(markOf(root), 'lead')
  await act(async () => env.unload())
  assert.equal(markOf(root), 'lead', 'no error after the plugin is gone')
})

// -- the filter of the list ---------------------------------------------------------------------

const LIST = {
  en: { all: 'All', action: 'Needs action', you: 'Waiting for you', lead: 'For the Lead', none: 'Nothing needs an action now.' },
  'pt-BR': { all: 'Todos', action: 'Precisa de ação', you: 'Esperando você', lead: 'Para o Lead', none: 'Nada precisa de uma ação agora.' },
}
const filter = (pane, id) => pane.querySelector(`[data-list-filter="${id}"]`)
const pressed = (pane) => [...pane.querySelectorAll('[data-list-filter]')].map((el) => el.getAttribute('aria-pressed'))
const reason = (pane, id) => pane.querySelector(`[data-swarm-item="${id}"] [data-row-reason]`)
/** The list as it reads: each heading, and each Swarm with its reason. */
const readList = (pane) =>
  [...pane.querySelectorAll('[data-list-group], [data-closed-heading], [data-swarm-item]')].map((el) => {
    const id = el.getAttribute('data-swarm-item')
    return id === null ? textOf(el) : [id, textOf(reason(pane, id))].join(': ')
  })
const CASES = () => ({ sw1: FACTS.nothing, sw2: FACTS.failed, sw3: FACTS.message, sw4: FACTS.both, sw5: FACTS.stopped, sw6: FACTS.nothing })

for (const language of ['en', 'pt-BR']) {
  test(`the filter shows what waits for you and then what is for the Lead, each Swarm once with its reason (${language})`, async () => {
    const [copy, why] = [LIST[language], WHY[language]]
    const env = await setupFacts(CASES(), { language })
    env.backend.setState('sw6', 'closed')
    const pane = await openPane(env)
    assert.deepEqual([textOf(filter(pane, 'all')), textOf(filter(pane, 'action'))], [copy.all, `${copy.action} 4`])
    assert.deepEqual(pressed(pane), ['true', 'false'], 'off until the operator turns it on')
    const everything = readList(pane)
    assert.equal(everything.length, 7, 'every Swarm and the heading of the closed ones')
    assert.equal(absent(pane, '[data-row-reason]'), true, 'the whole list has the rows of before')

    await click(filter(pane, 'action'))
    assert.deepEqual(pressed(pane), ['false', 'true'])
    assert.deepEqual(readList(pane), [
      `${copy.you} 2`,
      `sw3: ${why.message}`,
      `sw4: ${why.decisions}`,
      `${copy.lead} 2`,
      `sw2: ${why.failed}`,
      `sw5: ${why.stopped}`,
    ])
    await click(filter(pane, 'all'))
    assert.deepEqual(readList(pane), everything)
  })

  test(`with the filter on, a Swarm comes and goes with its reason, and an empty list says so (${language})`, async () => {
    const copy = LIST[language]
    const env = await setupFacts({ sw1: FACTS.failed, sw2: FACTS.nothing }, { language })
    const pane = await openPane(env)
    await click(filter(pane, 'action'))
    assert.deepEqual(readList(pane), [`${copy.lead} 1`, `sw1: ${WHY[language].failed}`], 'a group with nobody has no heading')
    await env.tick()
    assert.equal(readList(pane).length, 2, 'a failure stays while nobody resolves it')
    await env.say('sw1', FACTS.nothing)
    assert.deepEqual(readList(pane), [])
    assert.equal(textOf(pane.querySelector('[data-list-empty]')), copy.none)
    assert.equal(textOf(filter(pane, 'action')), copy.action, 'no number at zero')
    await env.say('sw2', FACTS.message)
    assert.deepEqual(readList(pane), [`${copy.you} 1`, `sw2: ${WHY[language].message}`])
  })
}

test('the reason opens its tab and the row opens the Overview, and the filter is still on when you come back', async () => {
  const env = await setupFacts(CASES())
  const pane = await openPane(env)
  await click(filter(pane, 'action'))
  for (const [id, target] of [['sw4', 'decisions'], ['sw3', 'overview'], ['sw2', 'overview']]) {
    assert.equal(reason(pane, id).tagName, 'BUTTON')
    await click(reason(pane, id))
    await env.tick()
    assert.deepEqual([textOf(pane.querySelector('[data-swarm-title]')), selectedTab(pane)], [`Swarm ${id}`, target])
    await click(pane.querySelector('[data-crumbs] button'))
    assert.deepEqual(pressed(pane), ['false', 'true'])
  }
  await click(pane.querySelector('[data-swarm-row="sw4"]'))
  await env.tick()
  assert.equal(selectedTab(pane), 'overview')
})

test('a screen reader hears the Swarm with the reason, and which filter is on', async () => {
  const env = await setupFacts(CASES())
  const pane = await openPane(env)
  await click(filter(pane, 'action'))
  assert.equal(reason(pane, 'sw2').getAttribute('aria-label'), 'Swarm sw2: 1 Member failed')
  const group = filter(pane, 'all').parentElement
  assert.deepEqual([group.getAttribute('role'), group.getAttribute('aria-label')], ['group', 'Swarms to show'])
})

test('an acknowledged Stall leaves the filter and a Member that waits stays; another profile starts with the whole list', async () => {
  const stall = { stalled: true, reason: 'unknown', next_actor: 'coordinator', needs_you: false, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1_800_000_000, evidence_seq: null }
  const stopped = [lead(), member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended' })]
  const env = await setupFacts({ sw1: {}, sw2: FACTS.attention }, { swarms: [swarm('sw1', 'Ship', { members: stopped, stall }), swarm('sw2', 'Dock')] })
  const pane = await openPane(env)
  await click(filter(pane, 'action'))
  assert.deepEqual(readList(pane), ['For the Lead 2', 'sw1: The work has stopped', 'sw2: 2 Members need a next step'])
  await click(reason(pane, 'sw1'))
  await env.tick()
  await click(pane.querySelector('[data-stall-acknowledge]'))
  await click(pane.querySelector('[data-crumbs] button'))
  assert.deepEqual(readList(pane), ['For the Lead 1', 'sw2: 2 Members need a next step'])
  await act(async () => env.fake.profile.set('beta'))
  await env.tick()
  assert.deepEqual(pressed(pane), ['true', 'false'])
})

// -- a Swarm that the pane kept from an earlier visit ----------------------------------

/** The pane, the chip and the ant of the pane tab on one Swarm that was open before and was left for the list. */
async function visitedBefore(facts, { decisions = [], from = 'overview' } = {}) {
  const env = await setupFacts({ sw1: facts }, { portal: true })
  const { items } = serveDecisions(env.backend, 'sw1', decisions)
  const root = await mountLead(env)
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await click(tab(pane, from))
  await env.tick()
  await click(pane.querySelector('[data-crumbs] button'))
  await click(filter(pane, 'action'))
  return { env, root, pane, items, chip: await mountChip(env) }
}
/** Hold the reads of the Swarm itself, which then has only what the pane kept. The list goes on. */
function holdSwarm(env) {
  const { handle } = env.backend
  const held = []
  env.backend.handle = (path, opts) =>
    path.startsWith('/swarms/') ? new Promise((resolve, reject) => held.push({ resolve: () => resolve(handle(path, opts)), reject })) : handle(path, opts)
  return async (error) => {
    env.backend.handle = handle
    await act(async () => held.splice(0).forEach((one) => (error ? one.reject(error) : one.resolve())))
    await settle()
  }
}
const old = (text) => /May be old\. Not updating since [^.]*\./.exec(text)?.[0] ?? null

test('on a kept Swarm that is not read yet, the tab, the ant and the chip say what the row and the filter said', async () => {
  const { env, root, pane, chip } = await visitedBefore(FACTS.nothing)
  assert.deepEqual([readList(pane), markOf(root)], [[], null])
  await env.say('sw1', FACTS.failed)
  assert.deepEqual(readList(pane), ['For the Lead 1', `sw1: ${WHY.en.failed}`])
  const release = holdSwarm(env)
  await click(reason(pane, 'sw1'))
  const said = () => [markOf(strip(pane)), markOf(root), chip().getAttribute('aria-label'), nameOf(tab(pane)), textOf(root)]
  const all = ['lead', 'lead', `Needs attention. Swarm sw1: ${WHY.en.failed}`, `Overview. For the Lead: ${WHY.en.failed}`, `For the Lead: ${WHY.en.failed}.`]
  assert.deepEqual(said(), all, 'over the content of the earlier visit')
  await env.advance(2000)
  assert.equal(absent(pane, '[data-stale-notice]'), false, 'the header says since when the content is not updated')
  assert.deepEqual(said(), all, 'the list was read, so its facts are not old')
  await release(Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'locked' } } }))
  breakReads(env, (path) => path.startsWith('/swarms/'))
  await env.tick()
  const words = [nameOf(tab(pane)), textOf(root), chip().getAttribute('title')].map(old)
  assert.notEqual(words[0], null)
  assert.deepEqual(words, [words[0], words[0], words[0]], 'after a failed read they are old together')
  assert.deepEqual([markOf(strip(pane)), markOf(root)], ['lead', 'lead'])
})

test('Decisions kept from an earlier visit do not outvote a newer list', async () => {
  const { env, root, pane, items, chip } = await visitedBefore({}, { decisions: [decision(1), decision(2)], from: 'decisions' })
  assert.deepEqual(readList(pane), ['Waiting for you 1', 'sw1: 2 decisions wait for your answer'])
  items[0].status = 'withdrawn'
  await env.say('sw1', {})
  assert.deepEqual(readList(pane), ['Waiting for you 1', 'sw1: 1 decision waits for your answer'])
  const release = holdSwarm(env)
  await click(reason(pane, 'sw1'))
  assert.equal(selectedTab(pane), 'decisions')
  const said = () => [textOf(tab(pane, 'decisions').querySelector('[data-tab-count]')), textOf(root), textOf(chip())]
  assert.deepEqual(said(), ['1', 'Needs you: 1 decision waits for your answer.', 'Your call (1)'])
  await env.advance(2000)
  assert.deepEqual(said(), ['1', 'Needs you: 1 decision waits for your answer.', 'Your call (1)'])
  await release()
})
