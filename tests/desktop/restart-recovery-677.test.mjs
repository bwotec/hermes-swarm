// A Run that a restart of Hermes cut: calm on every surface, one warning when its Member does not come back,
// and nothing left when it works again. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, cleanup, click, member, memberRow, openMembers, run, textOf } from './harness.mjs'
import { req } from './colony-port.mjs'

const { antMarkTone, replayStateAt, statusSummary, translate } = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(cleanup)

const T = 1_800_000_000
const CALM = { status: 'idle', rule: 'run_interrupted', state: 'interrupted', state_reason: null }
const WARNING = { status: 'needs_attention', rule: 'run_unconfirmed', reason: 'run_unconfirmed', next_actor: 'coordinator', state: 'must_act', state_reason: 'interrupted' }
const WORKS = { status: 'working', rule: 'run_active', state: 'working', state_reason: null }
const NAMES = ['code-1', 'code-2', 'docs-1', 'data-1', 'data-2']
const WORDS = {
  en: {
    calm: 'Interrupted by a restart',
    line: 'Interrupted by a restart: @code-1, @code-2, @docs-1 (+2)',
    warning: 'Must act · interrupted by a restart',
    tip: 'No sign of life since Hermes started again',
    one: 'Lead: check @code-1, no sign of life since Hermes started again',
    all: 'Lead: check @code-1, @code-2, @docs-1 (+2), no sign of life since Hermes started again',
    fact: '@code-1: no sign of life since Hermes started again',
  },
  'pt-BR': {
    calm: 'Interrompido por uma reinicialização',
    line: 'Interrompidos por uma reinicialização: @code-1, @code-2, @docs-1 (+2)',
    warning: 'Precisa agir · interrompido por uma reinicialização',
    tip: 'Sem sinal de vida desde que o Hermes reiniciou',
    one: 'Lead: verificar @code-1, sem sinal de vida desde que o Hermes reiniciou',
    all: 'Lead: verificar @code-1, @code-2, @docs-1 (+2), sem sinal de vida desde que o Hermes reiniciou',
    fact: '@code-1: sem sinal de vida desde que o Hermes reiniciou',
  },
}

const lead = () => member('coordinator', { role: 'coordinator', status: 'idle', state: 'lead' })
const swarmOf = (row, names = NAMES, over = {}) => ({
  members: [lead(), ...names.map((name, i) => member(name, { created_at: T + i, last_post_seq: 1, ...row }))],
  runs: names.map((name) => run(name, { started_at: T })),
  plan: { goal: 'Shop', threads: [{ title: 'Shop', tasks: names.map((name) => ({ title: `Task of ${name}`, owner: name })) }] },
  ...over,
})
const attention = (pane) => [...pane.querySelectorAll('[data-attention-line]')].map((el) => textOf(el))

for (const [language, words] of Object.entries(WORDS)) {
  test(`calm: the word, no mark, no timer and no line of attention (${language})`, async () => {
    const { pane } = await openMembers({ language, swarm: swarmOf(CALM) })
    const row = memberRow(pane, 'code-1')
    const state = req(row, '[data-member-control="status"]')
    assert.equal(textOf(state), words.calm)
    assert.equal(state.closest('[data-tip]')?.getAttribute('data-tip').includes(words.tip) ?? textOf(row).includes(words.tip), true)
    absent(row, 'svg[data-ant-mark]')
    absent(row, '[data-run-timer]')
    await click(req(pane, '[data-tab="overview"]'))
    assert.deepEqual(attention(pane), [])
    absent(pane, '[data-needs-you]')
    absent(pane, '[data-run-timer]')
    assert.equal(textOf(req(pane, '[data-interrupted-line]')), words.line)
    await click(req(pane, '[data-tab="graph"]'))
    assert.equal(req(pane, '[data-colony-ant="code-1"]').getAttribute('title').includes(words.calm), true)
  })

  test(`later: one line for all, with what to check (${language})`, async () => {
    const { pane } = await openMembers({ language, swarm: swarmOf(WARNING) })
    assert.equal(textOf(req(memberRow(pane, 'code-1'), '[data-member-control="status"]')), words.warning)
    await click(req(pane, '[data-tab="overview"]'))
    assert.deepEqual(attention(pane), [words.all])
    absent(pane, '[data-interrupted-line]')
  })

  test(`later: one Member alone, and with a Lead that ended (${language})`, async () => {
    for (const [over, text] of [[{}, words.one], [{ lead_ended: true }, words.fact]]) {
      const { pane } = await openMembers({ language, swarm: swarmOf(WARNING, ['code-1'], over) })
      await click(req(pane, '[data-tab="overview"]'))
      assert.deepEqual(attention(pane), [text])
      await cleanup()
    }
  })
}

