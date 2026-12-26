// A REJECT that comes after the end of a Run is unread, but that Run did not end with unread Mentions: no view says so.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, memberRow, openPane, run, setup, textOf } from './harness.mjs'

const envs = []
afterEach(async () => {
  while (envs.length) envs.pop().unload()
  await cleanup()
})

const T = 1_800_000_000
const lead = member('coordinator', { role: 'coordinator', state: 'lead' })
/** What the engine sends for a stopped Member with an unread REJECT, whatever its Run ended with. */
const REJECTED = {
  run_state: 'stopped', status: 'needs_attention', rule: 'ended_with_unread', reason: 'ended_with_unread', state: 'must_act', state_reason: 'rejected',
  next_actor: 'coordinator', evidence_seq: 2, unread_mentions: 1, last_post_seq: 1, last_post_preview: '[done] Written.', verdict: { kind: 'rejected', seq: 2, by: ['coordinator'], pending: [] },
}
const UNREAD = { ...REJECTED, state_reason: null, verdict: null, evidence_seq: 1 }
const posts = [{ author: 'writer-1', text: '@coordinator [done] Written.' }, { author: 'coordinator', text: 'REJECT @writer-1: one sentence is wrong.' }]
const plan = { threads: [{ title: 'Texts', tasks: [{ title: 'Write the texts', owner: 'writer-1' }] }] }
const stall = { stalled: true, reason: 'ended_with_unread', next_actor: 'coordinator', needs_you: false, evidence_seq: 2, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }
const endedRun = (ended_with_unread, name = 'writer-1') => run(name, { id: 1, subagent_id: `sa-${name}`, started_at: T, ended_at: T + 60, end_status: 'completed', ended_with_unread })

async function open({ facts = REJECTED, runs = [endedRun(false)], others = [], language = 'en', ...swarm } = {}) {
  const members = [lead, member('writer-1', { subagent_id: 'sa-writer-1', ...facts }), ...others]
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, runs, posts, plan, ...swarm }] })
  envs.push(env)
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}
const show = (pane, tab) => click(pane.querySelector(`[data-tab="${tab}"]`))
const lineOf = (pane) => textOf(pane.querySelector('[data-ended-unread]'))
const attention = (pane) => [...pane.querySelectorAll('[data-attention-line]')].map((el) => [el.getAttribute('data-attention-line'), el.getAttribute('data-reason'), textOf(el)])

