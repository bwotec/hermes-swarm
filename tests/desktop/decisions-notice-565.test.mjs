// What the tab says about answers and requests the Lead has or has not read. Every unread answer
// stays named, whatever Send it left in; once the Lead read them the tab says so for ten seconds on screen.
// `env.tick()` also runs every pending timeout, so these tests poll with `poll` and move time with `advance`.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, fakeBackend, makeCtx, member, mount, setDocumentHidden, settle, textOf, unmount } from './harness.mjs'
import { decision, openDecisions, serveDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const LEAD = 'lead-session'
const AGAIN = 'Send the message again'
const PANE_ID = 'plugin-workspace:swarm-board'
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = (pane, n, name) => click(control(pane, n, name))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const statusBox = (pane) => pane.querySelector('[data-decisions-status]')
const status = (pane) => textOf(statusBox(pane))
const buttonsOf = (pane) => [...pane.querySelectorAll('[data-decisions-status] button')].map(textOf)
const state = (pane, n) => textOf(control(pane, n, 'context-state'))
const texts = (env) => env.fake.submits.map((s) => s.text)
const openTab = (pane, tab) => click(pane.querySelector(`[data-tab="${tab}"]`))
/** One poll of the pane; no timeout fires and the clock stands still. */
async function poll(env) {
  await act(async () => {
    for (const timer of env.liveIntervals().filter((t) => t.ms !== 250)) await timer.fn()
  })
  await settle()
}
/** Mark the Decisions `numbers` as recommended and send them. */
async function send(pane, ...numbers) {
  for (const n of numbers) await press(pane, n, 'agree')
  await click(bar(pane, 'send'))
}
async function request(pane, n) {
  await press(pane, n, 'context')
  await click(card(pane, n).querySelector('input[value="today"]'))
  await press(pane, n, 'context-send')
}
/** The Lead read the answers to `numbers` only. */
async function reads(env, api, ...numbers) {
  for (const n of numbers) api.patch(n, { lead_read: true })
  await poll(env)
}
/** The Lead read everything. */
async function readsAll(env, api) {
  api.leadReads()
  await poll(env)
}
/** The same pane after a reload, or with `storage` false another Desktop on the same Swarm. */
async function reopen(env, { storage = true } = {}) {
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  if (storage) next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}
/** What a screen reader would be told: text that appeared or changed inside `el` while `run` ran. */
async function announced(el, run) {
  const seen = []
  const watch = new window.MutationObserver((records) => {
    for (const r of records) seen.push(...(r.type === 'characterData' ? [r.target.data] : [...r.addedNodes].map(textOf)))
  })
  watch.observe(el, { childList: true, characterData: true, subtree: true })
  await run()
  watch.disconnect()
  return seen
}

// == Answers ====================================================================================

test('the line says that the Lead read the answers, and leaves by itself ten seconds later', async () => {
  for (const [language, read] of [
    ['en', '2 answers saved: D1, D2. The Lead read them.'],
    ['pt-BR', '2 respostas salvas: D1, D2. O Lead leu.'],
  ]) {
    const { env, api, pane } = await openDecisions(range(3), { language })
    await send(pane, 1, 2)
    await env.advance(600_000)
    assert.equal(buttonsOf(pane).length, 1, `${language}: unread, it stays with its button`)
    await readsAll(env, api)
    await env.advance(9_900)
    await poll(env)
    assert.equal(status(pane), read)
    const said = await announced(statusBox(pane), () => env.advance(200))
    assert.deepEqual([status(pane), statusBox(pane).children.length, said], ['', 0, []], `${language}: gone with its space, and nothing is announced`)
    await poll(env)
    await env.advance(60_000)
    assert.equal(status(pane), '', `${language}: and it stays away`)
    await cleanup()
    env.unload()
  }
})

test('answers of several Sends share one line, and each message names every unread one', async () => {
  for (const [language, line, again] of [
    ['en', /^2 answers saved: D1, D2\. The message was handed to the Lead chat\. The Lead has not read them yet\./, AGAIN],
    ['pt-BR', /^2 respostas salvas: D1, D2\. A mensagem foi passada para o chat do Lead\. O Lead ainda não leu\./, 'Mandar a mensagem de novo'],
  ]) {
    const { env, pane } = await openDecisions(range(3), { language })
    await send(pane, 2)
    await send(pane, 1)
    assert.match(status(pane), line)
    assert.deepEqual(buttonsOf(pane), [again])
    await click(button(pane, again))
    assert.equal(env.fake.submits.length, 3, 'one message per Send and one per click')
    for (const text of texts(env).slice(1)) assert.match(text, / 2 .*: D1 → A, D2 → A\./)
    await cleanup()
    env.unload()
  }
})

test('three Sends, and the Lead read only the first: the line and the button keep the other two', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  for (const n of [1, 2, 3]) await send(pane, n)
  assert.match(status(pane), /^3 answers saved: D1, D2, D3\./)
  await reads(env, api, 1)
  assert.match(status(pane), /^2 answers saved: D2, D3\. .*The Lead has not read them yet\./)
  await env.advance(60_000)
  await click(button(pane, AGAIN))
  assert.match(texts(env).at(-1), /2 decisions: D2 → A, D3 → A\./)
  await reads(env, api, 2, 3)
  assert.equal(status(pane), '2 answers saved: D2, D3. The Lead read them.')
  await env.advance(10_000)
  assert.equal(status(pane), '')
})

