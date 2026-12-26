// The Colony draws the projected Member states: the same words as the Members tab, slot tiers inside a
// job cell (active, then accepted/done, then retired in free slots, overflow in +N), the waits-on arrows
// of waiting and awaiting-verdict ants, the Lead's hub line, a legend of exactly the drawable signals,
// and Replay marks folded from the projected verdicts. Never pass a DOM node, document, or window to
// assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, button, cleanup, click, member, memberRow, settle, textOf, type } from './harness.mjs'
import { antsIn, assertJoins, openGraph, overflowOf, req } from './colony-port.mjs'
import { stateMembers, statePosts, stateRuns } from './member-state-484-fixture.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const poll = async (env) => {
  await act(async () => env.liveIntervals().find((timer) => timer.ms !== 250).fn())
  await settle()
}
const lead = () => member('coordinator', { role: 'coordinator', status: 'idle', state: 'lead' })
const tipOf = (pane, name) => req(pane, `[data-colony-ant="${name}"]`).getAttribute('title')
const markOf = (pane, name) => {
  const ant = req(pane, `[data-colony-ant="${name}"] [data-ant]`)
  const marks = [...ant.querySelectorAll('svg[data-ant-mark], svg[data-ant-done-mark], svg[data-ant-closed-mark]')]
  return marks.map((svg) => svg.getAttribute('data-ant-mark') ?? (svg.hasAttribute('data-ant-closed-mark') ? 'closed' : 'done')).join(',')
}
const waitLinks = (pane) => [...pane.querySelectorAll('[data-waiting-link]')].map((el) => el.getAttribute('data-waiting-link')).sort()
const hubLine = (pane) => (absent(pane, '[data-colony-hub-line]') ? null : textOf(req(pane, '[data-colony-hub-line]')))
const legendItems = (pane) =>
  [...req(pane, '[data-colony-legend]').querySelectorAll('[data-colony-legend-item]')].map((el) => [
    el.getAttribute('data-colony-legend-item'),
    textOf(el),
  ])

// -- Members tab and Graph agree ------------------------------------------------------------------

// Every Member on its own route, so each ant gets a cell of its own and is drawn.
const ROUTES = ['code', 'review', 'qa', 'design', 'debug', 'research', 'audit', 'ops', 'infra', 'docs', 'data', 'build', 'deploy', 'triage']
const ownCells = () => {
  let i = 0
  return stateMembers.map((m) => (m.name === 'coordinator' ? m : { ...m, option_hint: ROUTES[i++] }))
}

for (const language of ['en', 'pt-BR']) {
  test(`every Member's state text in the Graph is the Members tab's text (${language})`, async () => {
    const { pane } = await openGraph({ members: ownCells(), runs: stateRuns, posts: statePosts }, cleanups, { language, width: 876 })
    const workers = stateMembers.filter((m) => m.name !== 'coordinator').map((m) => m.name)
    const graphTips = Object.fromEntries(workers.map((name) => [name, tipOf(pane, name)]))
    await click(button(pane, language === 'pt-BR' ? 'Membros' : 'Members'))
    await click(pane.querySelector('[data-member-group="retired"] button'))
    const membersText = Object.fromEntries(
      workers.map((name) => [name, textOf(memberRow(pane, name)?.querySelector('[data-member-control="status"]'))]),
    )
    for (const name of workers) {
      assert.ok(membersText[name].length > 0, `${name} has a Members row text`)
      assert.ok(graphTips[name].endsWith(` · @${name} · ${membersText[name]}`), `${name}: ${graphTips[name]} vs ${membersText[name]}`)
    }
  })
}

// -- Slot tiers --------------------------------------------------------------------------------

