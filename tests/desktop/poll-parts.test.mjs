// The pane names the parts it holds, and what it joins is what a full answer gives. The recording comes from the real
// engine: tests/api/poll_story.py plays a Swarm and prints each question, its answer and the full answer of that moment.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, REPO, act, button, cleanup, click, hasButton, member, openPane, settle, setup, textOf } from './harness.mjs'
import { decision as question, openDecisions, serveDecisions } from './decisions-backend.mjs'

const { joinParts } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const printed = spawnSync('/usr/bin/python3', ['-I', '-c', `import runpy, sys; sys.path.insert(0, ${JSON.stringify(REPO)}); runpy.run_module('tests.api.poll_story', run_name='__main__')`], {
  encoding: 'utf8',
  maxBuffer: 1 << 26,
})
assert.equal(printed.status, 0, printed.stderr)
const { story: STORY, rewind: REWIND } = JSON.parse(printed.stdout)
const ID = STORY[0].full.id

afterEach(cleanup)

const tokens = (parts) => parts.map((part) => part.token ?? part)

/** An engine with parts over the recording: it knows every part of the step `at` and leaves out those a poll names. */
function engine({ at = 0, parts = true } = {}) {
  const known = new Map()
  for (const { answer } of STORY) for (const part of answer.parts ?? []) if (part.token) known.set(part.token, part)
  let current = []
  const now = STORY.map(({ answer }) => (current = answer.parts ? tokens(answer.parts) : current))
  const self = {
    at,
    parts,
    asked: [],
    decisions: 0,
    handle(path) {
      const url = new URL(path, 'http://plugin.invalid')
      const step = STORY[self.at]
      if (url.pathname === '/health') return { ok: true, config: { language: 'en' }, ...(self.parts ? { detail_parts: true } : {}) }
      if (url.pathname === '/swarms') return { ...step.list, rev: `step-${self.at}`, unchanged: false }
      if (url.pathname !== `/swarms/${ID}`) throw Object.assign(new Error(`404: ${path}`), { status: 404 })
      const query = Object.fromEntries(url.searchParams)
      self.asked.push(query)
      const { overview, plan, thread_times, verdicts, members, runs, ...rest } = step.full
      const since = Number(query.since ?? 0)
      const isKnown = query.rev === String(rest.rev) && since >= rest.head_seq
      const small = { id: ID, rev: rest.rev, unchanged: true, stall: rest.stall, stall_episode: rest.stall_episode, lead_ended: rest.lead_ended, open_decisions: rest.open_decisions }
      if (!self.parts || query.parts === undefined) {
        if (isKnown) return { ...small, overview }
        return { ...step.full, mode: query.since === undefined ? 'full' : 'delta', messages: rest.messages.filter((m) => m.seq > since) }
      }
      const held = query.parts.split('.')
      if (isKnown && held.join() === now[self.at].join()) return small
      return {
        ...rest,
        mode: query.since === undefined ? 'full' : 'delta',
        messages: rest.messages.filter((m) => m.seq > since),
        parts: now[self.at].map((token) => (held.includes(token) && !self.forgets ? token : (self.wrong ?? known.get(token)))),
      }
    },
  }
  return self
}

async function openStory(backend) {
  const env = await setup({ backend, now: STORY[backend.at].now })
  const pane = await openPane(env)
  await click(button(pane, /Recorded Swarm/))
  await env.tick()
  return { env, pane }
}

test('each recorded answer, joined to the parts of before, is the full answer of that moment', () => {
  let held
  for (const { step, query, answer, full } of STORY) {
    if (held) assert.equal(query.parts, tokens(held).join('.'), step)
    const joined = joinParts(answer, held)
    if (answer.unchanged) {
      assert.equal(joined, answer, step)
      continue
    }
    held = joined.parts
    // What an answer says about itself, not about the Swarm.
    const own = { parts: null, mode: null, messages: null, has_more: null }
    assert.deepEqual({ ...joined, ...own }, { ...full, ...own }, step)
  }
})

