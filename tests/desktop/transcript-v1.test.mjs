// Worker Transcript Viewer — formatTime cache, zero re-render on empty/detail polls,
// incremental append rendering, 300-row cap with omitted notice, resume on new Run, accessibility
// focus & live status, and hairline/monospace viewer look.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeGateway,
  member,
  memberRow,
  openMembers,
  run,
  settle,
  textOf,
} from './harness.mjs'

const { formatTime } = await import(pathToFileURL(PLUGIN_PATH).href)

afterEach(cleanup)

const TAIL_MS = 3000
const DETAIL_MS = 1500
const TRANSCRIPT_MAX_ROWS = 300

const user = (text, timestamp = 1_800_000_010) => ({ role: 'user', text, timestamp, row_kind: 'message' })
const assistant = (text, timestamp = 1_800_000_030) => ({ role: 'assistant', text, timestamp, row_kind: 'message' })
const tool = (name, context, timestamp = 1_800_000_020) => ({ role: 'tool', name, context, timestamp })

const baseMembers = () => [
  member('coordinator', { role: 'coordinator', status: 'queued', rule: 'awaiting_start' }),
  member('impl-1', { option_hint: 'code', subagent_id: 'sa-1', child_session_id: 'child-1' }),
  member('impl-2', { option_hint: 'code', subagent_id: 'sa-2', child_session_id: 'child-2' }),
  member('verifier', { role: 'verifier', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
]
const baseRuns = () => [run('impl-1', { subagent_id: 'sa-1' }), run('impl-2', { subagent_id: 'sa-2' })]

const panelText = (pane) => textOf(pane.querySelector('[data-transcript]'))
const rowCount = (pane) => pane.querySelectorAll('[data-transcript-row]').length
const transcriptRequests = (env) => env.fake.requests.filter((r) => r.method === 'session.transcript')
const tailTimers = (env) => env.liveIntervals().filter((timer) => timer.ms === TAIL_MS).length

async function openTranscript(pane, name, label = 'Transcript') {
  const btn = button(memberRow(pane, name), label)
  btn.focus()
  await click(btn)
}

/** Run only live intervals matching `ms` once. */
async function tickInterval(env, ms) {
  await act(async () => {
    for (const timer of env.liveIntervals().filter((t) => t.ms === ms)) await timer.fn()
  })
  await settle()
}

/** Spy on Intl.DateTimeFormat.prototype.format invocations; returns `{ count(), restore() }`. */
function spyDateFormat() {
  const proto = Intl.DateTimeFormat.prototype
  const origDesc = Object.getOwnPropertyDescriptor(proto, 'format')
  let calls = 0
  Object.defineProperty(proto, 'format', {
    configurable: true,
    get() {
      const bound = origDesc.get.call(this)
      return (...args) => {
        calls += 1
        return bound(...args)
      }
    },
  })
  return {
    count: () => calls,
    reset: () => {
      calls = 0
    },
    restore: () => {
      Object.defineProperty(proto, 'format', origDesc)
    },
  }
}

/** Local wrapper around `fakeGateway` that can resume a finished subagent on the same cursor. */
function resumableGateway(opts) {
  const gw = fakeGateway(opts)
  const resumed = new Set()
  const origFinish = gw.finish
  const origHandle = gw.handle
  gw.resume = (subagentId) => {
    resumed.add(subagentId)
  }
  gw.finish = (subagentId) => {
    resumed.delete(subagentId)
    return origFinish(subagentId)
  }
  gw.handle = async (method, params) => {
    const res = await origHandle(method, params)
    if (method === 'session.transcript' && res?.available && resumed.has(params.subagent_id)) {
      return { ...res, running: true }
    }
    return res
  }
  return gw
}

function hasMonoFont(el, stopAt) {
  let cur = el
  while (cur) {
    if (/--dt-font-mono|monospace/.test(cur.style?.fontFamily ?? '')) return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

function hasUppercaseTransform(el, stopAt) {
  let cur = el
  while (cur) {
    if (cur.style?.textTransform === 'uppercase') return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

function exactBox(root, pattern) {
  if (!root) return null
  const matches = [...root.querySelectorAll('*')].filter((el) => pattern.test(textOf(el)))
  return matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] ?? null
}

// -- 1. formatTime caching (MUST run first, before any earlier formatTime call in this file) ------

test('formatTime caches one Intl.DateTimeFormat per language, returns empty string for non-numbers, and falls back to ISO on throw', () => {
  assert.equal(formatTime(undefined, 'en'), '')
  assert.equal(formatTime(null, 'en'), '')
  assert.equal(formatTime('1800000000', 'en'), '')
  assert.equal(formatTime({}, 'en'), '')

  const OrigDateTimeFormat = Intl.DateTimeFormat
  const created = []
  Intl.DateTimeFormat = new Proxy(OrigDateTimeFormat, {
    construct(target, args, newTarget) {
      if (args[0] === 'x-broken-locale') throw new RangeError('broken locale')
      created.push(args[0])
      return Reflect.construct(target, args, newTarget)
    },
    apply(target, thisArg, args) {
      if (args[0] === 'x-broken-locale') throw new RangeError('broken locale')
      created.push(args[0])
      return Reflect.apply(target, thisArg, args)
    },
  })
  try {
    const en1 = formatTime(1_800_000_000, 'en')
    const en2 = formatTime(1_800_000_060, 'en')
    const en3 = formatTime(1_800_000_120, 'en')
    assert.equal(typeof en1 === 'string' && en1.length > 0, true)
    assert.equal(typeof en2 === 'string' && en2.length > 0, true)
    assert.equal(typeof en3 === 'string' && en3.length > 0, true)
    assert.equal(created.length, 1, `expected 1 formatter for en, got ${created.length}: ${created.join(', ')}`)

    const pt1 = formatTime(1_800_000_000, 'pt-BR')
    const pt2 = formatTime(1_800_000_060, 'pt-BR')
    assert.equal(typeof pt1 === 'string' && pt1.length > 0, true)
    assert.equal(typeof pt2 === 'string' && pt2.length > 0, true)
    assert.equal(created.length, 2, `expected 2 formatters total (en + pt-BR), got ${created.length}`)

    // Reusing both languages constructs zero additional formatters.
    formatTime(1_800_000_180, 'en')
    formatTime(1_800_000_240, 'pt-BR')
    assert.equal(created.length, 2, 'subsequent calls reuse cached formatters')

    // Throwing constructor falls back to ISO string instead of throwing.
    assert.equal(formatTime(1_800_000_000, 'x-broken-locale'), new Date(1_800_000_000 * 1000).toISOString())
  } finally {
    Intl.DateTimeFormat = OrigDateTimeFormat
  }
})

// -- 2. Performance: no re-render on empty/detail poll; incremental append ------------------------

test('empty tail polls and 1.5s detail polls render no existing transcript row again', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => assistant(`line ${i}`, 1_800_000_010 + i))
  const gateway = fakeGateway().child('sa-1', { rows, running: true })
  const { env, pane } = await openMembers({ gateway, swarm: { members: baseMembers(), runs: baseRuns() } })

  const spy = spyDateFormat()
  try {
    await openTranscript(pane, 'impl-1')
    assert.equal(rowCount(pane), 5)
    assert.equal(spy.count(), 5, 'initial render formats each of the 5 rows once')

    // Empty 3s tail poll: 0 existing rows re-rendered.
    await tickInterval(env, TAIL_MS)
    assert.equal(spy.count(), 5, 'empty tail poll renders zero existing rows')

    // 1.5s detail poll with unchanged detail: 0 rows re-rendered.
    await tickInterval(env, DETAIL_MS)
    assert.equal(spy.count(), 5, 'unchanged detail poll renders zero existing rows')

    // 1.5s detail poll with updated detail (new Board post bumps rev & re-renders MembersTab):
    // still 0 existing transcript rows re-rendered!
    env.backend.addPost('sw1', { author: 'coordinator', text: 'unrelated update' })
    await tickInterval(env, DETAIL_MS)
    assert.equal(spy.count(), 5, 'detail update re-renders zero existing transcript rows')

    // Combined tick with no new transcript rows: still 0.
    await env.tick()
    assert.equal(spy.count(), 5, 'combined idle tick renders zero existing rows')
  } finally {
    spy.restore()
  }
})

test('a tail poll appending K rows renders only those K new rows', async () => {
  const initial = Array.from({ length: 6 }, (_, i) => assistant(`init ${i}`, 1_800_000_010 + i))
  const gateway = fakeGateway().child('sa-1', { rows: initial, running: true })
  const { env, pane } = await openMembers({ gateway, swarm: { members: baseMembers(), runs: baseRuns() } })

  const spy = spyDateFormat()
  try {
    await openTranscript(pane, 'impl-1')
    assert.equal(spy.count(), 6, 'initial render formats 6 rows')

    gateway.append(
      'sa-1',
      user('follow-up', 1_800_000_100),
      tool('terminal', 'echo ok', 1_800_000_101),
      assistant('done', 1_800_000_102),
    )
    await env.tick()
    assert.equal(rowCount(pane), 9)
    assert.equal(spy.count(), 9, 'only the 3 appended rows formatted (+3, not +9)')
  } finally {
    spy.restore()
  }
})

// -- 3. Row cap (TRANSCRIPT_MAX_ROWS = 300), omitted notice, eviction memo, reset, finish ---------

test('above 300 rows the viewer keeps the newest 300, shows omitted notice, appends cheaply across eviction, and resets on reset:true', async () => {
  const initial = Array.from({ length: 350 }, (_, i) => assistant(`row-${i}`, 1_800_000_000 + i))
  const gateway = fakeGateway().child('sa-1', { rows: initial, running: true })
  const { env, pane } = await openMembers({ gateway, swarm: { members: baseMembers(), runs: baseRuns() } })

  await openTranscript(pane, 'impl-1')
  assert.equal(rowCount(pane), TRANSCRIPT_MAX_ROWS, 'capped at 300 rows')
  const firstText = textOf(pane.querySelector('[data-transcript-row]'))
  const allRows = [...pane.querySelectorAll('[data-transcript-row]')]
  const lastText = textOf(allRows.at(-1))
  assert.match(firstText, /row-349\b/, 'newest kept row is row-349, drawn first')
  assert.match(lastText, /row-50\b/, 'oldest kept row is row-50, drawn last')
  assert.doesNotMatch(panelText(pane), /\brow-0\b/, 'evicted row-0 is not rendered')

  const omitted = pane.querySelector('[data-transcript-omitted]')
  assert.equal(omitted !== null, true, 'earlier-rows notice is shown')
  assert.match(textOf(omitted), /\b50\b/, 'omitted notice states 50 earlier rows')

  // Appending 2 rows at the cap evicts 2 oldest and renders ONLY the 2 new rows!
  const spy = spyDateFormat()
  try {
    gateway.append('sa-1', assistant('row-350', 1_800_001_000), assistant('row-351', 1_800_001_001))
    await env.tick()
    assert.equal(rowCount(pane), TRANSCRIPT_MAX_ROWS)
    assert.match(textOf(pane.querySelector('[data-transcript-omitted]')), /\b52\b/, 'omitted count increases to 52')
    assert.match(textOf(pane.querySelector('[data-transcript-row]')), /row-351\b/)
    assert.match(textOf([...pane.querySelectorAll('[data-transcript-row]')].at(-1)), /row-52\b/)
    assert.equal(spy.count(), 2, 'stable keys render only the 2 newly appended rows (+2, not +300)')
  } finally {
    spy.restore()
  }

  // reset: true replaces rows and clears omitted count.
  gateway.replace('sa-1', [user('fresh-0'), assistant('fresh-1')])
  await env.tick()
  assert.equal(rowCount(pane), 2)
  assert.equal(absent(pane, '[data-transcript-omitted]'), true, 'reset clears omitted notice')
  assert.match(panelText(pane), /fresh-0/)
  assert.match(panelText(pane), /fresh-1/)
  assert.doesNotMatch(panelText(pane), /row-351/)
})

test('a finished transcript above 300 rows keeps the newest 300, states omitted count, and stops the tail', async () => {
  const rows = Array.from({ length: 450 }, (_, i) => assistant(`msg-${i}`, 1_800_000_000 + i))
  const gateway = fakeGateway().child('sa-1', { rows, running: false })
  const { env, pane } = await openMembers({ gateway, swarm: { members: baseMembers(), runs: baseRuns() } })

  await openTranscript(pane, 'impl-1')
  assert.equal(rowCount(pane), TRANSCRIPT_MAX_ROWS)
  assert.match(textOf(pane.querySelector('[data-transcript-omitted]')), /\b150\b/)
  assert.match(textOf(pane.querySelector('[data-transcript-row]')), /msg-449\b/)
  assert.equal(tailTimers(env), 0, 'tail stops when finished')
  assert.match(panelText(pane), /Finished\./)

  const asked = transcriptRequests(env).length
  await env.tick()
  assert.equal(transcriptRequests(env).length, asked, 'no further polling after finished')
})

for (const [language, label, singularWord, pluralWord] of [
  ['en', 'Transcript', /\brow\b/i, /\brows\b/i],
  ['pt-BR', 'Transcrição', /\blinha\b/i, /\blinhas\b/i],
]) {
  test(`${language}: omitted-rows notice uses singular for 1 and plural for >1`, async () => {
    const makeRows = (n) => Array.from({ length: n }, (_, i) => assistant(`r-${i}`, 1_800_000_000 + i))

    const gw1 = fakeGateway().child('sa-1', { rows: makeRows(301), running: false })
    const { pane: pane1 } = await openMembers({ language, gateway: gw1, swarm: { members: baseMembers(), runs: baseRuns() } })
    await openTranscript(pane1, 'impl-1', label)
    const text1 = textOf(pane1.querySelector('[data-transcript-omitted]'))
    assert.match(text1, /\b1\b/, `${language} singular count in: ${text1}`)
    assert.match(text1, singularWord, `${language} singular noun in: ${text1}`)
    assert.doesNotMatch(text1, pluralWord, `${language} singular does not use plural noun in: ${text1}`)
    await cleanup()

    const gw5 = fakeGateway().child('sa-1', { rows: makeRows(305), running: false })
    const { pane: pane5 } = await openMembers({ language, gateway: gw5, swarm: { members: baseMembers(), runs: baseRuns() } })
    await openTranscript(pane5, 'impl-1', label)
    const text5 = textOf(pane5.querySelector('[data-transcript-omitted]'))
    assert.match(text5, /\b5\b/, `${language} plural count in: ${text5}`)
    assert.match(text5, pluralWord, `${language} plural noun in: ${text5}`)
    assert.notEqual(text1.replace(/\b1\b/g, 'N'), text5.replace(/\b5\b/g, 'N'), `${language} singular and plural templates differ`)
  })
}

// -- 4. Resume on new Run (same subagent_id) and negative cases -----------------------------------

test('a finished viewer left open resumes when its Member gets a new Run on the same subagent_id, appends without duplicates, and stops again on finish', async () => {
  const gateway = resumableGateway().child('sa-1', { rows: [user('First run')], running: true })
  const members = baseMembers()
  const runs = [run('impl-1', { subagent_id: 'sa-1' }), run('impl-2', { subagent_id: 'sa-2' })]
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs } })

  await openTranscript(pane, 'impl-1')
  assert.equal(tailTimers(env), 1)

  // Finish Run 1.
  gateway.append('sa-1', assistant('Run 1 done.'))
  gateway.finish('sa-1')
  const sw = env.backend.swarm('sw1')
  sw.runs[0].ended_at = 1_800_000_100
  sw.runs[0].end_status = 'completed'
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'done', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.equal(tailTimers(env), 0, 'tail stopped after Run 1')
  assert.match(panelText(pane), /Finished\./)
  const rowBodies = () => [...pane.querySelectorAll('[data-transcript-row]')].map((el) => textOf(el.lastElementChild))
  assert.deepEqual(rowBodies(), ['Run 1 done.', 'First run'])

  // Lead resumes impl-1 with continue (new Run 2 on the SAME subagent_id `sa-1`).
  const beforeResumeReqs = transcriptRequests(env).length
  gateway.resume('sa-1')
  gateway.append('sa-1', user('Continue please'), assistant('Working on Run 2.'))
  sw.runs.push({
    id: sw.runs.length + 1,
    swarm_id: 'sw1',
    member: 'impl-1',
    subagent_id: 'sa-1',
    child_session_id: 'child-1',
    delegation_id: null,
    started_at: 1_800_000_200,
    ended_at: null,
    end_status: null,
    ended_with_unread: false,
    summary_redacted: null,
  })
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'running', status: 'working', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  // Viewer stayed open, resumed from cursor (no restart/duplicates), notice returned to Running.
  assert.equal(pane.querySelector('[data-transcript]')?.getAttribute('data-transcript'), 'impl-1')
  assert.equal(tailTimers(env), 1, 'tail restarted for Run 2')
  assert.match(panelText(pane), /Running/)
  assert.doesNotMatch(panelText(pane), /Finished\./)
  assert.deepEqual(rowBodies(), ['Working on Run 2.', 'Continue please', 'Run 1 done.', 'First run'])
  const resumedReqs = transcriptRequests(env).slice(beforeResumeReqs)
  assert.equal(resumedReqs.length >= 1, true, 'polled transcript after resume')
  assert.equal(resumedReqs[0].params.cursor, 'cursor:lead-session:sa-1:oldest:2', 'resumed from previous cursor without resetting')

  // Run 2 finishes -> final row lands and tail stops again.
  gateway.append('sa-1', assistant('Run 2 done.'))
  gateway.finish('sa-1')
  sw.runs.at(-1).ended_at = 1_800_000_300
  sw.runs.at(-1).end_status = 'completed'
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'done', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.deepEqual(rowBodies(), ['Run 2 done.', 'Working on Run 2.', 'Continue please', 'Run 1 done.', 'First run'])
  assert.equal(tailTimers(env), 0, 'tail stops again after Run 2 finishes')
  assert.match(panelText(pane), /Finished\./)
  const askedAfterRun2 = transcriptRequests(env).length
  await env.tick()
  await env.tick()
  assert.equal(transcriptRequests(env).length, askedAfterRun2, 'no extra requests after Run 2 finishes')
})

