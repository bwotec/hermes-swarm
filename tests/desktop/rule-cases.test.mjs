// The pane shows what the shared stories expect, on the answers that the real engine gave to them.
// The other reader of tests/fixtures/rule-cases.json is tests/api/test_rule_cases.py, which also holds the recorded
// answers to the engine of today. A wanted difference between the two sides stands in the case, with its reason.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, button, cleanup, click, member, openPane, setup, showRetired, textOf, type } from './harness.mjs'
import { mockGraphWidth, req } from './colony-port.mjs'
import { decision, serveDecisions, showDecisions } from './decisions-backend.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const read = (name) => JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'))
const { cases: CASES, reasons: REASONS } = read('rule-cases')
const ANSWERS = read('rule-answers')
const LEAD = 'coordinator'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

/** The words of a state in English. A delivery says whom it waits for only once its Run ended. */
function wordsOf({ state, reason, verdict, waiting_on: waits = [], run_open: open, words }) {
  if (words) return words
  const names = waits.filter((name) => name !== LEAD || state === 'waiting').map((name) => `@${name}`).join(', ')
  if (state === 'awaiting_verdict' && open) return 'Delivered · Run still open'
  if (state === 'awaiting_verdict') return names ? `Delivered · awaiting verdict from ${names}` : "Delivered · awaiting the Lead's verdict"
  if (state === 'accepted') return `Accepted · #${verdict.seq}`
  if (reason === 'rejected') return `Must act · REJECT #${verdict.seq}`
  if (reason === 'stopped_without_done') return 'Must act · stopped without [done]'
  if (state === 'must_act') return 'Must act · unread Mentions'
  if (state === 'waiting') return `Waiting on ${names}`
  return { working: 'Working', done: 'Done', queued: 'Not started', retired: 'Retired', resting: 'Resting' }[state]
}

/** What the live view shows of each Member, and what Replay shows at the last post. */
function wanted({ members, replay = {}, failed = {} }) {
  const live = {}
  const last = {}
  for (const [name, state] of Object.entries(members)) {
    live[name] = failed[name]?.[0] ?? wordsOf(state)
    const other = replay[name]?.[0]
    if (other !== 'not enlisted') last[name] = wordsOf(other ? { state: other } : state) // else it has no ant yet
  }
  return { live, last }
}

/** The answer of the detail route: the recorded fields over the ones that no rule reads. */
function answerOver(res, answer) {
  const { overview, now: _now, threads: _threads, decisions: _decisions, ...fields } = answer
  const out = { ...res, ...fields, overview: { ...res.overview, members: overview }, head_seq: answer.messages.length, has_more: false }
  if (!('verdicts' in answer)) delete out.verdicts
  return out
}

async function openStory(answer) {
  const roster = answer.members.map((m, i) => member(m.name, { ...m, ...answer.overview[i] }))
  const env = await setup({ now: answer.now, swarms: [{ id: 'sw1', title: 'Ship', members: roster, plan: answer.plan, runs: answer.runs, posts: answer.messages }] })
  cleanups.push(() => env.unload())
  const { detail } = env.backend
  env.backend.detail = (swarm, query) => answerOver(detail(swarm, query), answer)
  return env
}

/** The words of an ant after a task of its own. A task of another Member stays in the text, and a missing one is named. */
function afterOwnTask(text, own) {
  if (!own.length) return text
  const task = own.find((title) => text.startsWith(`${title} · `))
  return task ? text.slice(task.length + 3) : `none of its tasks · ${text}`
}

/** The words of each ant, after its job, its name and a task that the story gives to it. */
const tipsOf = (pane, tasks) =>
  Object.fromEntries(
    [...pane.querySelectorAll('[data-colony-ant]')]
      .map((ant) => [ant.getAttribute('data-colony-ant'), ant.getAttribute('title')])
      .filter(([name]) => name !== LEAD)
      .map(([name, title]) => [name, title.split(` · @${name} · `)[1]])
      .map(([name, text]) => [name, afterOwnTask(text, tasks.filter((task) => [task.owner].flat().includes(name)).map((task) => task.title))]),
  )
const waitsOf = (pane) => [...pane.querySelectorAll('[data-waiting-link]')].map((el) => el.getAttribute('data-waiting-link')).sort()

const of = (...rules) => CASES.filter((item) => rules.includes(item.rule))
const told = CASES.filter((item) => item.rule !== 'decisions')

test('every wanted difference has a reason', () => {
  for (const { case: name, expect } of CASES) {
    const differences = [...Object.values(expect.replay ?? {}), ...Object.values(expect.failed ?? {}), ...Object.values(expect.unread ?? {}), ...(expect.no_owner ? [expect.no_owner] : [])]
    for (const [, reason] of differences) assert.equal(typeof REASONS[reason], 'string', `${name}: ${reason}`)
  }
  assert.deepEqual(CASES.map((item) => item.case), Object.keys(ANSWERS), 'one recorded answer for each story')
})

