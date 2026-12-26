// Sending the chosen Decisions. One Send per batch whatever the operator or the network does,
// a result for every item, and a message that only ever reaches this Swarm's Lead chat.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, fakeBackend, makeCtx, settle, textOf } from './harness.mjs'
import { FIXTURE, decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const LEAD = 'lead-session'
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const press = (pane, n, name) => click(card(pane, n).querySelector(`[data-decision-control="${name}"]`))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const posts = (env) => env.calls.filter((c) => c.opts?.method === 'POST')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const keysOf = (value) => Object.keys(value).sort()

async function chosen(numbers, options) {
  const opened = await openDecisions([1, 2, 3].map((n) => decision(n)), options)
  for (const n of numbers) await press(opened.pane, n, 'agree')
  return opened
}

test('Send posts every choice once, in the shape of the contract, and tells the Lead', async () => {
  const { env, api, pane } = await openDecisions([decision(1), decision(2), decision(3)])
  await press(pane, 1, 'agree')
  await press(pane, 2, 'choose')
  await click(card(pane, 2).querySelector('input[value="other"]'))
  await act(async () => {
    const area = card(pane, 2).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, '  Ask on Monday.  ')
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await press(pane, 2, 'decide')
  assert.equal(textOf(bar(pane, 'send')), 'Send 2 answers')
  await click(bar(pane, 'send'))

  assert.deepEqual(posts(env).map((c) => c.path), ['/swarms/sw1/decisions/answers'])
  const [body] = api.sends
  assert.deepEqual(keysOf(body), keysOf(FIXTURE.send_request))
  assert.match(body.batch, UUID)
  assert.deepEqual(body.items, [{ n: 1, rev: 1, choice: 'A' }, { n: 2, rev: 1, choice: 'other', note: 'Ask on Monday.' }])

  assert.equal(env.fake.submits.length, 1)
  assert.equal(env.fake.submits[0].sessionId, LEAD)
  assert.match(env.fake.submits[0].text, /2 decisions: D1 → A, D2 → other \(note\).*swarm_read/)
  assert.deepEqual(env.fake.openedSessions, [], 'a Lead chat on screen is not opened again')
  assert.match(status(pane), /2 answers saved: D1, D2\. The message was handed to the Lead chat/)
  assert.deepEqual([...pane.querySelectorAll('[data-decision]')].map((el) => el.getAttribute('data-decision')), ['3'], 'the answered ones left the open list')
  assert.equal(bar(pane, 'undo').disabled, true, 'a sent answer is final')
  assert.equal(textOf(pane.querySelector('[data-tab="decisions"]')), 'Decisions 1')
})

test('the message to the Lead follows the pane language and counts one answer as one', async () => {
  const { env, pane } = await chosen([1], { language: 'pt-BR' })
  assert.equal(textOf(bar(pane, 'send')), 'Enviar 1 resposta')
  await click(bar(pane, 'send'))
  assert.match(env.fake.submits[0].text, /Respondi 1 decisão: D1 → A\./)
  assert.match(status(pane), /1 resposta salva: D1\. A mensagem foi passada para o chat do Lead/)
})

test('a double click sends one batch', async () => {
  const { env, api, pane } = await chosen([1, 2])
  api.holdNext = true
  const send = bar(pane, 'send')
  await act(async () => {
    send.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    send.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await settle()
  assert.equal(posts(env).length, 1)
  assert.equal(bar(pane, 'send').disabled, true, 'disabled while the Send is on its way')
  await click(bar(pane, 'send'))
  assert.equal(posts(env).length, 1)
  await act(async () => api.release())
  await settle()
  assert.equal(env.fake.submits.length, 1)
})

test('a lost response keeps every choice; trying again sends the same batch and records nothing twice', async () => {
  const { env, api, pane } = await chosen([1, 2])
  api.loseNext = true
  await click(bar(pane, 'send'))
  assert.equal(env.fake.submitAttempts.length, 0, 'the Lead is not told before the server confirms')
  assert.match(status(pane), /did not confirm/)
  assert.equal(textOf(bar(pane, 'send')), 'Try again')
  // The next poll already shows them answered: the batch still needs its confirmation.
  await env.tick()
  assert.equal(textOf(bar(pane, 'send')), 'Try again')

  await click(bar(pane, 'send'))
  assert.deepEqual(api.sends[1], api.sends[0], 'same batch, same items')
  assert.equal(env.backend.swarm('sw1').posts.filter((p) => p.text === '[answer]').length, 1)
  assert.equal(env.fake.submits.length, 1)
  assert.match(status(pane), /2 answers saved: D1, D2\. The message was handed to the Lead chat/)
  assert.deepEqual(staged(pane), [])
})

test('an unconfirmed Send survives a reload with the same batch; its choices are locked, others are free', async () => {
  const { env, api, pane } = await chosen([1])
  const handle = env.backend.handle
  env.backend.handle = (p, o) => {
    if (o?.method === 'POST') throw Object.assign(new Error('Timed out'), { name: 'TimeoutError' })
    return handle(p, o)
  }
  await click(bar(pane, 'send'))
  const sent = posts(env)[0].opts.body
  assert.equal(absent(card(pane, 1), '[data-decision-control="change"]'), true, 'a choice on its way cannot change')
  await press(pane, 2, 'agree')
  await cleanup()
  env.unload()
  env.backend.handle = handle
  const next = { ...makeCtx(env.backend), fake: env.fake, backend: env.backend }
  next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  const again = await showDecisions(next)
  assert.deepEqual(staged(again), ['1:A', '2:A'])
  await click(bar(again, 'send'))
  assert.deepEqual(api.sends, [sent])
  assert.deepEqual(staged(again), ['2:A'], 'only the confirmed batch is cleared')
  assert.equal(textOf(bar(again, 'send')), 'Send 1 answer')
  await click(bar(again, 'send'))
  assert.notEqual(api.sends[1].batch, sent.batch, 'the next Send is a new batch')
})

test('a Decision withdrawn or revised during the Send is reported; the others are recorded', async () => {
  const { env, api, pane } = await chosen([1, 2, 3])
  api.onSend = () => {
    api.onSend = null
    api.withdraw(1)
    api.patch(2, { rev: 2, title: 'Question 2, reworded' })
  }
  await click(bar(pane, 'send'))
  assert.match(status(pane), /1 answer saved: D3\. The message was handed to the Lead chat/)
  assert.match(status(pane), /D1.*withdrawn/i)
  assert.match(status(pane), /D2.*changed/i)
  assert.match(env.fake.submits[0].text, /1 decision: D3 → A\./)
  assert.match(textOf(card(pane, 2)), /reworded.*Changed since you picked: look again|Changed since you picked: look again.*reworded/)
  assert.deepEqual(staged(pane), [])
})

test('a choice someone else already answered is reported and nobody is told', async () => {
  const { env, api, pane } = await chosen([1])
  api.onSend = () => api.patch(1, { status: 'answered', answer: { choice: 'B', followed_recommendation: false, note: null }, answer_seq: 1, answered_at: 1_800_000_500 })
  await click(bar(pane, 'send'))
  assert.match(status(pane), /D1.*already answered/i)
  assert.equal(env.fake.submitAttempts.length, 0)
  assert.deepEqual(staged(pane), [])
})

test('a choice the server did not record stays staged', async () => {
  const { env, pane } = await chosen([1, 2])
  const handle = env.backend.handle
  env.backend.handle = (p, o) => {
    const res = handle(p, o)
    if (o?.method === 'POST') return { ...res, results: [{ n: 1, result: 'answered' }, { n: 2, result: 'not_found' }] }
    return p.includes('/decisions') ? { ...res, decisions: res.decisions?.map((d) => (d.n === 2 ? decision(2) : d)) } : res
  }
  await click(bar(pane, 'send'))
  assert.deepEqual(staged(pane), ['2:A'])
})

test('a closed Lead chat is opened, then gets the message once', async () => {
  const { env, pane } = await chosen([1], { leadChat: false })
  await click(bar(pane, 'send'))
  assert.deepEqual(env.fake.openedSessions.map((s) => s.sessionId), [LEAD])
  assert.match(status(pane), /Opening the Lead chat/)
  await env.advance(1000)
  assert.equal(env.fake.submits.length, 0)
  env.fake.composerSessions.add(LEAD)
  await env.advance(1000)
  assert.equal(env.fake.submits.length, 1)
  assert.match(status(pane), /1 answer saved: D1\. The message was handed to the Lead chat/)
  await env.advance(30_000)
  assert.equal(env.fake.submits.length, 1, 'and never again')
  assert.equal(env.fake.openedSessions.length, 1)
})

test('a Lead chat that never accepts: the answers are stored, and a button opens the chat', async () => {
  for (const [language, saved, open] of [
    ['en', /1 answer saved.*reads them on its next turn/, 'Open the Lead chat'],
    ['pt-BR', /1 resposta salva.*no próximo turno/, 'Abrir o chat do Lead'],
  ]) {
    const { env, pane } = await chosen([1], { language, leadChat: false })
    env.fake.composerSessions.add('someone-else')
    env.fake.onOpenSession = () => { throw new Error('no such chat') }
    await click(bar(pane, 'send'))
    await env.advance(60_000)
    assert.match(status(pane), saved, language)
    assert.equal(env.fake.submits.length, 0, `${language}: no other composer was written`)
    assert.equal(env.fake.submitAttempts.every((a) => a.sessionId === LEAD), true)
    assert.equal(env.fake.composerInserts.length + env.fake.clipboard.length, 0)
    const attempts = env.fake.submitAttempts.length
    await env.advance(60_000)
    assert.equal(env.fake.submitAttempts.length, attempts, `${language}: it stops trying`)

    env.fake.onOpenSession = (id) => env.fake.composerSessions.add(id)
    await click(button(pane, open))
    await env.advance(1000)
    assert.deepEqual(env.fake.openedSessions.map((s) => s.sessionId), [LEAD, LEAD])
    assert.equal(env.fake.submits.length, 1, `${language}: opening the chat also delivers the message`)
    await cleanup()
    env.unload()
  }
})

test('a Swarm with no Lead session stores the answers and writes to no composer', async () => {
  const { env, pane } = await chosen([1], { before: (env) => { env.backend.swarm('sw1').leadSessionId = null } })
  await click(bar(pane, 'send'))
  await env.advance(10_000)
  assert.match(status(pane), /1 answer saved/)
  assert.deepEqual([env.fake.submitAttempts, env.fake.openedSessions], [[], []])
})

for (const code of [404, 405]) {
  test(`a ${code} on the Send keeps every choice and asks for a dashboard restart`, async () => {
    for (const [language, said] of [['en', /Nothing was sent.*restart/i], ['pt-BR', /Nada foi enviado.*reinici/i]]) {
      const { env, api, pane } = await chosen([1, 2], { language })
      api.refuse = [code, 'method_not_allowed']
      await click(bar(pane, 'send'))
      assert.match(status(pane), said)
      assert.deepEqual(staged(pane), ['1:A', '2:A'])
      assert.equal(env.fake.submitAttempts.length, 0)
      await press(pane, 1, 'change')
      assert.equal(absent(card(pane, 1), '[data-decision-control="clear"]'), false, 'nothing is locked: the server recorded nothing')
      await press(pane, 1, 'cancel')
      api.refuse = null
      await click(bar(pane, 'send'))
      assert.deepEqual(staged(pane), [])
      await cleanup()
      env.unload()
    }
  })
}

test('a refused Send and a Swarm closed meanwhile record nothing and say so', async () => {
  const { api, pane } = await chosen([1])
  api.refuse = [400, 'bad_request']
  await click(bar(pane, 'send'))
  assert.match(status(pane), /refused.*Nothing was sent/i)
  assert.deepEqual(staged(pane), ['1:A'])
  api.refuse = [409, 'conflict']
  await click(bar(pane, 'send'))
  assert.match(status(pane), /no longer active/i)
})

test('a profile switch during a Send drops the answer, tells nobody, and the batch waits in its own profile', async () => {
  const { env, api, pane } = await chosen([1])
  api.holdNext = true
  await click(bar(pane, 'send'))
  const home = env.backend.handle
  env.backend.handle = fakeBackend().handle
  await act(async () => env.fake.profile.set('work'))
  await act(async () => api.release())
  await settle()
  await env.tick()
  await env.advance(10_000)
  assert.deepEqual([env.fake.submitAttempts, env.fake.openedSessions], [[], []], 'no chat is written from another profile')
  assert.doesNotMatch(textOf(pane), /D1|sent to the Lead/)

  env.backend.handle = home
  await act(async () => env.fake.profile.set('default'))
  await env.tick()
  await env.tick()
  await click(pane.querySelector('[data-tab="decisions"]'))
  assert.equal(textOf(bar(pane, 'send')), 'Try again')
  await click(bar(pane, 'send'))
  assert.equal(api.sends[1].batch, api.sends[0].batch)
  assert.deepEqual(env.fake.submits.map((s) => s.sessionId), [LEAD])
})

test('a profile switch while the Lead chat is opening stops the message', async () => {
  const { env, pane } = await chosen([1], { leadChat: false })
  await click(bar(pane, 'send'))
  await act(async () => env.fake.profile.set('work'))
  env.fake.composerSessions.add(LEAD)
  await env.advance(30_000)
  assert.equal(env.fake.submits.length, 0)
})

test('opening the Lead chat may focus it: the same profile still gets the message', async () => {
  const { env, pane } = await chosen([1], { leadChat: false })
  env.fake.onOpenSession = (id) => {
    env.fake.focusedSessionOwner.set({ connectionId: null, profile: 'default' })
    env.fake.composerSessions.add(id)
  }
  await click(bar(pane, 'send'))
  await env.advance(2000)
  assert.deepEqual(env.fake.submits.map((s) => s.sessionId), [LEAD])
})

test('25 answers go out in one batch, and the result names only the first ones', async () => {
  const { env, api, pane } = await openDecisions(Array.from({ length: 25 }, (_, i) => decision(i + 1)))
  await click(bar(pane, 'all'))
  await click(bar(pane, 'send'))
  assert.deepEqual(api.sends.map((body) => body.items.length), [25])
  assert.match(status(pane), /25 answers saved: D1, D2, D3, D4 \+21\. The message was handed to the Lead chat/)
  assert.match(env.fake.submits[0].text, /D25 → A/, 'the Lead gets every id')
  assert.match(textOf(pane.querySelector('[data-decisions-empty]')), /No decisions are waiting/)
})

test('a Swarm closed after a lost response shows what was recorded, with nothing left to send', async () => {
  const { env, api, pane } = await chosen([1])
  api.loseNext = true
  await click(bar(pane, 'send'))
  api.withdraw(2, 'Swarm closed')
  api.withdraw(3, 'Swarm closed')
  env.backend.swarm('sw1').state = 'closed'
  env.backend.swarm('sw1').rev += 1
  await env.tick()
  assert.equal(absent(pane, '[data-decisions-bar]'), true)
  assert.equal(status(pane), '')
  await click(pane.querySelector('[data-decisions-group="answered"] button'))
  assert.match(textOf(card(pane, 1)), /A · First 1/)
})

test('leaving the Swarm during a Send still delivers it, to that Swarm\'s Lead only', async () => {
  const { env, api, pane } = await chosen([1])
  api.holdNext = true
  await click(bar(pane, 'send'))
  await click(button(pane, 'Swarms'))
  await act(async () => api.release())
  await settle()
  assert.deepEqual(env.fake.submits.map((s) => s.sessionId), [LEAD])
})