test('a finished viewer does not spuriously resume on unchanged detail, unrelated Board posts, or delayed backend catch-up', async () => {
  const gateway = resumableGateway().child('sa-1', { rows: [user('Task 1')], running: true })
  const members = baseMembers()
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs: baseRuns() } })

  await openTranscript(pane, 'impl-1')
  // Gateway finishes while backend STILL says run_state: 'running' (as in transcript.test.mjs).
  gateway.finish('sa-1')
  await env.tick()
  assert.equal(tailTimers(env), 0)
  assert.match(panelText(pane), /Finished\./)

  const asked = transcriptRequests(env).length
  // Unchanged polls + unrelated Board post bumping rev must NOT trigger a resume.
  await env.tick()
  env.backend.addPost('sw1', { author: 'coordinator', text: 'Board activity' })
  await env.tick()
  assert.equal(transcriptRequests(env).length, asked, 'no spurious resume while detail still shows old Run')
  assert.equal(tailTimers(env), 0)

  // Backend catches up to run_state: 'stopped' on Run 1 -> still must NOT trigger a resume.
  const sw = env.backend.swarm('sw1')
  sw.runs[0].ended_at = 1_800_000_100
  sw.runs[0].end_status = 'completed'
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'done', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()
  assert.equal(transcriptRequests(env).length, asked, 'catching up to stopped does not trigger resume')
  assert.equal(tailTimers(env), 0)

  // Now a genuine Run 2 starts -> DOES resume!
  gateway.resume('sa-1')
  gateway.append('sa-1', assistant('Resumed cleanly'))
  sw.runs.push({
    id: sw.runs.length + 1,
    swarm_id: 'sw1',
    member: 'impl-1',
    subagent_id: 'sa-1',
    child_session_id: 'child-1',
    delegation_id: null,
    started_at: 1_800_000_200,
    ended_at: null,
    end_status: null,
    ended_with_unread: false,
    summary_redacted: null,
  })
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'running', status: 'working', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()
  assert.equal(tailTimers(env), 1)
  assert.match(panelText(pane), /Resumed cleanly/)
})

