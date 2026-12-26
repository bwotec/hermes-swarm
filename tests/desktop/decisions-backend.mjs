// A fake of the Decision routes on top of the harness backend, in the shapes of
// tests/fixtures/decisions-api.json (the fixture the real API is checked against too):
//   GET  /swarms/{id}/decisions[?rev=]            GET /swarms/{id}/decisions/{n}/details
//   GET  /swarms/{id}/decisions/{n}/images/{k}
//   POST /swarms/{id}/decisions/answers           `open_decisions` on list summaries and the detail
// An answer is a compare-and-set on (open, rev); the same batch again writes nothing. So is a request for
// context (`choice: 'context'`, alone in its Send), which leaves the Decision open. A discard
// (`choice: 'discard'`) is an answer that is alone in its Send too. A request for a check (`choice: 'check'` on
// every item) leaves each Decision open and gives each its own result.
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { REPO, button, click, hasButton, member, openPane, setup } from './harness.mjs'

export const FIXTURE = JSON.parse(readFileSync(path.join(REPO, 'tests', 'fixtures', 'decisions-api.json'), 'utf8'))

const fail = (status, code) =>
  Object.assign(new Error(`${status}: ${code}`), { status, body: { detail: { code, message: code } } })
/** What the Desktop bridge throws when no answer came back. */
export const lostAnswer = () => Object.assign(new Error('Timed out connecting to Hermes backend'), { name: 'TimeoutError' })

/** One open Decision `n` in the API's shape; `overrides` replace whole fields. */
export function decision(n, overrides = {}) {
  return {
    n,
    id: `D${n}`,
    status: 'open',
    rev: 1,
    title: `Question ${n}`,
    summary: `Summary ${n}`,
    recommendation: { option: 'A', why: `Why ${n}` },
    options: [
      { key: 'A', label: `First ${n}`, consequence: `First happens ${n}` },
      { key: 'B', label: `Second ${n}`, consequence: `Second happens ${n}` },
    ],
    has_details: false,
    evidence: [],
    guard: null,
    blocks: null,
    ask_seq: n,
    answer: null,
    answer_seq: null,
    answered_at: null,
    withdrawn_at: null,
    withdraw_reason: null,
    lead_read: false,
    created_at: 1_800_000_000 + n,
    updated_at: 1_800_000_000 + n,
    ...overrides,
  }
}