test('a Send while the message of the one before is on its way: one message goes out and names both', async () => {
  const { env, pane } = await openDecisions(range(3), { leadChat: false })
  const opened = []
  env.fake.onOpenSession = () => new Promise((resolve) => opened.push(resolve))
  await send(pane, 1)
  await env.advance(5_000)
  await send(pane, 2)
  assert.match(status(pane), /^2 answers saved: D1, D2\. Opening the Lead chat/)
  env.fake.composerSessions.add(LEAD)
  await act(async () => opened.forEach((resolve) => resolve()))
  await settle()
  await env.advance(60_000)
  assert.equal(env.fake.submits.length, 1)
  assert.match(texts(env)[0], /2 decisions: D1 → A, D2 → A\./)
})

test('a Send that records nothing leaves the message of the one before on its way', async () => {
  const { env, api, pane } = await openDecisions(range(3), { leadChat: false })
  let open = null
  env.fake.onOpenSession = () => new Promise((resolve) => { open = resolve })
  await send(pane, 1)
  api.onSend = () => {
    api.onSend = null
    api.withdraw(2)
  }
  await send(pane, 2)
  assert.match(status(pane), /^1 answer saved: D1\. Opening the Lead chat… D2 was withdrawn/)
  env.fake.composerSessions.add(LEAD)
  await act(async () => open())
  await settle()
  assert.match(texts(env)[0], /1 decision: D1 → A\./)
})

test('a lost response and its retry add their answer once, before or after another Send', async () => {
  for (const lost of [1, 2]) {
    const { env, api, pane } = await openDecisions(range(3))
    for (const n of [1, 2]) {
      api.loseNext = n === lost
      await send(pane, n)
      if (n !== lost) continue
      assert.match(status(pane), n === 1 ? /^The dashboard did not confirm[^:]*$/ : /did not confirm.*1 answer saved: D1\./)
      await click(bar(pane, 'send'))
    }
    assert.match(status(pane), /^2 answers saved: D1, D2\. The message was handed to the Lead chat\. /, `lost ${lost}`)
    assert.match(texts(env).at(-1), /2 decisions: D1 → A, D2 → A\./)
    assert.deepEqual([env.fake.submits.length, api.sends.length], [2, 3])
    await cleanup()
    env.unload()
  }
})