test('unavailable and refused viewers never resume on a new Run; a rebound subagent_id still closes a finished viewer', async () => {
  const pushNewRun = (env, members, subagentId = 'sa-1') => {
    const sw = env.backend.swarm('sw1')
    sw.runs.push({
      id: sw.runs.length + 1,
      swarm_id: 'sw1',
      member: 'impl-1',
      subagent_id: subagentId,
      child_session_id: 'child-1',
      delegation_id: null,
      started_at: 1_800_000_500,
      ended_at: null,
      end_status: null,
      ended_with_unread: false,
      summary_redacted: null,
    })
    env.backend.setMembers('sw1', [
      members[0],
      member('impl-1', { option_hint: 'code', run_state: 'running', status: 'working', subagent_id: subagentId }),
      members[2],
      members[3],
    ])
  }

  // 1. Unavailable viewer never resumes.
  {
    const gateway = resumableGateway() // knows no child -> available: false
    const members = baseMembers()
    const { env, pane } = await openMembers({ gateway, swarm: { members, runs: baseRuns() } })
    await openTranscript(pane, 'impl-1')
    assert.match(panelText(pane), /not available/)
    const asked = transcriptRequests(env).length

    gateway.child('sa-1', { rows: [assistant('should not load')], running: true })
    pushNewRun(env, members, 'sa-1')
    await env.tick()
    assert.equal(transcriptRequests(env).length, asked, 'unavailable viewer never resumes')
    assert.equal(tailTimers(env), 0)
    assert.match(panelText(pane), /not available/)
    await cleanup()
  }

  // 2. Refused viewer never resumes.
  {
    const gateway = resumableGateway().child('sa-1', { rows: [assistant('secret')], running: true })
    gateway.refuse('not_found')
    const members = baseMembers()
    const { env, pane } = await openMembers({ gateway, swarm: { members, runs: baseRuns() } })
    await openTranscript(pane, 'impl-1')
    assert.equal(pane.querySelector('[data-transcript] [role="alert"]') !== null, true)
    const asked = transcriptRequests(env).length

    gateway.refuse(null)
    pushNewRun(env, members, 'sa-1')
    await env.tick()
    assert.equal(transcriptRequests(env).length, asked, 'refused viewer never resumes')
    assert.equal(tailTimers(env), 0)
    assert.equal(pane.querySelector('[data-transcript] [role="alert"]') !== null, true)
    await cleanup()
  }

  // 3. Rebound subagent_id still closes a finished viewer.
  {
    const gateway = resumableGateway().child('sa-1', { rows: [assistant('old run')], running: false })
    const members = baseMembers()
    const { env, pane } = await openMembers({ gateway, swarm: { members, runs: baseRuns() } })
    await openTranscript(pane, 'impl-1')
    assert.match(panelText(pane), /Finished\./)

    pushNewRun(env, members, 'sa-rebound')
    await env.tick()
    assert.equal(absent(pane, '[data-transcript]'), true, 'rebound subagent_id closes finished viewer')
    assert.equal(memberRow(pane, 'impl-1') !== null, true, 'returns to roster')
    assert.equal(tailTimers(env), 0)
  }
})