for (const { case: name, rule, plan, expect } of told) {
  test(`${rule}: ${name}`, async () => {
    const answer = ANSWERS[name]
    const { live, last } = wanted(expect)
    const tasks = (plan?.threads ?? []).flatMap((thread) => thread.tasks)
    const stage = mockGraphWidth(876, cleanups)
    const env = await openStory(answer)
    env.fake.focusChat('lead-session') // the chat of its Lead opens the Swarm
    const pane = await openPane(env)
    await click(button(pane, 'Graph'))
    await showRetired(pane)
    await stage.resize(876)
    assert.deepEqual(tipsOf(pane, tasks), live, 'live Colony')
    const waits = Object.entries(expect.members).flatMap(([from, m]) => (expect.failed?.[from] ? [] : (m.waiting_on ?? []).map((to) => `${from}->${to}`)))
    assert.deepEqual(waitsOf(pane), waits.sort(), 'arrows of the live Colony')
    await click(req(pane, '[data-replay-control="start"]'))
    await type(req(pane, '[data-replay-slider]'), String(answer.messages.length))
    assert.deepEqual(tipsOf(pane, tasks), last, 'Replay at the last post')
    assert.deepEqual(waitsOf(pane), [], 'Replay draws no waits')
  })
}

/** Replay as the pane freezes it from an answer, at the last post. */
function lastFrame(answer) {
  const detail = plugin.fullDetail('sw1', answerOver({ swarm: { state: 'active' }, overview: {} }, answer))
  const frozen = { posts: detail.messages, roster: detail.members, runs: detail.runs, plan: detail.plan, swarm: detail.swarm, detail }
  const frame = plugin.replayStateAt(frozen, frozen.posts.length, plugin.replayCheckpoints(frozen))
  return { detail, frozen, frame }
}

test('Replay at the last post folds the verdict and the judges that the engine sent', () => {
  let folded = 0
  for (const { case: name, expect } of of('markers', 'verdicts')) {
    const { frozen, frame } = lastFrame(ANSWERS[name])
    const deliveries = plugin.replayVerdictProjections(frozen, frame)
    for (const [member, state] of Object.entries(expect.members)) {
      if (!state.verdict) continue
      folded += 1
      const { verdict, waiting_on: waits } = deliveries.get(member)
      assert.deepEqual({ verdict, waits }, { verdict: state.verdict, waits: state.waiting_on ?? [] }, `${name}: ${member}`)
    }
  }
  assert.equal(folded >= 17, true, `${folded} deliveries`)
})

test('the owner and the state of every task are those of the engine', () => {
  for (const { case: name, expect, open } of of('tasks')) {
    const answer = ANSWERS[name]
    const { detail } = lastFrame(answer)
    const threads = plugin.planModel(detail.plan, detail.overview.members, detail.members).threads
    const ownerOf = ({ owners }) => (owners.length > 1 ? owners : (owners[0] ?? null))
    const shown = threads.map((thread) => [thread.title, thread.stateKey, thread.tasks.map((task) => [ownerOf(task), task.status])])
    // Several names, none of them on the roster: the engine sends no owner, and the pane names them in the engine's state.
    const isList = (i, j) => new Set([answer.plan.threads[i].tasks[j].owner].flat()).size > 1
    const asPane = (list) =>
      list.map(([title, state, tasks], i) => [title, state, tasks.map(([owner, s], j) => [owner, owner === null && !isList(i, j) ? expect.no_owner[0] : s])])
    assert.deepEqual(shown, asPane(answer.threads), `${name}: engine`)
    if (open !== 'threads') assert.deepEqual(shown, asPane(expect.threads), name)
  }
})

test('the Mentions map counts a post to everyone for the Members that it reached, live and in Replay', () => {
  for (const { case: name, expect } of of('reach')) {
    const { detail, frame } = lastFrame(ANSWERS[name])
    const live = plugin.mentionsFold(null, detail.messages, detail.members)
    for (const [where, { pairs }] of Object.entries({ live, replay: frame.fold })) {
      const reached = Object.entries(pairs).map(([pair, { broadcast }]) => [pair, broadcast])
      assert.deepEqual(Object.fromEntries(reached), expect.reach, `${name}: ${where}`)
    }
  }
})

for (const { rule, case: name, expect } of of('decisions')) {
  test(`${rule}: ${name}`, async () => {
    const env = await openStory(ANSWERS[name])
    serveDecisions(env.backend, 'sw1', ANSWERS[name].decisions.map((d) => decision(d.n, d)))
    // The list of the pane decides, not the number that the engine puts on the summary.
    const { summary } = env.backend
    env.backend.summary = (swarm) => ({ ...summary(swarm), open_decisions: 99 })
    const pane = await showDecisions(env)
    assert.equal(textOf(pane.querySelector('[data-tab="decisions"] [data-tab-count]')) || '0', String(expect.open_decisions))
  })
}