test('a Swarm without a post says it too, instead of the screen of a start', async () => {
  const { pane } = await openMembers({ swarm: swarmOf({ ...CALM, last_post_seq: null }, ['code-1']) })
  await click(req(pane, '[data-tab="overview"]'))
  assert.equal(textOf(req(pane, '[data-interrupted-line]')), 'Interrupted by a restart: @code-1')
})

test('a silent Run beside them keeps its own line and its own mark', async () => {
  const swarm = swarmOf(WARNING, ['code-1', 'code-2'])
  swarm.members.push(member('data-9', { ...WARNING, state_reason: 'silent_run', created_at: T + 9 }))
  const { pane } = await openMembers({ swarm })
  await click(req(pane, '[data-tab="overview"]'))
  assert.deepEqual(attention(pane), [
    'Lead: check @code-1, @code-2, no sign of life since Hermes started again',
    'Lead: check @data-9, its Run is open but silent (unconfirmed)',
  ])
  assert.deepEqual([antMarkTone(null, WARNING), antMarkTone(null, { ...WARNING, state_reason: 'silent_run' })], ['must_act', 'stuck'])
})

test('back at work: nothing of the restart is left', async () => {
  const cut = { ended_at: T + 700, end_status: 'unknown', last_activity_at: T + 100, ended_with_unread: true }
  const runs = NAMES.flatMap((name) => [run(name, { started_at: T, ...cut }), run(name, { started_at: T + 700 })])
  const { pane } = await openMembers({ swarm: swarmOf(WORKS, NAMES, { runs }) })
  assert.equal(textOf(req(memberRow(pane, 'code-1'), '[data-member-control="status"]')), 'Working')
  await click(req(pane, '[data-tab="overview"]'))
  assert.deepEqual(attention(pane), [])
  assert.equal(/restart|started again/i.test(textOf(pane)), false)
})

test('the text for the Lead names the state, not a stop', () => {
  const detail = { id: 'sw1', overview: { members: [{ name: 'code-1', ...CALM }] } }
  const text = statusSummary(detail, (key, vars) => translate('en', key, vars))
  assert.equal(text.includes('@code-1: Interrupted by a restart'), true)
})

test('Replay shows a cut Run at work only until its last known activity', () => {
  const posts = [50, 90, 400, 800].map((at, i) => ({ seq: i + 1, author: 'coordinator', kind: 'post', text: 'Note', mentions: [], created_at: T + at }))
  const roster = [{ name: 'coordinator', role: 'coordinator', created_at: T }, { name: 'code-1', role: 'worker', created_at: T }]
  const frames = (runs, row) => {
    const frozen = { posts, roster, runs, detail: { overview: { members: [{ name: 'code-1', ...row }] } } }
    return [1, 2, 3, 4].map((k) => replayStateAt(frozen, k).members['code-1'])
  }
  const cut = run('code-1', { id: 1, started_at: T, last_activity_at: T + 100 })
  const superseded = { ...cut, ended_at: T + 700, end_status: 'unknown' }
  assert.deepEqual(frames([superseded, run('code-1', { id: 2, started_at: T + 700 })], WORKS), ['working', 'working', 'resting', 'working'])
  assert.deepEqual(frames([cut], CALM), ['working', 'working', 'resting', 'resting'])
  assert.deepEqual(frames([cut], WARNING), ['working', 'working', 'resting', 'resting'])
  // Without a recorded activity the end is not known, and a normal end is the end.
  assert.deepEqual(frames([{ ...superseded, last_activity_at: null }], WORKS), ['working', 'working', 'working', 'resting'])
  assert.deepEqual(frames([{ ...superseded, end_status: 'completed' }], WORKS), ['working', 'working', 'working', 'resting'])
})