test('a finished viewer stays running while waiting for a delayed gateway Run 2, appends when it starts, and stops on finish', async () => {
  const gateway = resumableGateway().child('sa-1', {
    rows: [user('First run'), assistant('Run 1 done.')],
    running: false,
  })
  const members = [
    member('coordinator', { role: 'coordinator', status: 'queued', rule: 'awaiting_start' }),
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'done', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    member('impl-2', { option_hint: 'code', subagent_id: 'sa-2', child_session_id: 'child-2' }),
    member('verifier', { role: 'verifier', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  ]
  const runs = [
    run('impl-1', { subagent_id: 'sa-1', ended_at: 1_800_000_100, end_status: 'completed' }),
    run('impl-2', { subagent_id: 'sa-2' }),
  ]
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs } })

  const rowBodies = () => [...pane.querySelectorAll('[data-transcript-row]')].map((el) => textOf(el.lastElementChild))
  const statusText = () => [...pane.querySelectorAll('[data-transcript] [role="status"]')].map(textOf).join(' | ')

  await openTranscript(pane, 'impl-1')
  assert.equal(tailTimers(env), 0, 'finished Run 1 has no tail timer')
  assert.match(statusText(), /Finished\./)
  assert.deepEqual(rowBodies(), ['Run 1 done.', 'First run'])

  // Board records Run 2 on the same subagent_id while the gateway still answers running: false, rows: [].
  const sw = env.backend.swarm('sw1')
  sw.runs.push({
    id: sw.runs.length + 1,
    swarm_id: 'sw1',
    member: 'impl-1',
    subagent_id: 'sa-1',
    child_session_id: 'child-1',
    delegation_id: null,
    started_at: 1_800_000_200,
    ended_at: null,
    end_status: null,
    ended_with_unread: false,
    summary_redacted: null,
  })
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'running', status: 'working', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.match(statusText(), /Running/, 'returns to Running when board records Run 2')
  assert.doesNotMatch(panelText(pane), /Finished\./, 'does not fall back to Finished while gateway lags')
  assert.equal(tailTimers(env), 1, 'keeps 1 tail timer while awaiting gateway Run 2')
  assert.deepEqual(rowBodies(), ['Run 1 done.', 'First run'])

  // Two more ticks while gateway STILL answers running: false, rows: []: stays Running on the SAME single tail timer.
  const timersAfterResume = env.timersCreated()
  const intervalsAfterResume = env.liveIntervals().length
  const [resumeTailTimer] = env.liveIntervals().filter((t) => t.ms === TAIL_MS)
  const reqsAfterResume = transcriptRequests(env).length
  await env.tick()
  await env.tick()

  assert.match(statusText(), /Running/, 'stays Running across delayed gateway polls')
  assert.doesNotMatch(panelText(pane), /Finished\./, 'never flips to Finished while gateway still lags')
  assert.equal(tailTimers(env), 1, 'keeps exactly 1 tail timer while waiting')
  assert.equal(env.liveIntervals().length, intervalsAfterResume, 'no extra live intervals spawned')
  assert.equal(env.timersCreated(), timersAfterResume, 'did not spawn a second concurrent timer')
  assert.equal(env.liveIntervals().filter((t) => t.ms === TAIL_MS)[0] === resumeTailTimer, true, 'same tail timer stays active')
  assert.equal(transcriptRequests(env).length > reqsAfterResume, true, 'tail timer kept polling gateway')
  assert.deepEqual(rowBodies(), ['Run 1 done.', 'First run'], 'Run 1 rows stay intact while waiting')

  // Gateway finally starts Run 2 and emits rows on the same cursor.
  const beforeStartReqs = transcriptRequests(env).length
  gateway.resume('sa-1')
  gateway.append('sa-1', user('Continue please'), assistant('Working on Run 2.'))
  await env.tick()

  assert.deepEqual(rowBodies(), ['Working on Run 2.', 'Continue please', 'Run 1 done.', 'First run'])
  assert.match(statusText(), /Running/)
  assert.doesNotMatch(panelText(pane), /Finished\./)
  assert.equal(tailTimers(env), 1, 'tail timer stays active while Run 2 is running')
  const startReqs = transcriptRequests(env).slice(beforeStartReqs)
  assert.equal(startReqs.length >= 1, true, 'polled transcript once gateway resumed')
  assert.equal(startReqs[0].params.cursor, 'cursor:lead-session:sa-1:oldest:2', 'appended from held cursor without resetting')

  // Run 2 finishes in the gateway -> final row appends, returns to Finished., tail stops, no further requests.
  gateway.append('sa-1', assistant('Run 2 done.'))
  gateway.finish('sa-1')
  await env.tick()

  assert.deepEqual(rowBodies(), ['Run 2 done.', 'Working on Run 2.', 'Continue please', 'Run 1 done.', 'First run'])
  assert.match(statusText(), /Finished\./)
  assert.doesNotMatch(panelText(pane), /Running/)
  assert.equal(tailTimers(env), 0, 'tail stops after Run 2 finishes')
  const askedAfterFinish = transcriptRequests(env).length
  await env.tick()
  await env.tick()
  assert.equal(transcriptRequests(env).length, askedAfterFinish, 'no further transcript requests after Run 2 finishes')
})