test('a read that arrives while the next choice is marked: the line says so, and the next choice or Send ends it', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  await send(pane, 1)
  await press(pane, 2, 'agree')
  await press(pane, 3, 'choose')
  await readsAll(env, api)
  assert.equal(status(pane), '1 answer saved: D1. The Lead read it.')
  assert.equal(textOf(bar(pane, 'send')), 'Send 1 answer', 'the marked choice is kept')
  await click(bar(pane, 'send'))
  assert.match(status(pane), /^1 answer saved: D2\. The message was handed/)
  assert.match(texts(env).at(-1), /1 decision: D2 → A\./)
  await readsAll(env, api)
  await env.advance(3_000)
  await press(pane, 4, 'agree')
  assert.equal(status(pane), '')
})

test('a read that arrives during the next Send: only the new answer is named and told', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  await send(pane, 1)
  api.holdNext = true
  await send(pane, 2)
  await reads(env, api, 1)
  await act(async () => api.release())
  await settle()
  assert.match(status(pane), /^1 answer saved: D2\. .*has not read it yet/)
  assert.match(texts(env).at(-1), /1 decision: D2 → A\./)
  await env.advance(60_000)
  assert.match(status(pane), /^1 answer saved: D2\./, 'the time of the line before does not end this one')
})

test('unread answers of several Sends survive a reload, in the shape the pane before this one stored', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  let stored = null
  const { set } = env.ctx.storage
  env.ctx.storage.set = (key, value) => {
    if (key.startsWith('decisions.')) stored = structuredClone(value)
    set(key, value)
  }
  for (const n of [1, 2, 3]) await send(pane, n)
  await reads(env, api, 1)
  assert.deepEqual(stored, { picks: {}, forms: {}, pending: null, sent: [{ n: 2, rev: 1, choice: 'A' }, { n: 3, rev: 1, choice: 'A' }] })
  const next = await reopen(env)
  assert.equal(status(next.pane), `2 answers saved: D2, D3. The Lead has not read them yet. ${AGAIN}`)
  await click(button(next.pane, AGAIN))
  assert.match(texts(env).at(-1), /2 decisions: D2 → A, D3 → A\./)
  await readsAll(next.env, api)
  assert.match(status(next.pane), /^2 answers saved: D2, D3\. The Lead read them\.$/)
  const last = await reopen(next.env)
  assert.equal(status(last.pane), '', 'a line about read answers does not come back')
})

test('the lines about a failure and about withdrawn and changed Decisions stay as they are when the line leaves', async () => {
  const { env, api, pane } = await openDecisions(range(6))
  for (const n of [1, 2, 3, 4]) await press(pane, n, 'agree')
  api.onSend = () => {
    api.onSend = null
    api.withdraw(2)
    api.patch(3, { rev: 2 })
  }
  await click(bar(pane, 'send'))
  await reads(env, api, 1, 4)
  const others = 'D2 was withdrawn, so your choice was not used. D3 changed while you were choosing. Look at it again.'
  assert.equal(status(pane), `2 answers saved: D1, D4. The Lead read them. ${others}`)
  const said = await announced(statusBox(pane), () => env.advance(10_000))
  assert.deepEqual([status(pane), said], [others, []])

  await send(pane, 5)
  await press(pane, 6, 'agree')
  api.refuse = [400, 'bad_request']
  await click(bar(pane, 'send'))
  await reads(env, api, 5)
  await env.advance(10_000)
  assert.match(status(pane), /^The dashboard refused the answers\. .*your choices are kept\.$/)
})

test('a Swarm that closes with unread answers drops their line as before; with all read, the line has its time', async () => {
  for (const [read, line] of [[[1], ''], [[1, 2], '2 answers saved: D1, D2. The Lead read them.']]) {
    const { env, api, pane } = await openDecisions(range(3))
    await send(pane, 1)
    await send(pane, 2)
    for (const n of read) api.patch(n, { lead_read: true })
    api.withdraw(3, 'Swarm closed')
    env.backend.swarm('sw1').state = 'closed'
    await poll(env)
    assert.equal(status(pane), line)
    await env.advance(10_000)
    assert.equal(status(pane), '')
    await cleanup()
    env.unload()
  }
})