/** Serve `decisions` for Swarm `id` from `backend`; returns the handle tests steer it with. */
export function serveDecisions(backend, id, decisions, details = {}) {
  const items = decisions.map((d) => structuredClone(d))
  const batches = new Map()
  const requests = new Map() // batch -> the Decision whose request it stored
  const checks = new Map() // batch -> the Decisions whose check it stored
  const inner = backend.handle
  const swarm = () => backend.swarm(id)
  const find = (n) => items.find((d) => d.n === n)
  const isChecked = (d) => d.status === 'open' && Boolean(d.check) && !d.check.result && d.check.rev === d.rev
  const openCount = () => items.filter((d) => d.status === 'open' && d.context?.rev !== d.rev && !isChecked(d)).length
  const api = {
    items,
    /** Every Send that reached the server, in order. */
    sends: [],
    /** Status and code the next Sends are refused with, before anything is written (null to stop). */
    refuse: null,
    /** The next Send is recorded, then its answer is lost. */
    loseNext: false,
    /** Hold the next Send's answer until `release()`. */
    holdNext: false,
    release: () => {},
    /** Runs when a Send arrives, before it is applied. */
    onSend: null,
    /** An older dashboard: no Decision route at all. */
    missing: false,
    /** The longest text a Decision takes; null for an older dashboard, which does not say it and takes 500. */
    noteMax: FIXTURE.list.note_max_chars,
    /** `n:k` -> `{ mime, data }`, the images served for Decisions that name them. */
    images: {},
    patch(n, fields) {
      Object.assign(find(n), fields)
      swarm().rev += 1
    },
    add(d) {
      items.push(structuredClone(d))
      swarm().rev += 1
    },
    /** The Lead revises Decision `n`, which ends a request for context and drops the result of a check. */
    revise(n, fields = {}) {
      const { rev, context, check } = find(n)
      if (check?.result) delete find(n).check
      api.patch(n, { rev: rev + 1, ...(context ? { context: { ...context, wants: [], note: null } } : {}), ...fields })
    },
    /** The Lead records what the check of Decision `n` found: `holds`, `changed` or `withdrawn`. */
    checked(n, result, note = 'Nothing changed.', fields = {}) {
      const check = { ...find(n).check, result, note, checked_at: 1_800_000_700 }
      if (result === 'changed') api.revise(n, fields)
      if (result === 'withdrawn') api.withdraw(n, note)
      api.patch(n, { check: { ...check, rev: find(n).rev, note: result === 'withdrawn' ? null : note } })
    },
    /** The Lead reads its Board up to here: every answer and request so far has `lead_read`. */
    leadReads() {
      for (const d of items) {
        if (d.status === 'answered') d.lead_read = true
        if (d.context) d.context = { ...d.context, lead_read: true }
        if (d.check) d.check = { ...d.check, lead_read: true }
      }
      swarm().rev += 1
    },
    withdraw: (n, reason = 'No longer needed') =>
      api.patch(n, { status: 'withdrawn', withdrawn_at: 1_800_000_500, withdraw_reason: reason }),
  }
  function request({ batch, items: [{ n, rev, wants, note = null }] }) {
    const outcome = (result, replayed = false) => ({ batch, answer_seq: null, replayed, results: [{ n, result }] })
    if (requests.get(batch) === n) return outcome('requested', true)
    if (swarm().state !== 'active') throw fail(409, 'conflict')
    const d = find(n)
    if (!d) return outcome('not_found')
    if (d.status !== 'open') return outcome(d.status === 'answered' ? 'already_answered' : 'withdrawn')
    if (d.rev !== rev) return outcome('changed')
    requests.set(batch, n)
    const seq = swarm().posts.length + 1
    backend.addPost(id, { author: 'system', kind: 'system', text: '[context]', mentions: ['coordinator'] })
    d.context = { rev, seq, asked_at: 1_800_000_500, wants, note, lead_read: false }
    return outcome('requested')
  }
  function askChecks({ batch, items: asked }) {
    const seen = checks.get(batch)
    if (!seen && swarm().state !== 'active') throw fail(409, 'conflict')
    const seq = swarm().posts.length + 1
    const results = asked.map(({ n, rev }) => {
      const d = find(n)
      if (seen?.has(n)) return { n, result: 'requested' }
      if (!d) return { n, result: 'not_found' }
      if (d.status !== 'open') return { n, result: d.status === 'answered' ? 'already_answered' : 'withdrawn' }
      if (d.rev !== rev) return { n, result: 'changed' }
      if (seen || isChecked(d)) return { n, result: 'already_requested' }
      d.check = { rev, seq, asked_at: 1_800_000_500, result: null, note: null, checked_at: null, lead_read: false }
      return { n, result: 'requested' }
    })
    const recorded = results.filter((r) => r.result === 'requested').map((r) => r.n)
    if (!seen && recorded.length) {
      checks.set(batch, new Set(recorded))
      backend.addPost(id, { author: 'system', kind: 'system', text: '[check]', mentions: ['coordinator'] })
    }
    return { batch, answer_seq: null, replayed: Boolean(seen), results }
  }
  function answer(body) {
    api.sends.push(structuredClone(body))
    api.onSend?.(body)
    if (api.refuse) throw fail(...api.refuse)
    if (body.items.some(({ note }) => [...(note ?? '').trim()].length > (api.noteMax ?? 500))) throw fail(400, 'bad_request')
    if (body.items.some((item) => item.choice === 'check')) {
      if (body.items.some((item) => item.choice !== 'check')) throw fail(400, 'bad_request')
      return askChecks(body)
    }
    if (body.items.length > 1 && body.items.some((item) => ['context', 'discard'].includes(item.choice))) throw fail(400, 'bad_request')
    if (body.items[0]?.choice === 'context') return request(body)
    const seen = batches.get(body.batch)
    if (!seen && swarm().state !== 'active') throw fail(409, 'conflict') // a stored batch still answers
    const seq = seen?.answer_seq ?? swarm().posts.length + 1
    const results = body.items.map(({ n, rev, choice, note = null }) => {
      const d = find(n)
      if (!d) return { n, result: 'not_found' }
      if (seen?.answered.has(n)) return { n, result: 'answered' }
      if (d.status !== 'open') return { n, result: d.status === 'answered' ? 'already_answered' : 'withdrawn' }
      if (d.rev !== rev) return { n, result: 'changed' }
      Object.assign(d, {
        status: 'answered',
        answer: { choice, followed_recommendation: choice === d.recommendation.option, note },
        answer_seq: seq,
        answered_at: 1_800_000_600,
      })
      delete d.context
      delete d.check
      return { n, result: 'answered' }
    })
    const answered = new Set(results.filter((r) => r.result === 'answered').map((r) => r.n))
    if (!seen) {
      batches.set(body.batch, { answered, answer_seq: answered.size ? seq : null })
      if (answered.size) backend.addPost(id, { author: 'system', kind: 'system', text: '[answer]', mentions: ['coordinator'] })
    }
    return { batch: body.batch, answer_seq: answered.size ? seq : null, replayed: Boolean(seen), results }
  }
  backend.handle = (requestPath, opts) => {
    const url = new URL(requestPath, 'http://plugin.invalid')
    const parts = url.pathname.split('/').filter(Boolean)
    const mine = parts[0] === 'swarms' && parts[1] === id && parts[2] === 'decisions'
    if (mine && !api.missing && swarm()) {
      if (opts?.method === 'POST') {
        const outcome = answer(opts.body)
        if (api.loseNext) {
          api.loseNext = false
          throw lostAnswer()
        }
        if (!api.holdNext) return outcome
        api.holdNext = false
        return new Promise((resolve) => {
          api.release = () => resolve(outcome)
        })
      }
      if (parts.length === 5) return { n: Number(parts[3]), rev: find(Number(parts[3])).rev, markdown: details[parts[3]] ?? '' }
      if (parts[4] === 'images' && parts.length === 6) {
        const [n, k] = [Number(parts[3]), Number(parts[5])]
        const image = api.images[`${n}:${k}`]
        if (!image) throw fail(404, 'not_found')
        if (image instanceof Error) throw image
        return { n, rev: find(n).rev, k, ...image }
      }
      const { rev, state, leadSessionId } = swarm()
      if (url.searchParams.get('rev') === String(rev)) return { swarm_id: id, rev, unchanged: true }
      return { swarm_id: id, rev, lead_session_id: leadSessionId, state, ...(api.noteMax ? { note_max_chars: api.noteMax } : {}), decisions: items }
    }
    const res = inner(requestPath, opts)
    if (api.missing || !swarm()) return res
    if (res?.swarms) return { ...res, swarms: res.swarms.map((s) => (s.id === id ? { ...s, open_decisions: openCount() } : s)) }
    if (parts[0] === 'swarms' && parts[1] === id && parts.length === 2) return { ...res, open_decisions: openCount() }
    return res
  }
  return api
}

/** The Decisions tab of Swarm `Ship` holding `decisions`. The Lead's chat is on screen, in
 *  focus and idle unless `leadChat` is false. */
export async function openDecisions(decisions, { language = 'en', details, leadChat = true, state, before, ...swarm } = {}) {
  const env = await setup({
    language,
    swarms: [{ id: 'sw1', title: 'Ship', state, members: [member('coordinator', { role: 'coordinator' }), member('impl-1')], posts: [{ text: 'hi' }], ...swarm }],
  })
  env.fake.composerSessions = new Set(leadChat ? ['lead-session'] : [])
  if (leadChat) env.fake.focusChat('lead-session')
  const api = serveDecisions(env.backend, 'sw1', decisions, details)
  before?.(env, api)
  return { env, api, pane: await showDecisions(env) }
}

/** Open the pane of `env` on the Decisions tab of `Ship`: the pane is there already when the Lead's chat is in focus. */
export async function showDecisions(env) {
  const pane = await openPane(env)
  if (hasButton(pane, /Ship/)) await click(button(pane, /Ship/))
  await env.tick()
  await click(pane.querySelector('[data-tab="decisions"]'))
  return pane
}