test('a finished viewer returns to Finished and stops tailing if Run 2 ends in detail without the gateway ever reporting running', async () => {
  const gateway = resumableGateway().child('sa-1', {
    rows: [user('First run'), assistant('Run 1 done.')],
    running: false,
  })
  const members = [
    member('coordinator', { role: 'coordinator', status: 'queued', rule: 'awaiting_start' }),
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'done', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    member('impl-2', { option_hint: 'code', subagent_id: 'sa-2', child_session_id: 'child-2' }),
    member('verifier', { role: 'verifier', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  ]
  const runs = [
    run('impl-1', { subagent_id: 'sa-1', ended_at: 1_800_000_100, end_status: 'completed' }),
    run('impl-2', { subagent_id: 'sa-2' }),
  ]
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs } })

  const statusText = () => [...pane.querySelectorAll('[data-transcript] [role="status"]')].map(textOf).join(' | ')

  await openTranscript(pane, 'impl-1')
  assert.equal(tailTimers(env), 0)
  assert.match(statusText(), /Finished\./)

  // Detail records Run 2 while gateway remains running: false, rows: [].
  const sw = env.backend.swarm('sw1')
  sw.runs.push({
    id: sw.runs.length + 1,
    swarm_id: 'sw1',
    member: 'impl-1',
    subagent_id: 'sa-1',
    child_session_id: 'child-1',
    delegation_id: null,
    started_at: 1_800_000_200,
    ended_at: null,
    end_status: null,
    ended_with_unread: false,
    summary_redacted: null,
  })
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'running', status: 'working', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.match(statusText(), /Running/, 'returns to Running while Run 2 is active in detail')
  assert.equal(tailTimers(env), 1, 'keeps 1 tail timer while awaiting gateway')

  // Run 2 fails/ends in detail without the gateway ever reporting running: true.
  sw.runs.at(-1).ended_at = 1_800_000_250
  sw.runs.at(-1).end_status = 'failed'
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'idle', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.match(statusText(), /Finished\./, 'returns to Finished once Run 2 ends in detail')
  assert.doesNotMatch(panelText(pane), /Running/)
  assert.equal(tailTimers(env), 0, 'tail stops when aborted Run 2 ends')
  const askedAfterAbort = transcriptRequests(env).length
  await env.tick()
  await env.tick()
  assert.equal(transcriptRequests(env).length, askedAfterAbort, 'no additional session.transcript requests after aborted Run 2')
})

