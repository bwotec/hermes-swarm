// A Member whose last Run failed says so once: in Members, on its Team tile and in one line of the Overview for each
// cause, with the ways to the Member and to its conversation. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, fakeGateway, member, memberRow, openPane, run, settle, setup, textOf } from './harness.mjs'

const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) env.unload()
})

const T = 1_800_000_000
const LANGUAGES = ['en', 'pt-BR']
const REASONS = {
  en: {
    auth: 'login refused',
    billing: 'payment needed',
    limit: 'usage limit',
    overload: 'provider busy',
    timeout: 'timed out',
    provider: 'provider error',
    refusal: 'request refused',
    unknown: 'unknown cause',
  },
  'pt-BR': {
    auth: 'login recusado',
    billing: 'falta de crédito',
    limit: 'limite de uso',
    overload: 'provedor ocupado',
    timeout: 'tempo esgotado',
    provider: 'erro do provedor',
    refusal: 'pedido recusado',
    unknown: 'sem causa conhecida',
  },
}
const FAILED = { en: 'Failed', 'pt-BR': 'Falhou' }

/** What the engine says of a stopped Member, by what its last Run left behind. */
const STOPPED = { run_state: 'stopped' }
const NO_DONE = { ...STOPPED, status: 'idle', rule: 'run_ended', state: 'must_act', state_reason: 'stopped_without_done' }
const attention = (reason, over = {}) => ({ ...STOPPED, status: 'needs_attention', rule: reason, reason, state: 'must_act', next_actor: 'coordinator', evidence_seq: 1, ...over })
const UNREAD = attention('ended_with_unread', { unread_mentions: 1 })
const HANDOFF = attention('stopped_with_handoff', { rule: 'stopped_with_unread_mentions', unread_mentions: 1 })
const CHECKPOINT = { ...STOPPED, status: 'review', rule: 'checkpoint_awaiting_review', state: 'waiting', waiting_on: ['coordinator'], last_post_seq: 1, last_post_preview: '[checkpoint] Half is ready.' }
const QUESTION = attention('unanswered_question', { state: 'waiting', waiting_on: ['coordinator'], last_post_seq: 1, last_post_preview: 'Which one?' })
const PEER_QUESTION = { ...QUESTION, waiting_on: ['peer'], next_actor: 'peer' }
const verdict = (kind, seq = 2) => ({ kind, seq: kind === 'none' ? null : seq, by: null, pending: [] })
const DELIVERED = { ...STOPPED, status: 'done', rule: 'latest_post_done', state: 'awaiting_verdict', waiting_on: ['coordinator'], verdict: verdict('none'), last_post_seq: 1 }
const ACCEPTED = { ...DELIVERED, state: 'accepted', waiting_on: [], verdict: verdict('accepted') }
const REJECTED = { ...DELIVERED, state: 'must_act', state_reason: 'rejected', waiting_on: [], verdict: verdict('rejected') }
const UNREAD_REJECT = { ...REJECTED, status: 'needs_attention', rule: 'ended_with_unread', reason: 'ended_with_unread', next_actor: 'coordinator', evidence_seq: 2, unread_mentions: 1 }

const lead = () => member('coordinator', { role: 'coordinator', status: 'working', state: 'lead' })
const ended = (name, end_status, over = {}) => run(name, { subagent_id: `sa-${name}`, ended_at: T + 300, end_status, ...over })
const failed = (name, kind, facts = NO_DONE) => member(name, { subagent_id: `sa-${name}`, ...facts, ...(kind ? { failure_kind: kind } : {}) })
const PLAN = (names) => ({ threads: [{ title: 'Work', tasks: names.map((name) => ({ title: `Task of ${name}`, owner: name })) }] })
const stall = (reason, over = {}) => ({ stalled: true, reason, next_actor: 'coordinator', needs_you: false, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1, ...over })