const killed = { run_state: 'killed', status: 'done', rule: 'member_killed', state: 'retired', killed_at: T + 900 }
const coder = (name, at, overrides) => member(name, { option_hint: 'code', created_at: at, ...overrides })
const tierRoster = (extra = []) => [
  lead(),
  coder('coder-1', T + 10, { state: 'working', rule: 'run_active' }),
  coder('coder-2', T + 20, { run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'accepted' }),
  coder('coder-3', T + 30, killed),
  coder('coder-4', T + 40, { run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict' }),
  coder('coder-5', T + 50, killed),
  ...extra,
]

test('a retired ant takes a free slot after the active ones, accepted and done ants between them', async () => {
  const { pane } = await openGraph({ members: tierRoster() }, cleanups, { width: 876 })
  assert.deepEqual(antsIn(pane, 'job:Coder'), ['coder-4', 'coder-1', 'coder-2', 'coder-5', 'coder-3'])
  assert.equal(overflowOf(pane, 'job:Coder'), null, 'no +N while every ant has a slot')
  assert.equal(req(pane, '[data-colony-ant="coder-5"] [data-ant-pose]').getAttribute('data-ant-pose'), 'retired')
})

test('+N holds only the overflow: the retired ants first, the active ants keep their slots', async () => {
  const extra = [
    coder('coder-6', T + 60, { state: 'working', rule: 'run_active' }),
    coder('coder-7', T + 70, { run_state: 'planned', status: 'queued', rule: 'awaiting_start', state: 'queued' }),
  ]
  const { pane } = await openGraph({ members: tierRoster(extra) }, cleanups, { width: 876 })
  assert.deepEqual(antsIn(pane, 'job:Coder'), ['coder-7', 'coder-6', 'coder-4', 'coder-1', 'coder-2'])
  assert.equal(overflowOf(pane, 'job:Coder'), '+2')
  assert.equal(absent(pane, '[data-colony-ant="coder-5"]') && absent(pane, '[data-colony-ant="coder-3"]'), true)
})

test('the smallest cell keeps the newest active ant, even when a finished or retired ant is newer', () => {
  const members = [
    { name: 'old-active', state: 'working', created_at: 1, tier: 'active' },
    { name: 'new-done', state: 'done', created_at: 3, tier: 'finished' },
    { name: 'newest-retired', state: 'resting', created_at: 4, tier: 'retired' },
    { name: 'mid-active', state: 'waiting', created_at: 2, tier: 'active' },
  ]
  const boxesAt = (R) => plugin.colonyCellBoxes(plugin.colonyFrame(R), { title: '', count: '', members })
  const smallest = boxesAt(30)
  assert.deepEqual(smallest.ants.map((ant) => ant.name), ['mid-active'])
  const small = boxesAt(43)
  assert.deepEqual(small.ants.map((ant) => ant.name), ['mid-active', 'old-active'])
  assert.deepEqual(small.hidden.map((ant) => ant.name), ['new-done', 'newest-retired'])
})

// -- Waits-on arrows and marks -----------------------------------------------------------------

const verdict = (kind, seq, by, pending) => ({ kind, seq, by, pending })
const awaiting = (pending) => ({
  run_state: 'stopped',
  status: 'done',
  rule: 'latest_post_done',
  state: 'awaiting_verdict',
  verdict: verdict('none', null, [], pending),
  waiting_on: pending.length ? pending : ['coordinator'],
  last_post_seq: 2,
})
const arrowRoster = (coderRow) => [
  lead(),
  member('coder-1', { option_hint: 'code', created_at: T + 10, ...coderRow }),
  member('coder-2', {
    option_hint: 'code',
    created_at: T + 20,
    run_state: 'stopped',
    status: 'needs_attention',
    rule: 'unanswered_question',
    state: 'waiting',
    waiting_on: ['coordinator'],
  }),
  // A Must act or working row draws no arrow even if a target is listed.
  member('coder-3', { option_hint: 'code', created_at: T + 30, run_state: 'stopped', status: 'idle', rule: 'run_ended', state: 'must_act', state_reason: 'stopped_without_done', waiting_on: ['reviewer-1'] }),
  member('coder-4', { option_hint: 'code', created_at: T + 40, state: 'working', waiting_on: ['reviewer-1'] }),
  member('reviewer-1', { role: 'verifier', option_hint: 'review', created_at: T + 5, state: 'working' }),
]

test('a delivered producer shows the pending ✓ and an arrow to its verifier; the verdict settles the mark and drops the arrow', async () => {
  const { env, pane } = await openGraph({ members: arrowRoster(awaiting(['reviewer-1'])) }, cleanups, { width: 876 })
  assert.equal(markOf(pane, 'coder-1'), 'pending')
  assert.deepEqual(waitLinks(pane), ['coder-1->reviewer-1', 'coder-2->coordinator'])

  env.backend.setMembers('sw1', arrowRoster({ run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'accepted', verdict: verdict('accepted', 4, ['reviewer-1'], []) }))
  await poll(env)
  assert.equal(markOf(pane, 'coder-1'), 'done')
  assert.deepEqual(waitLinks(pane), ['coder-2->coordinator'])

  env.backend.setMembers('sw1', arrowRoster({ run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'must_act', state_reason: 'rejected', verdict: verdict('rejected', 4, ['reviewer-1'], []) }))
  await poll(env)
  assert.equal(markOf(pane, 'coder-1'), 'must_act')
  assert.deepEqual(waitLinks(pane), ['coder-2->coordinator'])
})

test('with no linked verifier the arrow goes to the Lead; a closed Swarm draws no arrows', async () => {
  const { env, pane } = await openGraph({ members: arrowRoster(awaiting([])) }, cleanups, { width: 876 })
  assert.deepEqual(waitLinks(pane), ['coder-1->coordinator', 'coder-2->coordinator'])
  env.backend.setState('sw1', 'closed')
  await poll(env)
  assert.deepEqual(waitLinks(pane), [])
})

test('ants folded into +N that wait on the same target draw one arrow from the badge, with their number', async () => {
  const folded = [lead(), member('reviewer-1', { role: 'verifier', option_hint: 'review', created_at: T, state: 'working' })]
  for (let i = 1; i <= 7; i += 1) {
    folded.push(member(`coder-${i}`, { option_hint: 'code', created_at: T + i * 10, ...(i <= 2 ? awaiting(['reviewer-1']) : { state: 'working' }) }))
  }
  const { pane } = await openGraph({ members: folded }, cleanups, { width: 876 })
  assert.equal(overflowOf(pane, 'job:Coder'), '+2')
  const links = [...pane.querySelectorAll('[data-waiting-link]')]
  assert.equal(links.length, 1)
  assertJoins(links[0], req(pane, '[data-colony-overflow-tip="job:Coder"]'), req(pane, '[data-colony-ant="reviewer-1"]'), 'joined arrow')
  assert.equal(links[0].getAttribute('data-link-count'), '2')
  assert.equal(textOf(req(pane, '[data-colony-line-count]')), '2')
})

// -- Hub line ----------------------------------------------------------------------------------

for (const [language, line] of [
  ['en', 'Waiting: 3 verdicts · 1 answer · 5 must act'],
  ['pt-BR', 'Aguardando: 3 vereditos · 1 resposta · 5 precisam agir'],
]) {
  test(`the hub line tallies what the Lead waits on (${language})`, async () => {
    const { env, pane } = await openGraph({ members: stateMembers, runs: stateRuns, posts: statePosts }, cleanups, { language, width: 876 })
    assert.equal(hubLine(pane), line)
    assert.equal(hubLine(pane), plugin.leadTallyText(stateMembers, 'active', (key, vars) => plugin.translate(language, key, vars)))
    env.backend.setState('sw1', 'closed')
    await poll(env)
    assert.equal(hubLine(pane), null)
  })
}

test('no hub line when nothing waits', async () => {
  const { pane } = await openGraph({ members: [lead(), member('coder-1', { option_hint: 'code', state: 'working' })] }, cleanups, { width: 876 })
  assert.equal(hubLine(pane), null)
})

// -- Legend ------------------------------------------------------------------------------------

const LIVE_LEGEND = {
  en: [
    ['done', 'Tasks done'],
    ['beam', 'Just-sent message'],
    ['waiting', 'Waits on'],
    ['markQuestion', 'Waiting for an answer'],
    ['markPending', 'Awaiting verdict'],
    ['markAccepted', 'Accepted or done'],
    ['markMustAct', 'Must act'],
    ['markStuck', 'Stuck'],
    ['half', 'Delivered (faded)'],
    ['outline', 'Not started'],
    ['overflow', '+N More Members than slots'],
  ],
  'pt-BR': [
    ['done', 'Tarefas concluídas'],
    ['beam', 'Mensagem recém-enviada'],
    ['waiting', 'Aguarda'],
    ['markQuestion', 'Aguardando resposta'],
    ['markPending', 'Aguardando veredito'],
    ['markAccepted', 'Aceito ou concluído'],
    ['markMustAct', 'Precisa agir'],
    ['markStuck', 'Travado'],
    ['half', 'Entregue (esmaecido)'],
    ['outline', 'Não iniciado'],
    ['overflow', '+N Mais Membros que vagas'],
  ],
}
const REPLAY_KEYS = ['done', 'beam', 'markPending', 'markAccepted', 'markMustAct', 'half', 'overflow']

// -- Replay ------------------------------------------------------------------------------------

const replaySwarm = (extraVerifier = false) => ({
  members: [
    lead(),
    member('coder-1', {
      option_hint: 'code',
      run_state: 'stopped',
      status: 'done',
      rule: 'latest_post_done',
      state: 'must_act',
      state_reason: 'rejected',
      verdict: verdict('rejected', 5, ['reviewer-1'], []),
      last_post_seq: 4,
    }),
    member('reviewer-1', { role: 'verifier', option_hint: 'review', run_state: 'stopped', status: 'done', rule: 'latest_post_done', state: 'done' }),
    ...(extraVerifier ? [member('qa-1', { role: 'verifier', option_hint: 'qa', run_state: 'stopped', status: 'idle', rule: 'run_ended', state: 'must_act' })] : []),
  ],
  posts: [
    { author: 'coordinator', kind: 'brief', text: `Review @coder-1 with @reviewer-1${extraVerifier ? ' and @qa-1' : ''}` },
    { author: 'coder-1', text: '[done] built' },
    { author: 'reviewer-1', text: '[done]\nACCEPT @coder-1' },
    { author: 'coder-1', text: '[done] round two' },
    { author: 'reviewer-1', text: '[done]\nREJECT @coder-1 tests' },
  ],
  verdicts: [
    { seq: 3, by: 'reviewer-1', producer: 'coder-1', kind: 'accepted' },
    { seq: 5, by: 'reviewer-1', producer: 'coder-1', kind: 'rejected' },
  ],
})
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const replayAt = async (pane, k) => {
  await click(ctrl(pane, 'start'))
  await type(req(pane, '[data-replay-slider]'), String(k))
}

for (const language of ['en', 'pt-BR']) {
  test(`the legend lists exactly the signals the map can draw, live and in Replay (${language})`, async () => {
    const { pane } = await openGraph(replaySwarm(), cleanups, { language, width: 876 })
    assert.deepEqual(legendItems(pane), LIVE_LEGEND[language])
    for (const [kind, tone] of [['markQuestion', 'question'], ['markPending', 'pending'], ['markAccepted', 'done'], ['markMustAct', 'must_act'], ['markStuck', 'stuck']]) {
      const item = req(pane, `[data-colony-legend-item="${kind}"]`)
      assert.equal(item.querySelector(`svg[data-ant-mark="${tone}"]`) !== null, true, `${kind} draws the ${tone} mark`)
    }
    assert.equal(req(pane, '[data-colony-legend-item="half"] [data-ant]').getAttribute('data-ant-body'), 'half')
    assert.equal(req(pane, '[data-colony-legend-item="outline"] [data-ant]').getAttribute('data-ant-body'), 'outline')
    await replayAt(pane, 2)
    const replayWords = Object.fromEntries(LIVE_LEGEND[language])
    assert.deepEqual(legendItems(pane), REPLAY_KEYS.map((key) => [key, replayWords[key]]))
  })
}

const REPLAY_WORDS = {
  en: { 2: 'Delivered · awaiting verdict from @reviewer-1', 3: 'Accepted · #3', 4: 'Delivered · awaiting verdict from @reviewer-1', 5: 'Must act · REJECT #5' },
  'pt-BR': { 2: 'Entregue · aguardando veredito de @reviewer-1', 3: 'Aceito · #3', 4: 'Entregue · aguardando veredito de @reviewer-1', 5: 'Precisa agir · REJECT #5' },
}

for (const language of ['en', 'pt-BR']) {
  test(`Replay draws each ant's mark as it was at that seq, never today's, and no arrows (${language})`, async () => {
    const { pane } = await openGraph(replaySwarm(), cleanups, { language, width: 876 })
    assert.equal(markOf(pane, 'coder-1'), 'must_act', 'live: rejected')
    for (const [k, mark, pose] of [[2, 'pending', 'still'], [3, 'done', 'still'], [4, 'pending', 'still'], [5, 'must_act', 'resting']]) {
      await replayAt(pane, k)
      assert.equal(markOf(pane, 'coder-1'), mark, `k=${k}`)
      assert.equal(req(pane, '[data-colony-ant="coder-1"] [data-ant-pose]').getAttribute('data-ant-pose'), pose, `pose k=${k}`)
      assert.ok(tipOf(pane, 'coder-1').endsWith(` · ${REPLAY_WORDS[language][k]}`), `k=${k}: ${tipOf(pane, 'coder-1')}`)
      assert.equal(markOf(pane, 'reviewer-1'), k >= 3 ? 'done' : '', `verifier k=${k}`)
      assert.deepEqual(waitLinks(pane), [])
      assert.equal(hubLine(pane), null)
    }
  })
}

test('an engine without the verdicts list keeps the plain done mark in Replay', async () => {
  const { verdicts, ...legacy } = replaySwarm()
  assert.equal(verdicts.length, 2)
  const { pane } = await openGraph(legacy, cleanups, { width: 876 })
  await replayAt(pane, 2)
  assert.equal(markOf(pane, 'coder-1'), 'done')
  assert.ok(tipOf(pane, 'coder-1').endsWith(' · Done'), tipOf(pane, 'coder-1'))
})

test('Replay keeps the pending ✓ until every linked verifier gave its verdict', async () => {
  const { pane } = await openGraph(replaySwarm(true), cleanups, { width: 876 })
  await replayAt(pane, 3)
  assert.equal(markOf(pane, 'coder-1'), 'pending')
  assert.ok(tipOf(pane, 'coder-1').endsWith(' · Delivered · awaiting verdict from @qa-1'), tipOf(pane, 'coder-1'))
})

// -- Review follow-ups: REJECT of a final role, +N in the legend, the +N tooltip ------------------

for (const role of ['scout', 'verifier']) {
  for (const language of ['en', 'pt-BR']) {
    test(`Replay shows Must act, not Done, once the Lead rejects a ${role}'s delivery (${language})`, async () => {
      const swarm = {
        members: [
          lead(),
          member('alice', { role, option_hint: 'research', run_state: 'stopped', status: 'needs_attention', rule: 'ended_with_unread', state: 'must_act', state_reason: 'rejected' }),
        ],
        posts: [
          { author: 'alice', text: '[done] report' },
          { author: 'coordinator', text: 'REJECT @alice tests' },
        ],
        verdicts: [{ seq: 2, by: 'coordinator', producer: 'alice', kind: 'rejected' }],
      }
      const { pane } = await openGraph(swarm, cleanups, { language, width: 876 })
      await replayAt(pane, 1)
      assert.equal(markOf(pane, 'alice'), 'done', 'before the REJECT the final role reads Done')
      await replayAt(pane, 2)
      assert.equal(markOf(pane, 'alice'), 'must_act')
      const words = language === 'en' ? 'Must act · REJECT #2' : 'Precisa agir · REJECT #2'
      assert.ok(tipOf(pane, 'alice').endsWith(` · ${words}`), tipOf(pane, 'alice'))
    })
  }
}

// Seven Coders: the two oldest are delivered and await reviewer-1, so they fold into +2.
const sevenCoders = () => {
  const members = [lead(), member('reviewer-1', { role: 'verifier', option_hint: 'review', created_at: T, state: 'working' })]
  for (let i = 1; i <= 7; i += 1) {
    members.push(member(`coder-${i}`, { option_hint: 'code', created_at: T + i * 10, ...(i <= 2 ? awaiting(['reviewer-1']) : { state: 'working' }) }))
  }
  return { members }
}

for (const [language, words] of [
  ['en', 'Delivered · awaiting verdict from @reviewer-1'],
  ['pt-BR', 'Entregue · aguardando veredito de @reviewer-1'],
]) {
  test(`the +N badge has a reachable tooltip listing each folded Member with its state (${language})`, async () => {
    const { pane } = await openGraph(sevenCoders(), cleanups, { language, width: 876 })
    assert.equal(overflowOf(pane, 'job:Coder'), '+2')
    const tip = req(pane, '[data-colony-overflow-tip="job:Coder"]')
    assert.equal(tip.tagName, 'BUTTON')
    assert.equal(tip.style.pointerEvents, 'auto')
    const lines = tip.getAttribute('title').split('\n')
    assert.deepEqual(
      lines.map((line) => line.split(' · ').slice(1).join(' · ')),
      [`@coder-2 · ${words}`, `@coder-1 · ${words}`],
    )
    assert.equal(tip.getAttribute('aria-label'), lines.join('; '))
    await click(tip)
    assert.equal(absent(pane, '[data-colony-card="job:Coder"]'), false, 'the badge opens the cell card')
  })
}