// The steps that change nothing on a tab. Every other step does, so a screen that stands still fails the test.
const SILENT = {
  Overview: ['a Member starts', 'the Run ends', 'nothing'],
  Members: ['a read receipt', 'nothing'],
  Graph: ['a tool runs', 'the Run ends', 'a read receipt', 'nothing'],
}
for (const tab of ['Overview', 'Members', 'Graph']) {
  test(`the ${tab} tab says the same after each step with parts as with full answers`, async () => {
    const seen = []
    for (const parts of [true, false]) {
      const backend = engine({ parts })
      const { env, pane } = await openStory(backend)
      await click(button(pane, tab))
      const texts = []
      for (let at = 0; at < STORY.length; at += 1) {
        backend.at = at
        await env.advance((STORY[at].now - STORY[Math.max(0, at - 1)].now) * 1000)
        await env.tick()
        texts.push([STORY[at].step, textOf(pane)])
      }
      seen.push(texts)
      assert.equal(backend.asked.every((query) => (query.parts !== undefined) === parts), true)
      await cleanup()
    }
    assert.deepEqual(seen[0], seen[1])
    const silent = seen[0].filter(([, text], at) => at > 0 && text === seen[0][at - 1][1]).map(([step]) => step)
    assert.deepEqual(silent, SILENT[tab], 'the steps that change nothing')
  })
}

test('a failed Member stays failed when neither its row nor its Run is sent again', async () => {
  const at = STORY.findIndex(({ step }) => step === 'a Run that fails')
  const backend = engine({ at })
  const { env, pane } = await openStory(backend)
  await click(button(pane, 'Members'))
  const row = () => textOf(pane.querySelector('[data-member-row="impl-2"]'))
  assert.match(row(), /Failed/)
  backend.at = at + 1 // the retirement of another Member
  await env.tick()
  assert.match(row(), /Failed/)
  await env.tick() // nothing new
  assert.match(row(), /Failed/)
})

test('the pane asks for parts only from an engine that says it knows them', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  assert.equal(env.paths().some((path) => path.includes('parts')), false)
})

test('an engine that goes back to an older one is read whole, and its parts are named no more', async () => {
  const backend = engine({ at: 3 })
  const { env, pane } = await openStory(backend)
  await click(button(pane, 'Members'))
  backend.parts = false
  backend.at = 10
  await env.tick()
  assert.match(textOf(pane), /Retired · no Group 1$/)
  backend.asked.length = 0
  await env.tick()
  assert.equal(backend.asked.at(-1).parts, '', 'the parts of before say nothing about this screen')
})

test('a confirmed part that the pane does not hold gives a full read', async () => {
  const backend = engine({ at: 2 })
  const { env, pane } = await openStory(backend)
  await click(button(pane, 'Members'))
  backend.at = 11
  backend.wrong = 'not-held-by-us'
  const handle = backend.handle
  backend.handle = (path) => {
    if (/\?parts=(&|$)/.test(path)) backend.wrong = undefined
    return handle(path)
  }
  await env.tick()
  assert.equal(backend.wrong, undefined, 'it asked again and named no part')
  assert.match(textOf(pane), /impl-3/)
})

test('a store that went back is read in full, and its later posts are gone', async () => {
  const at = STORY.findIndex(({ step }) => step === 'a question')
  const backend = engine({ at })
  const { env, pane } = await openStory(backend)
  await click(button(pane, 'Board'))
  assert.match(textOf(pane), /Which way\?/)
  backend.at = 3
  const handle = backend.handle
  backend.handle = (path) => handle(path.includes('since=') ? `/swarms/${ID}?parts=` : path)
  await env.tick()
  assert.doesNotMatch(textOf(pane), /Which way\?/)
  assert.match(textOf(pane), /parts ready/)
})