/** The pane of one Swarm. Without `runs`, the last Run of every stopped Member failed. */
async function open(members, { language = 'en', runs, gateway, ...swarm } = {}) {
  const all = [lead(), ...members]
  const ends = runs ?? members.filter((m) => m.run_state === 'stopped').map((m) => ended(m.name, 'failed'))
  const env = await setup({ language, gateway, swarms: [{ id: 'sw1', title: 'Ship', plan: PLAN(members.map((m) => m.name)), members: all, runs: ends, ...swarm }] })
  envs.push(env)
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane, ids: env.backend.swarm('sw1') }
}
const show = (pane, tab) => click(pane.querySelector(`[data-tab="${tab}"]`))
const poll = async (env, change) => {
  await act(async () => change?.(env.backend.swarm('sw1')))
  env.backend.swarm('sw1').rev += 1
  await env.tick()
  await settle()
}

/** The state words of `name` in Members, and on its Team tile: what is written there and what is read out. */
async function words(pane, name) {
  await show(pane, 'members')
  const members = textOf(memberRow(pane, name).querySelector('[data-member-control="status"]'))
  const mark = memberRow(pane, name).querySelector('[data-ant-mark]')?.getAttribute('data-ant-mark') ?? null
  await show(pane, 'overview')
  const tile = pane.querySelector(`[data-team-tile="${name}"]`)
  const word = tile.querySelector('[data-needs-you]:not([aria-hidden])')
  return { members, mark, tile: word ? textOf(word) : null, spoken: tile.getAttribute('aria-label') }
}

for (const language of LANGUAGES) {
  test(`${language}: Members and the Team tile say Failed with each kind of failure in words`, async () => {
    const kinds = Object.keys(REASONS[language])
    const { pane } = await open(kinds.map((kind) => failed(`dev-${kind}`, kind)), { language })
    for (const kind of kinds) {
      const text = `${FAILED[language]} · ${REASONS[language][kind]}`
      const shown = await words(pane, `dev-${kind}`)
      assert.deepEqual(shown, { members: text, mark: 'must_act', tile: `${FAILED[language]} ${REASONS[language][kind]}`, spoken: `@dev-${kind} — ${text}` })
    }
  })

  test(`${language}: an older engine that sends no kind shows Failed without a reason`, async () => {
    const { pane } = await open([failed('dev-1')], { language })
    const text = FAILED[language]
    assert.deepEqual(await words(pane, 'dev-1'), { members: text, mark: 'must_act', tile: text, spoken: `@dev-1 — ${text}` })
  })

  test(`${language}: a Run that was interrupted has another word`, async () => {
    const { pane } = await open([failed('dev-1')], { language, runs: [ended('dev-1', 'interrupted')] })
    const text = { en: 'Interrupted', 'pt-BR': 'Interrompido' }[language]
    const shown = await words(pane, 'dev-1')
    assert.deepEqual([shown.members, shown.spoken], [text, `@dev-1 — ${text}`])
    assert.equal(textOf(pane.querySelector('[data-team-tile="dev-1"] [data-team-interrupted]')), text)
    assert.equal(absent(pane, '[data-attention-block]'), true, 'it can be on purpose, so nobody is called')
  })
}

test('a kind that this pane has no word for shows Failed without a raw word', async () => {
  const { pane } = await open([failed('dev-1', 'brand_new')])
  assert.equal((await words(pane, 'dev-1')).members, 'Failed')
})

test('the time limit of the host is a failure for an older engine too', async () => {
  const { pane } = await open([failed('dev-1')], { runs: [ended('dev-1', 'stale')] })
  assert.equal((await words(pane, 'dev-1')).members, 'Failed')
})