test('detail showing Run 2 while Run 1 tail is active survives gateway running: false, appends Run 2 on the same cursor, and stops on finish', async () => {
  const gateway = resumableGateway().child('sa-1', {
    rows: [user('Run 1 ask'), assistant('Run 1 reply')],
    running: true,
  })
  const members = baseMembers()
  const runs = [run('impl-1', { subagent_id: 'sa-1', child_session_id: 'child-1' })]
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs } })

  const rowBodies = () => [...pane.querySelectorAll('[data-transcript-row]')].map((el) => textOf(el.lastElementChild))
  const statusText = () => [...pane.querySelectorAll('[data-transcript] [role="status"]')].map(textOf).join(' | ')

  await openTranscript(pane, 'impl-1')
  assert.equal(tailTimers(env), 1, 'running Run 1 has 1 live tail timer')
  assert.match(statusText(), /Running/)
  assert.doesNotMatch(panelText(pane), /Finished\./)
  assert.deepEqual(rowBodies(), ['Run 1 reply', 'Run 1 ask'])

  // While Run 1's tail is still active, detail records Run 2 and gateway finishes Run 1 with no new rows yet.
  const beforeOverlapReqs = transcriptRequests(env).length
  const sw = env.backend.swarm('sw1')
  sw.runs[0].ended_at = 1_800_000_100
  sw.runs[0].end_status = 'completed'
  sw.runs.push({
    id: 2,
    swarm_id: 'sw1',
    member: 'impl-1',
    subagent_id: 'sa-1',
    child_session_id: 'child-1',
    delegation_id: null,
    started_at: 1_800_000_200,
    ended_at: null,
    end_status: null,
    ended_with_unread: false,
    summary_redacted: null,
  })
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'running', status: 'working', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  gateway.finish('sa-1')
  await env.tick()

  assert.equal(transcriptRequests(env).length > beforeOverlapReqs, true, 'tail polled gateway during overlap')
  assert.match(statusText(), /Running/, 'stays on Running while Run 2 is open in detail')
  assert.doesNotMatch(panelText(pane), /Finished\./, 'does not flip to Finished during Run 1 -> Run 2 overlap')
  assert.equal(tailTimers(env), 1, 'keeps 1 live tail timer across running: false overlap')
  assert.deepEqual(rowBodies(), ['Run 1 reply', 'Run 1 ask'], 'Run 1 rows stay intact')

  // Gateway now starts Run 2 on the same cursor.
  const beforeRun2Reqs = transcriptRequests(env).length
  gateway.resume('sa-1')
  gateway.append('sa-1', user('Run 2 ask'), assistant('Run 2 reply'))
  await env.tick()

  assert.match(statusText(), /Running/)
  assert.doesNotMatch(panelText(pane), /Finished\./)
  assert.deepEqual(rowBodies(), ['Run 2 reply', 'Run 2 ask', 'Run 1 reply', 'Run 1 ask'])
  assert.equal(tailTimers(env), 1, 'tail timer stays active while Run 2 is running')
  const run2Reqs = transcriptRequests(env).slice(beforeRun2Reqs)
  assert.equal(run2Reqs.length >= 1, true, 'polled transcript once gateway started Run 2')
  assert.equal(run2Reqs[0].params.cursor, 'cursor:lead-session:sa-1:oldest:2', 'continued from Run 1 cursor without resetting')

  // Run 2 ends -> final row lands, returns to Finished., tail stops, no further requests.
  gateway.append('sa-1', assistant('Run 2 done'))
  gateway.finish('sa-1')
  sw.runs.at(-1).ended_at = 1_800_000_300
  sw.runs.at(-1).end_status = 'completed'
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'done', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.deepEqual(rowBodies(), ['Run 2 done', 'Run 2 reply', 'Run 2 ask', 'Run 1 reply', 'Run 1 ask'])
  assert.match(statusText(), /Finished\./)
  assert.doesNotMatch(panelText(pane), /Running/)
  assert.equal(tailTimers(env), 0, 'tail stops after Run 2 finishes')
  const askedAfterRun2 = transcriptRequests(env).length
  await env.tick()
  await env.tick()
  assert.equal(transcriptRequests(env).length, askedAfterRun2, 'no additional session.transcript requests after Run 2 finishes')
})