test('a restored backup at the same revision takes away the posts written after it, and then shows the new ones', async () => {
  const asked = []
  let at = 0
  const small = ({ id, rev, stall, stall_episode, lead_ended, open_decisions }) => ({ id, rev, unchanged: true, stall, stall_episode, lead_ended, open_decisions })
  const backend = {
    handle(path) {
      const url = new URL(path, 'http://plugin.invalid')
      const { list, answer } = REWIND[at]
      if (url.pathname === '/health') return { ok: true, config: { language: 'en' }, detail_parts: true }
      if (url.pathname === '/swarms') return { ...list, rev: `rewind-${at}`, unchanged: false }
      if (asked[at]) return small(answer)
      url.searchParams.delete('round')
      asked[at] = Object.fromEntries(url.searchParams)
      return answer
    },
  }
  const env = await setup({ backend, now: STORY[4].now })
  const pane = await openPane(env)
  await click(button(pane, /Recorded Swarm/))
  await env.tick()
  await click(button(pane, 'Board'))
  assert.match(textOf(pane), /Written after the backup/)
  at = 1
  await env.tick()
  assert.doesNotMatch(textOf(pane), /Written after the backup/)
  at = 2
  await env.tick()
  assert.match(textOf(pane), /Written after the restore/)
  assert.doesNotMatch(textOf(pane), /Written after the backup/)
  assert.deepEqual(asked, REWIND.map(({ query }) => query), 'the pane asked what the engine was asked')
})

test('another connection is asked anew: it gets no token of the one before', async () => {
  const backend = engine({ at: 4 })
  const { env, pane } = await openStory(backend)
  assert.notEqual(backend.asked.at(-1).parts, '')
  backend.asked.length = 0
  await act(async () => env.fake.connectionId.set('other'))
  await env.tick()
  if (hasButton(pane, /Recorded Swarm/)) await click(button(pane, /Recorded Swarm/))
  await env.tick()
  assert.equal(backend.asked[0].parts, '')
  assert.equal(backend.asked[0].since, undefined, 'a full read')
})

test('the Decisions are named by their token, and a confirmed list is not asked for again', async () => {
  const at = STORY.findIndex(({ step }) => step === 'a Decision')
  const backend = engine({ at })
  const handle = backend.handle
  const lists = []
  const option = (key) => ({ key, label: `Way ${key}`, consequence: 'It works.' })
  const decision = { n: 1, id: 'D1', status: 'open', rev: 1, title: 'Which?', summary: 'Pick one.', recommendation: { option: 'A', why: 'Small.' }, options: [option('A'), option('B')], evidence: [], guard: null, blocks: null, has_details: false, ask_seq: 6, answer: null, answer_seq: null, lead_read: false }
  backend.handle = (path) => {
    if (!path.startsWith(`/swarms/${ID}/decisions`)) return handle(path)
    lists.push(path)
    const { rev, swarm } = STORY[backend.at].full
    const known = new URL(path, 'http://plugin.invalid').searchParams.get('token')
    if (known === 'token-1' && !backend.revised) return { swarm_id: ID, rev, unchanged: true }
    const title = backend.revised ? 'Which now?' : decision.title
    return { swarm_id: ID, rev, token: backend.revised ? 'token-2' : 'token-1', lead_session_id: swarm.lead_session_id, state: swarm.state, decisions: [{ ...decision, title }] }
  }
  const { env, pane } = await openStory(backend)
  await click(button(pane, /^Decisions/))
  await env.tick()
  assert.match(textOf(pane), /Which\?/)
  assert.deepEqual(lists, [`/swarms/${ID}/decisions?token=`])
  backend.at = at + 2 // other work: a new revision, and the same Decisions
  await env.tick()
  await env.tick()
  const [before, now] = [at, at + 2].map((step) => STORY[step].full.rev)
  assert.deepEqual(lists.slice(1), [`/swarms/${ID}/decisions?rev=${before}&token=token-1`], 'asked once for the new revision')
  assert.match(textOf(pane), /Which\?/)
  backend.revised = true
  backend.at = at + 3
  await env.tick()
  assert.equal(lists.at(-1), `/swarms/${ID}/decisions?rev=${now}&token=token-1`)
  assert.match(textOf(pane), /Which now\?/)
})

/** Give the fake backend `backend` the tokens of the Decisions, as the engine: one for their content, none in the
 *  answer to a pane that names none. Returns the queries it was asked. */