const LINE = {
  en: { lead: (names, why) => `Lead: check ${names} · Failed${why && `: ${why}`}`, fact: (names, why) => `${names} failed${why && `: ${why}`}` },
  'pt-BR': {
    lead: (names, why, many) => `Lead: verificar ${names} · ${many ? 'Falharam' : 'Falhou'}${why && `: ${why}`}`,
    fact: (names, why, many) => `${names} ${many ? 'falharam' : 'falhou'}${why && `: ${why}`}`,
  },
}
const linesOf = (pane) => [...pane.querySelectorAll('[data-attention-line]')].map((el) => [el.getAttribute('data-attention-line'), el.getAttribute('data-reason'), textOf(el)])
const failureLines = (pane) => linesOf(pane).filter(([, reason]) => reason === 'run_failed').map(([, , text]) => text)

for (const language of LANGUAGES) {
  test(`${language}: the Overview has one line to the Lead for each cause, with every Member of it`, async () => {
    const members = [failed('dev-1', 'auth'), failed('dev-2', 'limit', UNREAD), failed('dev-3', 'auth', CHECKPOINT)]
    const { pane } = await open(members, { language })
    const [line, why] = [LINE[language].lead, REASONS[language]]
    assert.deepEqual(linesOf(pane), [
      ['lead', 'run_failed', line('@dev-1, @dev-3', why.auth, true)],
      ['lead', 'run_failed', line('@dev-2', why.limit, false)],
    ])
  })

  test(`${language}: failures of an older engine are one line without a reason`, async () => {
    const { pane } = await open([failed('dev-1'), failed('dev-2')], { language })
    assert.deepEqual(failureLines(pane), [LINE[language].lead('@dev-1, @dev-2', '', true)])
  })

  test(`${language}: when the Lead has ended, the line tells the fact and calls nobody`, async () => {
    const { pane } = await open([failed('dev-1', 'auth'), failed('dev-2', 'auth')], { language, lead_ended: true })
    const text = LINE[language].fact('@dev-1, @dev-2', REASONS[language].auth, true)
    assert.deepEqual(linesOf(pane), [['fact', 'run_failed', text]])
  })
}

// Each thing that the engine can say of a Member beside its failed Run.
const BESIDE = {
  'nothing else': NO_DONE,
  'an unread Mention': UNREAD,
  'an unread handoff': HANDOFF,
  'a checkpoint that waits for the Lead': CHECKPOINT,
  'a question to the Lead': QUESTION,
  'a question to another Member': PEER_QUESTION,
}
const POSTS = [{ author: 'dev-1', text: '[checkpoint] Half is ready.', mentions: ['coordinator'] }, { author: 'peer', text: 'A post.' }]

for (const [what, facts] of Object.entries(BESIDE)) {
  for (const reason of [null, facts.reason ?? 'unknown', 'awaiting_decision']) {
    test(`a failure is shown once beside ${what}, ${reason ? `with a Stall for ${reason}` : 'without a Stall'}`, async () => {
      const members = [failed('dev-1', 'auth', facts), member('peer', { ...ACCEPTED })]
      const { pane } = await open(members, { runs: [ended('dev-1', 'failed'), ended('peer', 'completed')], posts: POSTS, ...(reason ? { stall: stall(reason) } : {}) })
      assert.deepEqual(linesOf(pane), [['lead', 'run_failed', 'Lead: check @dev-1 · Failed: login refused']])
      const overview = textOf(pane)
      for (const other of ['waits on', 'Waiting on', 'waiting on', 'In review', 'dev-1 asks', 'cause is unknown', 'cause not proven', 'unread handoff', 'has no answer yet', 'Stopped']) {
        assert.equal(overview.includes(other), false, `the Overview still says "${other}"`)
      }
      const banner = pane.querySelector('[data-stall-banner]')
      assert.equal(banner !== null, reason !== null)
      const decision = 'The Lead is waiting for your decision before the next step.'
      if (reason) assert.equal(textOf(banner).includes(decision), reason === 'awaiting_decision', 'a Stall for another reason keeps it')
      const { members: row } = await words(pane, 'dev-1')
      assert.equal(row, 'Failed · login refused')
      await show(pane, 'members')
      assert.equal(textOf(pane.querySelector('[data-lead-tally]')), 'Waiting: 1 must act')
    })
  }
}