// == Requests for context =======================================================================

test('a request: the card says that the Lead read it for ten seconds, and what was asked until the revision', async () => {
  for (const [language, asked, unread, read, updated] of [
    ['en', /^You asked for context .*A picture of how it is today$/, 'The Lead has not read it yet.', ' The Lead read it.', /Updated after your request/],
    ['pt-BR', /^Você pediu contexto .*Uma imagem de como é hoje$/, 'O Lead ainda não leu.', ' O Lead leu.', /Atualizada depois do seu pedido/],
  ]) {
    const { env, api, pane } = await openDecisions(range(2), { language })
    await request(pane, 1)
    await env.advance(600_000)
    await poll(env)
    assert.deepEqual([state(pane, 1).includes(unread), control(pane, 1, 'context-again') !== null], [true, true], state(pane, 1))
    await readsAll(env, api)
    await env.advance(9_900)
    await poll(env)
    assert.equal(state(pane, 1).endsWith(read), true, state(pane, 1))
    const said = await announced(card(pane, 1), () => env.advance(200))
    assert.match(state(pane, 1), asked)
    assert.deepEqual([said, card(pane, 1).querySelectorAll('[role="status"]').length], [[], 0])
    await poll(env)
    assert.match(state(pane, 1), asked, 'the next poll does not bring it back')
    api.revise(1)
    await poll(env)
    assert.match(textOf(card(pane, 1)), updated)
    await cleanup()
    env.unload()
  }
})

test('what the card said about the read does not come back after a reload, on this Desktop or another', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await request(pane, 1)
  const other = await reopen(env, { storage: false })
  assert.match(state(other.pane, 1), /The Lead has not read it yet\. Send the message again$/)
  await readsAll(other.env, api)
  assert.match(state(other.pane, 1), /The Lead read it\.$/, 'it saw the request unread')
  await other.env.advance(10_000)
  for (const storage of [true, false]) {
    const next = await reopen(other.env, { storage })
    assert.match(state(next.pane, 1), /^You asked for context .*A picture of how it is today$/)
  }
})

test('answers and requests keep their own text and their own time', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  await request(pane, 1)
  await request(pane, 2)
  await send(pane, 3)
  assert.match(status(pane), /^1 answer saved: D3\. The message was handed to the Lead chat\. /)
  assert.match(texts(env).at(-1), /1 decision: D3 → A\./)
  await reads(env, api, 3)
  assert.match(state(pane, 1), /The Lead has not read it yet/)
  await env.advance(6_000)
  api.items.find((d) => d.n === 1).context.lead_read = true
  api.patch(1, {})
  await poll(env)
  await env.advance(5_000)
  assert.deepEqual([status(pane), / The Lead read it\.$/.test(state(pane, 1)), /has not read it yet/.test(state(pane, 2))], ['', true, true])
  await env.advance(5_000)
  assert.match(state(pane, 1), /A picture of how it is today$/)
})

test('marking a choice or sending anything also ends what a card says about the read', async () => {
  for (const goOn of [(pane) => press(pane, 2, 'agree'), (pane) => request(pane, 2)]) {
    const { env, api, pane } = await openDecisions(range(3))
    await request(pane, 1)
    await send(pane, 3)
    await readsAll(env, api)
    assert.match(state(pane, 1), /The Lead read it\.$/)
    await goOn(pane)
    assert.match(state(pane, 1), /A picture of how it is today$/)
    assert.equal(status(pane), '')
    await cleanup()
    env.unload()
  }
})