function serveTokens(backend) {
  const { handle } = backend
  const asked = []
  backend.handle = (path, opts) => {
    const res = handle(path, opts)
    const url = new URL(path, 'http://plugin.invalid')
    if (url.pathname === '/health') return { ...res, detail_parts: true }
    if (!url.pathname.endsWith('/decisions')) return res
    asked.push(url.search)
    const token = url.searchParams.get('token')
    if (res.unchanged || token === null) return res
    const { swarm_id, rev, ...body } = structuredClone(res)
    const own = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 12)
    return token === own ? { swarm_id, rev, unchanged: true } : { swarm_id, rev, token: own, ...body }
  }
  return asked
}

test('a kept screen names the parts of the earlier visit and gets what changed since', async () => {
  const at = STORY.findIndex(({ step }) => step === 'another retirement')
  const backend = engine({ at: 4 })
  const { env, pane } = await openStory(backend)
  await click(button(pane, 'Swarms'))
  await env.tick()
  backend.at = at
  backend.asked.length = 0
  await click(button(pane, /Recorded Swarm/))
  await env.tick()
  await click(button(pane, 'Members'))
  assert.notEqual(backend.asked[0].parts, '')
  assert.notEqual(backend.asked[0].since, undefined)
  assert.match(textOf(pane), /impl-3/)
  assert.match(textOf(pane), /Finished Groups 1Retired · no Group 1/)
})

test('a pane that comes back on screen names the parts it holds and gets what changed since', async () => {
  const at = STORY.findIndex(({ step }) => step === 'another retirement')
  const backend = engine({ at: 4 })
  const { env, pane } = await openStory(backend)
  await click(button(pane, 'Members'))
  await env.tick()
  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
  backend.asked.length = 0
  for (backend.at = 5; backend.at < at; backend.at += 1) await env.tick()
  assert.deepEqual(backend.asked, [], 'nothing is read out of sight')
  await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(true))
  await settle()
  assert.equal(backend.asked.length, 1)
  assert.notEqual(backend.asked[0].parts, '')
  assert.notEqual(backend.asked[0].since, undefined)
  assert.match(textOf(pane), /Finished Groups 1Retired · no Group 1/)
})

test('a list that a Send changed on screen is read whole, also when a poll had read the same before', async () => {
  let asked
  const { env, api, pane } = await openDecisions([question(1), question(2)], { before: (e) => (asked = serveTokens(e.backend)) })
  await click(button(pane.querySelector('[data-decision="1"]'), /Agree/))
  api.holdNext = true
  await click(button(pane, /^Send/))
  await env.tick() // the store has the answer, and this poll brings it, before the Send says so
  asked.length = 0
  await act(async () => api.release())
  await env.tick()
  await env.tick()
  await env.tick()
  assert.deepEqual(asked, ['?token='], 'one full read, and then the list is known')
})

test('kept Decisions that their token confirms at a newer revision are of this visit', async () => {
  const specs = ['sw1', 'sw2'].map((id) => ({ id, title: `Title ${id}`, members: [member('impl-1')], posts: [{ text: 'hi' }] }))
  const env = await setup({ swarms: specs })
  serveDecisions(env.backend, 'sw1', [question(1)])
  const asked = serveTokens(env.backend)
  const pane = await openPane(env)
  await click(button(pane, /Title sw1/))
  await env.tick()
  await click(pane.querySelector('[data-tab="decisions"]'))
  await click(button(pane, 'Swarms'))
  env.backend.addPost('sw1', { text: 'moves the revision' })
  asked.length = 0
  await click(button(pane, /Title sw1/))
  await click(pane.querySelector('[data-tab="decisions"]'))
  await settle()
  assert.equal(asked.length, 1)
  assert.match(asked[0], /^\?rev=\d+&token=\w{12}$/)
  const { handle } = env.backend
  env.backend.handle = (path, opts) => (path.startsWith('/swarms/sw1') ? new Promise(() => {}) : handle(path, opts))
  env.backend.setState('sw1', 'closed')
  await env.fireIntervals(1500)
  assert.match(textOf(pane), /Question 1/, 'a read of this visit confirmed them')
})