const STANDS = {
  'a delivery that waits for a verdict': [DELIVERED, "Delivered · awaiting the Lead's verdict"],
  'an accepted delivery': [ACCEPTED, 'Accepted · #2'],
  'a rejected delivery': [REJECTED, 'Must act · REJECT #2'],
  'a rejected delivery whose REJECT is unread': [UNREAD_REJECT, 'Must act · REJECT #2'],
}
for (const [what, [facts, text]] of Object.entries(STANDS)) {
  test(`${what} keeps its words when the Run that made it failed at its end`, async () => {
    const { pane } = await open([failed('dev-1', null, facts)], { posts: POSTS })
    assert.equal((await words(pane, 'dev-1')).members, text)
    assert.deepEqual(failureLines(pane), [])
    assert.equal(textOf(pane).includes('Failed'), false)
  })
}

test('a Run that fails after the REJECT of an earlier delivery shows the failure and not the REJECT', async () => {
  const { pane } = await open([failed('dev-1', 'auth', UNREAD_REJECT)], { posts: POSTS })
  assert.equal((await words(pane, 'dev-1')).members, 'Failed · login refused')
  assert.deepEqual(linesOf(pane).map(([, , line]) => line), ['Lead: check @dev-1 · Failed: login refused'])
})

test('a Stall keeps its reason when a Member that did not fail explains it', async () => {
  const members = [failed('dev-1', 'auth', HANDOFF), member('dev-2', HANDOFF)]
  const { pane } = await open(members, { runs: [ended('dev-1', 'failed'), ended('dev-2', 'completed')], posts: POSTS, stall: stall('stopped_with_handoff') })
  assert.equal(textOf(pane.querySelector('[data-stall-reason-sr]')), 'A Member stopped with an unread handoff.')
})

test('a failure is no Decision, does not call the operator and keeps the lines of the other Members', async () => {
  const members = [failed('dev-1', 'auth'), member('dev-2', HANDOFF)]
  const { pane } = await open(members, { runs: [ended('dev-1', 'failed'), ended('dev-2', 'completed')], posts: POSTS })
  assert.deepEqual(linesOf(pane).map(([kind, reason]) => [kind, reason]), [['lead', 'run_failed'], ['lead', 'stopped_with_handoff']])
  assert.equal(pane.querySelector('[data-attention-block]').getAttribute('aria-label'), 'Needs attention')
  assert.equal(absent(pane, '[data-attention-line="decisions"]'), true)
})

test('a failed tool call inside a working Run is no error of the Member', async () => {
  const working = member('dev-1', { subagent_id: 'sa-dev-1', rule: 'run_active', state: 'working' })
  const runs = [ended('dev-1', 'failed'), run('dev-1', { subagent_id: 'sa-dev-1', started_at: T + 400 })]
  const audit = [{ id: 1, at: T, actor: 'dev-1', action: 'tool_error', detail: {} }]
  const { pane } = await open([working], { runs, audit })
  assert.equal((await words(pane, 'dev-1')).members, 'Working')
  assert.deepEqual(linesOf(pane), [])
})

const ENDS = {
  'a new Run': (swarm) => {
    Object.assign(swarm.members[1], { run_state: 'running', status: 'working', rule: 'run_active', state: 'working', state_reason: null })
    swarm.runs = [...swarm.runs, { ...swarm.runs[0], id: 9, ended_at: null, end_status: null }]
  },
  'a retirement': (swarm) => Object.assign(swarm.members[1], { run_state: 'killed', killed_at: T + 500, status: 'done', rule: 'member_killed', state: 'retired', state_reason: null }),
  'the close of the Swarm': (swarm) => {
    swarm.state = 'closed'
  },
}
for (const [what, change] of Object.entries(ENDS)) {
  for (const kind of ['auth', null]) {
    test(`the failure leaves every place with ${what}, ${kind ? 'with' : 'without'} a kind`, async () => {
      const { env, pane } = await open([failed('dev-1', kind)], { posts: POSTS })
      assert.equal(failureLines(pane).length, 1)
      await poll(env, (swarm) => {
        delete swarm.members[1].failure_kind
        change(swarm)
      })
      assert.deepEqual(failureLines(pane), [])
      assert.equal(textOf(pane).includes('Failed'), false)
      await show(pane, 'members')
      assert.equal(textOf(pane).includes('Failed'), false)
    })
  }
}