test('a second request on the same card is unread again, and its message counts from one', async () => {
  for (const readDuringSend of [false, true]) {
    const { env, api, pane } = await openDecisions(range(1))
    await request(pane, 1)
    if (!readDuringSend) await readsAll(env, api)
    await press(pane, 1, 'context')
    api.holdNext = true
    await press(pane, 1, 'context-send')
    if (readDuringSend) {
      api.items[0].context.lead_read = true
      api.patch(1, {})
      await poll(env)
    }
    api.items[0].context.lead_read = false
    api.patch(1, {})
    await act(async () => api.release())
    await settle()
    assert.match(state(pane, 1), /The message was handed to the Lead chat\. The Lead has not read it yet\. Send the message again$/)
    await env.advance(60_000)
    assert.match(state(pane, 1), /The Lead has not read it yet/)
    await cleanup()
    env.unload()
  }
})

test('a request the Lead read before its lost response was tried again says so for ten seconds, and tells nobody', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.loseNext = true
  await request(pane, 1)
  await readsAll(env, api)
  await env.advance(60_000)
  await press(pane, 1, 'context-send')
  assert.match(state(pane, 1), /The Lead read it\.$/)
  assert.deepEqual(env.fake.submits, [])
  await env.advance(10_000)
  assert.match(state(pane, 1), /A picture of how it is today$/)
})

// == The time on screen =========================================================================

const away = {
  'the window is hidden': [() => setDocumentHidden(true), () => setDocumentHidden(false)],
  'another pane is in front': [
    ({ env }) => act(async () => env.fake.pane(PANE_ID).set(false)),
    ({ env }) => act(async () => env.fake.pane(PANE_ID).set(true)),
  ],
  'another tab is open': [({ pane }) => openTab(pane, 'overview'), ({ pane }) => openTab(pane, 'decisions')],
  'the pane is closed': [
    ({ pane }) => unmount(pane),
    async (at) => {
      at.pane = await mount(at.env.fake.lastWorkspace().options.render())
      await settle()
    },
  ],
  'another Swarm is open': [
    ({ pane }) => click(button(pane, 'Swarms')),
    async ({ env, pane }) => {
      await click(button(pane, /Ship/))
      await poll(env)
      await openTab(pane, 'decisions')
    },
  ],
  'another profile is active': [
    async (at) => {
      at.home = at.env.backend.handle
      at.env.backend.handle = fakeBackend().handle
      await act(async () => at.env.fake.profile.set('work'))
      await at.env.advance(0)
    },
    async ({ env, pane, home }) => {
      env.backend.handle = home
      await act(async () => env.fake.profile.set('default'))
      await env.advance(0)
      await poll(env)
      await openTab(pane, 'decisions')
    },
  ],
}
for (const [what, [leave, comeBack]] of Object.entries(away)) {
  test(`the ten seconds stand still while ${what}`, async () => {
    const { env, api, pane } = await openDecisions(range(3))
    const at = { env, pane }
    await request(pane, 1)
    await send(pane, 2)
    await readsAll(env, api)
    const says = () => [status(at.pane), /The Lead read it\.$/.test(state(at.pane, 1))]
    const read = ['1 answer saved: D2. The Lead read it.', true]
    for (let visit = 0; visit < 2; visit += 1) {
      await env.advance(4_000)
      assert.deepEqual(says(), read)
      await leave(at)
      await env.advance(60_000)
      await comeBack(at)
      assert.deepEqual(says(), read, `back after visit ${visit + 1}`)
    }
    await env.advance(1_900)
    assert.deepEqual(says(), read)
    await env.advance(200)
    assert.deepEqual(says(), ['', false])
  })
}

test('answers read while the tab was away get their ten seconds when it comes back', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await request(pane, 1)
  await send(pane, 2)
  await openTab(pane, 'overview')
  await readsAll(env, api)
  await env.advance(60_000)
  await openTab(pane, 'decisions')
  await env.advance(9_000)
  assert.deepEqual([status(pane), /The Lead read it\.$/.test(state(pane, 1))], ['1 answer saved: D2. The Lead read it.', true])
  await env.advance(1_000)
  assert.deepEqual([status(pane), /The Lead read it\.$/.test(state(pane, 1))], ['', false])
})