/** The claim about the Run in any place of the pane, tooltips and names for a screen reader included. */
const CLAIM = /ended with unread|when its last Run ended|terminou com men|ao fim do último Run/i
const WORDS = {
  en: { state: 'Must act · REJECT #2', line: 'Had unread Mentions when its last Run ended', lead: 'Lead: continue @writer-1, it has an unread REJECT · #2', fact: '@writer-1 has an unread REJECT · #2', stall: 'A Member has an unread REJECT.', tip: 'A REJECT of the delivery is still unread', oldLead: 'Lead: continue @writer-1, its Run ended with unread Mentions · #2', oldStall: "A Member's Run ended with unread Mentions." },
  'pt-BR': { state: 'Precisa agir · REJECT #2', line: 'Tinha Menções não lidas ao fim do último Run', lead: 'Lead: continuar @writer-1, que tem um REJECT não lido · #2', fact: '@writer-1 tem um REJECT não lido · #2', stall: 'Um Membro tem um REJECT não lido.', tip: 'Um REJECT da entrega ainda não foi lido', oldLead: 'Lead: continuar @writer-1, cujo Run terminou com menções não lidas · #2', oldStall: 'O Run de um Membro terminou com menções não lidas.' },
}

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: a REJECT after the Run says Must act with its number, and no view speaks of unread Mentions of that Run`, async () => {
    const { pane } = await open({ language, stall })
    await show(pane, 'members')
    assert.equal(textOf(memberRow(pane, 'writer-1').querySelector('[data-status]')), words.state)
    assert.equal(absent(pane, '[data-ended-unread]'), true)
    assert.equal(memberRow(pane, 'writer-1').innerHTML.includes(words.tip), true, 'the tooltip has the true cause')
    assert.doesNotMatch(pane.innerHTML, CLAIM, 'Members')

    await show(pane, 'overview')
    assert.deepEqual(attention(pane), [['lead', 'ended_with_unread', words.lead]])
    assert.equal(textOf(pane.querySelector('[data-stall-reason-sr]')), words.stall)
    await click(pane.querySelector('[data-thread-card="thread-0"] button'))
    assert.doesNotMatch(pane.innerHTML, CLAIM, 'Overview')

    await show(pane, 'graph')
    await click(pane.querySelector('[data-colony-cell-btn^="job:"]'))
    assert.equal(textOf(pane.querySelector('[data-colony-card-row="writer-1"]')).includes(words.state), true)
    assert.doesNotMatch(pane.innerHTML, CLAIM, 'Graph')

    await show(pane, 'members')
    await click(memberRow(pane, 'writer-1').querySelector('[data-member-control="transcript"]'))
    assert.equal(absent(pane, '[data-transcript="writer-1"]'), false)
    assert.doesNotMatch(pane.innerHTML, CLAIM, 'transcript')
  })

  test(`${language}: a Run that did end with unread Mentions keeps every sentence when a REJECT follows`, async () => {
    const { pane } = await open({ language, stall, runs: [endedRun(true)] })
    assert.deepEqual(attention(pane), [['lead', 'ended_with_unread', words.oldLead]])
    assert.equal(textOf(pane.querySelector('[data-stall-reason-sr]')), words.oldStall)
    await show(pane, 'members')
    assert.equal(textOf(memberRow(pane, 'writer-1').querySelector('[data-status]')), words.state)
    assert.equal(lineOf(memberRow(pane, 'writer-1')), words.line)
  })

  test(`${language}: with an ended Lead the line states the unread REJECT as a fact`, async () => {
    const { pane } = await open({ language, lead_ended: true })
    assert.deepEqual(attention(pane), [['fact', 'ended_with_unread', words.fact]])
  })
}

test('the newest Run decides, and without a Run the REJECT does', async () => {
  for (const [label, runs, facts, isSaid] of [
    ['an older Run ended with unread Mentions', [endedRun(true), { ...endedRun(false), id: 2 }], REJECTED, false],
    ['only the newest one did', [endedRun(false), { ...endedRun(true), id: 2 }], REJECTED, true],
    ['no Run, a REJECT', [], REJECTED, false],
    ['no Run, no REJECT', [], UNREAD, true],
  ]) {
    const { pane } = await open({ runs, facts })
    await show(pane, 'members')
    assert.equal(!absent(pane, '[data-ended-unread]'), isSaid, label)
    await cleanup()
  }
})

test('a Swarm that ended does not say it either', async () => {
  for (const state of ['closed', 'abandoned']) {
    const { pane } = await open({ state })
    await show(pane, 'members')
    assert.doesNotMatch(pane.innerHTML, CLAIM, state)
    await cleanup()
  }
})

test('the Stall names the cause of the row it stands for', async () => {
  const other = member('writer-2', { subagent_id: 'sa-writer-2', ...UNREAD })
  const runs = [endedRun(false), endedRun(true, 'writer-2')]
  for (const [evidence_seq, sentence] of [[2, WORDS.en.stall], [1, WORDS.en.oldStall]]) {
    const { pane } = await open({ runs, others: [other], stall: { ...stall, evidence_seq } })
    assert.equal(textOf(pane.querySelector('[data-stall-reason-sr]')), sentence)
    await cleanup()
  }
})

test('state, colour, mark, order and section are the same with and without the line', async () => {
  const others = [member('coder-1', { run_state: 'running', status: 'working', state: 'working', rule: 'run_active', subagent_id: 'sa-coder-1' })]
  const looks = []
  for (const didEndUnread of [false, true]) {
    const { pane } = await open({ runs: [endedRun(didEndUnread)], others, stall })
    const tile = pane.querySelector('[data-team-tile="writer-1"]')
    const overview = [tile.getAttribute('aria-label'), tile.getAttribute('style'), textOf(tile), pane.querySelector('[data-attention-seq]').getAttribute('data-attention-seq')]
    await show(pane, 'members')
    const row = memberRow(pane, 'writer-1')
    row.querySelector('[data-ended-unread]')?.remove()
    looks.push([overview, [...pane.querySelectorAll('[data-member-group], [data-member-row]')].map((el) => el.getAttribute('data-member-group') ?? el.getAttribute('data-member-row')), row.querySelector('[data-ant]').parentElement.outerHTML, row.querySelector('[data-status]').outerHTML, textOf(row)])
    await cleanup()
  }
  assert.deepEqual(looks[0], looks[1])
})