test('gateway stopping Run 1 before detail shows Run 2 finishes first, resumes when Run 2 appears while gateway still lags, then appends and stops', async () => {
  const gateway = resumableGateway().child('sa-1', {
    rows: [user('Run 1 ask'), assistant('Run 1 reply')],
    running: true,
  })
  const members = baseMembers()
  const runs = [run('impl-1', { subagent_id: 'sa-1', child_session_id: 'child-1' })]
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs } })

  const rowBodies = () => [...pane.querySelectorAll('[data-transcript-row]')].map((el) => textOf(el.lastElementChild))
  const statusText = () => [...pane.querySelectorAll('[data-transcript] [role="status"]')].map(textOf).join(' | ')

  await openTranscript(pane, 'impl-1')
  assert.equal(tailTimers(env), 1)
  assert.match(statusText(), /Running/)
  assert.deepEqual(rowBodies(), ['Run 1 reply', 'Run 1 ask'])

  // Gateway reports Run 1 stopped first, before detail has Run 2.
  gateway.finish('sa-1')
  await env.tick()

  assert.match(statusText(), /Finished\./, 'gateway stopping Run 1 finishes the viewer')
  assert.doesNotMatch(panelText(pane), /Running/)
  assert.equal(tailTimers(env), 0, 'tail stops when gateway finishes Run 1')
  assert.deepEqual(rowBodies(), ['Run 1 reply', 'Run 1 ask'])

  // Detail updates with Run 2 while gateway still answers running: false, rows: [].
  const beforeDetailRun2Reqs = transcriptRequests(env).length
  const sw = env.backend.swarm('sw1')
  sw.runs[0].ended_at = 1_800_000_100
  sw.runs[0].end_status = 'completed'
  sw.runs.push({
    id: 2,
    swarm_id: 'sw1',
    member: 'impl-1',
    subagent_id: 'sa-1',
    child_session_id: 'child-1',
    delegation_id: null,
    started_at: 1_800_000_200,
    ended_at: null,
    end_status: null,
    ended_with_unread: false,
    summary_redacted: null,
  })
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'running', status: 'working', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.equal(transcriptRequests(env).length > beforeDetailRun2Reqs, true, 'polled gateway while awaiting Run 2')
  assert.match(statusText(), /Running/, 'returns to Running when detail records Run 2')
  assert.doesNotMatch(panelText(pane), /Finished\./)
  assert.equal(tailTimers(env), 1, 'keeps 1 tail timer while waiting for gateway to start Run 2')
  assert.deepEqual(rowBodies(), ['Run 1 reply', 'Run 1 ask'])

  // Gateway starts Run 2 on the same cursor.
  const beforeRun2Reqs = transcriptRequests(env).length
  gateway.resume('sa-1')
  gateway.append('sa-1', user('Run 2 ask'), assistant('Run 2 reply'))
  await env.tick()

  assert.match(statusText(), /Running/)
  assert.doesNotMatch(panelText(pane), /Finished\./)
  assert.deepEqual(rowBodies(), ['Run 2 reply', 'Run 2 ask', 'Run 1 reply', 'Run 1 ask'])
  assert.equal(tailTimers(env), 1, 'tail timer stays active while Run 2 is running')
  const run2Reqs = transcriptRequests(env).slice(beforeRun2Reqs)
  assert.equal(run2Reqs.length >= 1, true, 'polled transcript once gateway started Run 2')
  assert.equal(run2Reqs[0].params.cursor, 'cursor:lead-session:sa-1:oldest:2', 'appended from held cursor without resetting')

  // Run 2 ends -> returns to Finished., tail stops, no further transcript requests.
  gateway.finish('sa-1')
  sw.runs.at(-1).ended_at = 1_800_000_300
  sw.runs.at(-1).end_status = 'completed'
  env.backend.setMembers('sw1', [
    members[0],
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'done', subagent_id: 'sa-1', child_session_id: 'child-1' }),
    members[2],
    members[3],
  ])
  await env.tick()

  assert.match(statusText(), /Finished\./)
  assert.doesNotMatch(panelText(pane), /Running/)
  assert.equal(tailTimers(env), 0, 'tail stops after Run 2 finishes')
  assert.deepEqual(rowBodies(), ['Run 2 reply', 'Run 2 ask', 'Run 1 reply', 'Run 1 ask'])
  const askedAfterRun2 = transcriptRequests(env).length
  await env.tick()
  await env.tick()
  assert.equal(transcriptRequests(env).length, askedAfterRun2, 'no additional session.transcript requests after Run 2 finishes')
})

// -- 5. Accessibility: focus management and live status text --------------------------------------

test('opening viewer moves focus into it and closing returns focus to that Member Transcript button (en and pt-BR)', async () => {
  const gateway = fakeGateway()
    .child('sa-1', { rows: [assistant('one')], running: false })
    .child('sa-2', { rows: [assistant('two')], running: false })

  // English: test two distinct Members to prove focus returns to the specific Member opened.
  const { pane } = await openMembers({ gateway, swarm: { members: baseMembers(), runs: baseRuns() } })
  await openTranscript(pane, 'impl-1')
  assert.equal(document.activeElement?.closest('[data-transcript]') !== null, true, 'opening moves focus inside [data-transcript]')

  const back1 = button(pane, 'All Members')
  back1.focus()
  await click(back1)
  assert.equal(document.activeElement?.tagName, 'BUTTON', 'closing focuses a button')
  assert.equal(document.activeElement?.closest('[data-member-row]')?.getAttribute('data-member-row'), 'impl-1')
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Transcript for @impl-1')

  await openTranscript(pane, 'impl-2')
  assert.equal(document.activeElement?.closest('[data-transcript]') !== null, true)
  const back2 = button(pane, 'All Members')
  back2.focus()
  await click(back2)
  assert.equal(document.activeElement?.tagName, 'BUTTON')
  assert.equal(document.activeElement?.closest('[data-member-row]')?.getAttribute('data-member-row'), 'impl-2')
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Transcript for @impl-2')
  await cleanup()

  // pt-BR: same focus round-trip with localized labels.
  const { pane: ptPane } = await openMembers({
    language: 'pt-BR',
    gateway,
    swarm: { members: baseMembers(), runs: baseRuns() },
  })
  await openTranscript(ptPane, 'impl-1', 'Transcrição')
  assert.equal(document.activeElement?.closest('[data-transcript]') !== null, true)
  const ptBack = button(ptPane, 'Todos os Membros')
  ptBack.focus()
  await click(ptBack)
  assert.equal(document.activeElement?.tagName, 'BUTTON')
  assert.equal(document.activeElement?.closest('[data-member-row]')?.getAttribute('data-member-row'), 'impl-1')
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Transcrição de @impl-1')
})