test('two views of the pane show the same line for the same ten seconds', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  const other = await mount(env.fake.lastWorkspace().options.render())
  await send(pane, 1)
  await readsAll(env, api)
  await env.advance(4_000)
  await setDocumentHidden(true)
  await env.advance(60_000)
  await setDocumentHidden(false)
  await env.advance(5_900)
  assert.deepEqual([pane, other].map(status), ['1 answer saved: D1. The Lead read it.', '1 answer saved: D1. The Lead read it.'])
  await env.advance(200)
  assert.deepEqual([pane, other].map(status), ['', ''])
})

test('two Swarms: each keeps its own answers, its own message and its own time', async () => {
  let two = null
  const { env, api, pane } = await openDecisions(range(2), {
    before: ({ backend }) => {
      backend.addSwarm({ id: 'sw2', title: 'Docs', lead_session_id: 'lead-two', members: [member('coordinator', { role: 'coordinator' })] })
      two = serveDecisions(backend, 'sw2', range(2))
    },
  })
  env.fake.composerSessions.add('lead-two')
  const visit = async (title) => {
    await click(button(pane, 'Swarms'))
    await click(button(pane, title))
    await poll(env)
    await openTab(pane, 'decisions')
  }
  await send(pane, 1)
  await visit(/Docs/)
  assert.equal(status(pane), '')
  await send(pane, 2)
  assert.match(status(pane), /^1 answer saved: D2\./)
  assert.deepEqual(env.fake.submits.map((s) => [s.sessionId, s.text.match(/D\d/g).join()]), [[LEAD, 'D1'], ['lead-two', 'D2']])
  await readsAll(env, two)
  await env.advance(4_000)
  await visit(/Ship/)
  assert.match(status(pane), /^1 answer saved: D1\. .*has not read it yet/)
  await readsAll(env, api)
  await env.advance(10_000)
  assert.equal(status(pane), '')
  await visit(/Docs/)
  assert.equal(status(pane), '1 answer saved: D2. The Lead read it.')
  await env.advance(6_000)
  assert.equal(status(pane), '')
})

test('a profile change keeps the unread answers of both Sends for the way back', async () => {
  const { env, pane } = await openDecisions(range(3))
  await send(pane, 1)
  await send(pane, 2)
  const at = { env, pane }
  const [leave, comeBack] = away['another profile is active']
  await leave(at)
  assert.doesNotMatch(textOf(pane), /D1|D2/)
  await comeBack(at)
  assert.match(status(pane), /^2 answers saved: D1, D2\. .*has not read them yet/)
})

// == The keyboard ===============================================================================

test('the button had the focus: it stays in the line when the Lead reads, and there when the line leaves', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  const inStatus = () => document.activeElement === statusBox(pane)
  await send(pane, 1)
  button(pane, AGAIN).focus()
  await readsAll(env, api)
  assert.equal(inStatus(), true, 'read')
  await env.advance(10_000)
  assert.deepEqual([status(pane), inStatus()], ['', true])

  await send(pane, 2)
  bar(pane, 'all').focus()
  await readsAll(env, api)
  await env.advance(10_000)
  assert.equal(document.activeElement === bar(pane, 'all'), true, 'a focus elsewhere is left alone')
})

test('the button of a request had the focus: it goes to what was asked, and stays there', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  const inState = () => document.activeElement === control(pane, 1, 'context-state')
  await request(pane, 1)
  control(pane, 1, 'context-again').focus()
  await readsAll(env, api)
  assert.equal(inState(), true, 'read')
  await env.advance(10_000)
  assert.deepEqual([/The Lead read it/.test(state(pane, 1)), inState()], [false, true])
})