test('the Raw tab keeps the end of the Run after the failure is over', async () => {
  const { env, pane } = await open([failed('dev-1', 'auth')], { posts: POSTS })
  await poll(env, ENDS['a new Run'])
  await show(pane, 'history')
  await env.tick()
  await click(button(pane, 'swarm.json'))
  assert.equal(pane.textContent.includes('"end_status": "failed"'), true)
})

test('a poll that brings nothing new draws no more for a failed Member than for a stopped one', async () => {
  const drawn = []
  for (const end of ['failed', 'completed']) {
    const { env, pane } = await open([failed('dev-1', null, { ...NO_DONE, last_post_seq: 1 })], { runs: [ended('dev-1', end)], posts: POSTS })
    env.fake.tipLabels = []
    await env.tick()
    await env.tick()
    drawn.push(env.fake.tipLabels.length)
    env.fake.tipLabels = null
    assert.equal(failureLines(pane).length, end === 'failed' ? 1 : 0)
    await cleanup()
    envs.pop().unload()
  }
  assert.deepEqual(drawn, [0, 0])
})

const talk = (...names) => names.reduce((gateway, name) => gateway.child(`sa-${name}`, { rows: [{ role: 'assistant', text: `Words of ${name}`, timestamp: T }], running: false }), fakeGateway())
const linksOf = (pane) => [...pane.querySelectorAll('[data-reason="run_failed"] button')]

for (const language of LANGUAGES) {
  test(`${language}: each Member of a line has a link to its row and one to its conversation`, async () => {
    const { pane } = await open([failed('dev-1', 'auth'), failed('dev-2', 'auth')], { language, gateway: talk('dev-1', 'dev-2') })
    const transcript = { en: 'Transcript for @', 'pt-BR': 'Transcrição de @' }[language]
    assert.deepEqual(
      linksOf(pane).map((el) => textOf(el) || el.getAttribute('aria-label')),
      ['@dev-1', `${transcript}dev-1`, '@dev-2', `${transcript}dev-2`],
    )
    await click(linksOf(pane)[3])
    assert.equal(textOf(pane.querySelector('[data-transcript="dev-2"]')).includes('Words of dev-2'), true)
  })
}

test('the name of a failed Member opens its row in Members with the focus on it', async () => {
  const { pane } = await open([failed('dev-1', 'auth'), failed('dev-2', 'auth')])
  await click(linksOf(pane)[2])
  assert.equal(pane.querySelector('[role="tab"][aria-selected="true"]').getAttribute('data-tab'), 'members')
  assert.equal(memberRow(pane, 'dev-2').contains(document.activeElement), true)
})

test('without a conversation there is no link to one, in the Overview and in Members', async () => {
  const { pane } = await open([failed('dev-1', 'auth'), { ...failed('dev-2', 'auth'), subagent_id: null }])
  assert.deepEqual(linksOf(pane).map((el) => el.getAttribute('aria-label') ?? textOf(el)), ['@dev-1', 'Transcript for @dev-1', '@dev-2'])
  await show(pane, 'members')
  const hasButton = (name) => !absent(memberRow(pane, name), '[data-member-control="transcript"]')
  assert.deepEqual([hasButton('dev-1'), hasButton('dev-2')], [true, false])
})