for (const [language, words] of [
  ['en', { btn: 'Transcript', loading: /Loading/, running: /Running/, finished: /Finished\./ }],
  ['pt-BR', { btn: 'Transcrição', loading: /Carregando/, running: /Em execução/, finished: /Concluído\./ }],
]) {
  test(`${language}: loading, running, and finished states update one persistent role="status" live region`, async () => {
    const gateway = fakeGateway().child('sa-1', { rows: [assistant('working')], running: true })
    const { env, pane } = await openMembers({ language, gateway, swarm: { members: baseMembers(), runs: baseRuns() } })

    const statusNodes = () => [...pane.querySelectorAll('[data-transcript] [role="status"]')]

    gateway.hold()
    await openTranscript(pane, 'impl-1', words.btn)
    const initialNodes = statusNodes()
    assert.equal(initialNodes.length, 1, 'exactly one role="status" element on initial loading render')
    const statusId = initialNodes[0].getAttribute('id') ?? ''
    assert.equal(statusId.length > 0, true, 'persistent role="status" element has a non-empty id')
    initialNodes[0].setAttribute('data-probe', 'kept')
    assert.match(textOf(initialNodes[0]), words.loading, 'loading state announced in role="status"')

    await gateway.release()
    const runningNodes = statusNodes()
    assert.equal(runningNodes.length, 1, 'still exactly one role="status" element when running')
    assert.equal(runningNodes[0].getAttribute('id'), statusId, 'same status id kept across loading -> running')
    assert.equal(runningNodes[0].getAttribute('data-probe'), 'kept', 'same DOM element kept across loading -> running')
    assert.match(textOf(runningNodes[0]), words.running, 'running state announced in role="status"')

    gateway.finish('sa-1')
    await env.tick()
    const finishedNodes = statusNodes()
    assert.equal(finishedNodes.length, 1, 'still exactly one role="status" element when finished')
    assert.equal(finishedNodes[0].getAttribute('id'), statusId, 'same status id kept across running -> finished')
    assert.equal(finishedNodes[0].getAttribute('data-probe'), 'kept', 'same DOM element kept across running -> finished')
    assert.match(textOf(finishedNodes[0]), words.finished, 'finished state announced in role="status"')
  })
}

// -- 6. Viewer header and row styling (hairlines, uppercase role, mono tool block) ----------------

for (const [language, words] of [
  [
    'en',
    {
      btn: 'Transcript',
      back: 'All Members',
      state: 'Working',
      meta: /Worker\s*·\s*Build parser\s*·\s*Run 2 of 2/,
      roleUser: 'User',
      roleTool: 'Tool',
      roleAssistant: 'Assistant',
    },
  ],
  [
    'pt-BR',
    {
      btn: 'Transcrição',
      back: 'Todos os Membros',
      state: 'Trabalhando',
      meta: /Executor\s*·\s*Build parser\s*·\s*Run 2 de 2/,
      roleUser: 'Usuário',
      roleTool: 'Ferramenta',
      roleAssistant: 'Assistente',
    },
  ],
]) {
  test(`${language}: viewer header shows Ant tile, @handle, state word, and <role> · <task> · Run N of M; rows use hairlines, uppercase role, mono tool name and soft mono output`, async () => {
    const gateway = fakeGateway().child('sa-1', {
      rows: [user('Check tests'), tool('terminal', 'npm test\nPASS'), assistant('All green.')],
      running: true,
    })
    const runs = [
      run('impl-1', { subagent_id: 'sa-1', ended_at: 1_800_000_050, end_status: 'completed' }),
      run('impl-1', { subagent_id: 'sa-1' }),
    ]
    const plan = { tasks: { 'impl-1': 'Build parser' } }
    const { pane } = await openMembers({
      language,
      gateway,
      swarm: { members: baseMembers(), runs, plan },
    })

    await openTranscript(pane, 'impl-1', words.btn)
    const panel = pane.querySelector('[data-transcript]')
    assert.equal(panel !== null, true)
    assert.equal(button(panel, words.back) !== null, true)

    // Header identity: Ant tile, @handle, state word, `<role> · <task> · Run 2 of 2`.
    const ant = panel.querySelector('[data-ant]')
    assert.equal(ant !== null, true, 'viewer header shows the Member Ant tile')
    assert.match(ant.getAttribute('data-ant') ?? '', /^hue-\d+$/)
    const fullText = panelText(pane)
    assert.equal(fullText.includes('@impl-1'), true)
    assert.equal(fullText.includes(words.state), true, `header shows state word "${words.state}"`)
    assert.match(fullText, words.meta, `header shows role · task · Run N of M in: ${fullText}`)

    // Rows: no full card borders, hairline dividers, uppercase role label via CSS, mono timestamp & tool block.
    const rows = [...panel.querySelectorAll('[data-transcript-row]')]
    assert.equal(rows.length, 3)
    for (const r of rows) {
      assert.equal(r.style.border === '' || r.style.border === 'none', true, 'transcript row has no full card border')
    }
    const hasHairline = rows.some((r) => /1px\s+solid\s+var\(--/.test(`${r.style.borderTop} ${r.style.borderBottom}`))
    assert.equal(hasHairline, true, 'rows are separated by hairline dividers')

    // Role labels stay normal case in text (preserving transcript.test.mjs) and uppercase via CSS.
    const userRole = exactBox(rows[2], new RegExp(`^${words.roleUser}$`))
    assert.equal(userRole !== null, true, `role label "${words.roleUser}"`)
    assert.equal(hasUppercaseTransform(userRole, rows[2]), true, 'role label uses textTransform: uppercase')

    const toolRow = rows[1]
    const toolRole = exactBox(toolRow, new RegExp(`^${words.roleTool}$`))
    assert.equal(toolRole !== null, true)
    assert.equal(hasUppercaseTransform(toolRole, toolRow), true)

    const toolName = exactBox(toolRow, /^terminal$/)
    assert.equal(toolName !== null, true)
    assert.equal(hasMonoFont(toolName, toolRow), true, 'tool name is monospace')

    const toolOutput = toolRow.lastElementChild
    assert.equal(toolOutput !== null, true)
    assert.equal(textOf(toolOutput), 'npm test PASS')
    assert.equal(hasMonoFont(toolOutput, toolRow), true, 'tool output is monospace')
    assert.match(toolOutput.style.background, /var\(--/, 'tool output sits in a soft themed block')

    // Assistant row role and monospace timestamp.
    const assistantRow = rows[0]
    const assistantRole = exactBox(assistantRow, new RegExp(`^${words.roleAssistant}$`))
    assert.equal(assistantRole !== null, true)
    assert.equal(hasUppercaseTransform(assistantRole, assistantRow), true)
    const headerRow = assistantRow.firstElementChild
    const timeEl = headerRow?.lastElementChild
    assert.equal(timeEl !== null && textOf(timeEl).length > 0, true, 'row header includes formatted timestamp')
    assert.equal(hasMonoFont(timeEl, assistantRow), true, 'timestamp is monospace')
  })
}
