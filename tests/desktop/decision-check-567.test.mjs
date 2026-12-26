// Asking the Lead whether open Decisions still hold. The selection is a view over the cards: the staged
// answers, their Send, the open forms and the filters are the same during and after it.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, button, cleanup, click, makeCtx, member, openPane, select, settle, setup, textOf, type } from './harness.mjs'
import { FIXTURE, decision, lostAnswer, openDecisions, serveDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const LEAD = 'lead-session'
const range = (n, overrides) => Array.from({ length: n }, (_, i) => decision(i + 1, overrides))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const cardText = (pane, n) => textOf(card(pane, n))
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = (pane, n, name) => click(control(pane, n, name))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const has = (pane, name) => bar(pane, name) !== null
const count = (pane) => textOf(pane.querySelector('[data-decisions-count]'))
const hidden = (pane) => textOf(pane.querySelector('[data-decisions-hidden]')).replaceAll('\u2060', '')
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const tabText = (pane) => textOf(pane.querySelector('[data-tab="decisions"]'))
const order = (pane) => [...pane.querySelectorAll('[data-decisions-open-list] > [data-decision]')].map((el) => Number(el.getAttribute('data-decision')))
const boxes = (pane) => [...pane.querySelectorAll('[data-decision-control="check-mark"]')]
const numberOf = (el) => Number(el.closest('[data-decision]').getAttribute('data-decision'))
const offered = (pane) => boxes(pane).map(numberOf)
const marked = (pane) => boxes(pane).filter((el) => el.checked).map(numberOf)
const controls = (pane) => [...new Set([...pane.querySelectorAll('[data-decisions-open-list] [data-decision-control]')].map((el) => el.getAttribute('data-decision-control')))].sort()
const line = (pane, n) => textOf(card(pane, n)?.querySelector('[data-decision-check]'))
const items = (api) => api.sends.map((body) => body.items)
const checkOf = (n, rev = 1) => ({ n, rev, choice: 'check' })
const situation = async (pane, value) => { await select(pane.querySelector('[data-decisions-filter="situation"]'), value); await settle() }
const search = (pane, text) => type(pane.querySelector('[data-decisions-filter="search"]'), text)
const clearFilters = (pane) => click(pane.querySelector('[data-decisions-filter="clear"]'))
const focusedBar = () => document.activeElement?.getAttribute('data-decisions-bar') ?? null
const tellAgain = (pane) => pane.querySelector('[data-decisions-tell="checks"]')
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
/** Turn the selection on, mark `numbers` and, unless `send` is false, ask for their check. */
async function ask(pane, numbers, { send = true } = {}) {
  if (has(pane, 'check')) await click(bar(pane, 'check'))
  for (const n of numbers) await press(pane, n, 'check-mark')
  if (send) await click(bar(pane, 'check-send'))
}
const lose = (api) => { api.onSend = () => { api.onSend = null; throw lostAnswer() } } // it never arrives
/** The same pane after a reload, or with `storage` false another Desktop on the same Swarm. */
async function reopen(env, { storage = true } = {}) {
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  if (storage) next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}
const again = async (env) => { await cleanup(); env.unload() }

// == The selection ================================================================================

test('the button puts a checkbox on every open card, with the words of the drawing in both languages', async () => {
  for (const [language, rest, all, none, two, send, cancel] of [
    ['en', 'Check if they still hold…', 'Mark all', '0 marked to check', '2 marked to check', 'Ask for the check (2)', 'Cancel'],
    ['pt-BR', 'Conferir se ainda valem…', 'Marcar todas', '0 marcadas para conferir', '2 marcadas para conferir', 'Pedir conferência (2)', 'Cancelar'],
  ]) {
    const { env, api, pane } = await openDecisions(range(3), { language })
    const before = [count(pane), controls(pane)]
    assert.deepEqual([textOf(bar(pane, 'check')), offered(pane)], [rest, []])
    await click(bar(pane, 'check'))
    assert.deepEqual([offered(pane), marked(pane), count(pane)], [[1, 2, 3], [], none])
    assert.deepEqual([textOf(bar(pane, 'check-all')), textOf(bar(pane, 'check-cancel')), bar(pane, 'check-send').disabled], [all, cancel, true])
    assert.deepEqual([has(pane, 'send'), has(pane, 'undo'), has(pane, 'all'), has(pane, 'check')], [false, false, false, false])
    assert.deepEqual(controls(pane), ['check-mark', 'more'], 'no other button of a card is shown')
    await press(pane, 1, 'check-mark')
    await press(pane, 2, 'check-mark')
    assert.deepEqual([count(pane), textOf(bar(pane, 'check-send')), bar(pane, 'check-send').disabled], [two, send, false])
    await press(pane, 2, 'check-mark')
    assert.deepEqual(marked(pane), [1])
    await click(bar(pane, 'check-all'))
    assert.deepEqual([marked(pane), bar(pane, 'check-all').disabled], [[1, 2, 3], true])
    await click(bar(pane, 'check-cancel'))
    assert.deepEqual([count(pane), controls(pane), offered(pane), api.sends], [...before, [], []])
    await click(bar(pane, 'check'))
    assert.deepEqual(marked(pane), [], 'Cancel forgets the marks')
    await again(env)
  }
})

test('one open Decision reads in the singular, and none or a closed Swarm offers no check', async () => {
  for (const [language, rest, one] of [['en', 'Check if it still holds…', '1 marked to check'], ['pt-BR', 'Conferir se ainda vale…', '1 marcada para conferir']]) {
    const { env, pane } = await openDecisions(range(1), { language })
    assert.equal(textOf(bar(pane, 'check')), rest)
    await ask(pane, [1], { send: false })
    assert.equal(count(pane), one)
    await again(env)
  }
  const none = await openDecisions([])
  assert.equal(has(none.pane, 'check'), false)
  await again(none.env)
  const closed = await openDecisions(range(2), { state: 'closed' })
  assert.deepEqual([has(closed.pane, 'check'), offered(closed.pane)], [false, []])
})

test('marked answers, forms, notes, requests, an unconfirmed Send, Undo and filters come back exactly as they were', async () => {
  const start = [...range(8), decision(9, { context: { rev: 1, seq: 2, asked_at: 1_800_000_100, wants: ['today'], note: 'show me', lead_read: true } })]
  for (const [filtered, leave] of [[false, 'check-cancel'], [false, 'check-send'], [true, 'check-send'], [true, 'check-cancel']]) {
    const { env, api, pane } = await openDecisions(start)
    const stored = {} // the desk and its view, by key
    const { set } = env.ctx.storage
    env.ctx.storage.set = (key, value) => {
      if (key.startsWith('decisions.')) stored[key] = structuredClone(value)
      set(key, value)
    }
    await press(pane, 1, 'agree')
    lose(api)
    await click(bar(pane, 'send'))
    await press(pane, 2, 'agree')
    await press(pane, 3, 'choose')
    await click(card(pane, 3).querySelector('input[value="other"]'))
    await write(pane, 3, 'half written')
    await press(pane, 4, 'context')
    await click(card(pane, 4).querySelector('input[value="video"]'))
    await write(pane, 4, 'why?')
    await press(pane, 5, 'refuse')
    await click(card(pane, 5).querySelector('input[value="discard"]'))
    await write(pane, 5, 'not now')
    await press(pane, 6, 'agree')
    await press(pane, 6, 'change')
    if (filtered) await search(pane, 'Question 7')
    const look = () => [order(pane), [...pane.querySelectorAll('[data-decisions-open-list] input, textarea')].map((el) => `${el.value}:${el.checked}`), count(pane), textOf(bar(pane, 'send')), bar(pane, 'undo').disabled, status(pane).includes('did not confirm the last Send')]
    const [before, storedBefore] = [look(), { ...stored }]

    await click(bar(pane, 'check'))
    assert.equal(pane.querySelectorAll('textarea').length, 0, 'no form is on screen')
    assert.deepEqual(controls(pane).filter((name) => !['check-mark', 'more', 'context-state'].includes(name)), [])
    assert.deepEqual(offered(pane), filtered ? [7] : [1, 2, 3, 4, 5, 6, 7, 8, 9])
    await press(pane, 7, 'check-mark')
    await click(bar(pane, leave))
    assert.deepEqual(look(), before)
    assert.deepEqual(stored, storedBefore)
    if (filtered) await clearFilters(pane)
    assert.match(cardText(pane, 9), /You asked for context.*show me/)
    await click(bar(pane, 'send'))
    const retry = api.sends.at(-1)
    assert.deepEqual(retry, api.sends[0], 'the unconfirmed Send keeps its own key and items')
    assert.deepEqual(retry.items, [{ n: 1, rev: 1, choice: 'A' }])
    await again(env)
  }
})

// == The request ==================================================================================

test('one request carries the marked Decisions and nothing else; each card says so, also after a reload and elsewhere', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  await press(pane, 1, 'agree')
  await ask(pane, [3, 1])
  assert.deepEqual(Object.keys(api.sends[0]), Object.keys(FIXTURE.check_request))
  assert.deepEqual(Object.keys(api.sends[0].items[0]), Object.keys(FIXTURE.check_request.items[0]))
  assert.deepEqual(items(api), [[checkOf(1), checkOf(3)]])
  const said = /^Check asked .+\. The Lead has not read it yet\.$/
  assert.deepEqual([said.test(line(pane, 1)), line(pane, 2), said.test(line(pane, 3))], [true, '', true], line(pane, 3))
  assert.deepEqual([control(pane, 3, 'agree') !== null, control(pane, 1, 'change') !== null], [true, true], 'still open and answerable')
  assert.deepEqual(env.fake.submits.map((s) => s.sessionId), [LEAD])
  assert.match(env.fake.submits[0].text, /^Check whether these Decisions still hold: D1, D3\. .*read-only subagents.*swarm_admin/)
  assert.match(status(pane), /^You asked for a check of D1, D3\. The message was handed to the Lead chat\. The Lead has not read it yet\./)
  assert.doesNotMatch(cardText(pane, 3), /asked for context|Updated/, 'a check is not a request for context')
  assert.equal(control(pane, 3, 'context-state'), null)

  const reloaded = await reopen(env)
  assert.match(line(reloaded.pane, 3), said)
  const other = await reopen(reloaded.env, { storage: false })
  assert.match(line(other.pane, 3), said)
  await press(other.pane, 3, 'agree')
  await click(bar(other.pane, 'send'))
  assert.deepEqual(items(api)[1], [{ n: 3, rev: 1, choice: 'A' }])
})

test('in Portuguese the card, the notice and the message follow the pane language', async () => {
  const { env, pane } = await openDecisions(range(2), { language: 'pt-BR' })
  await ask(pane, [2])
  assert.match(line(pane, 2), /^Conferência pedida .+\. O Lead ainda não leu\.$/)
  assert.match(status(pane), /^Você pediu para conferir D2\. A mensagem foi passada para o chat do Lead\./)
  assert.match(env.fake.submits[0].text, /^Confira se estas decisões ainda valem: D2\. .*subagentes/)
})

test('it waits for the Lead: the counts, Select all recommended and the filter treat it as a request for context', async () => {
  const { env, api, pane } = await openDecisions(range(4))
  await ask(pane, [1, 2])
  assert.match(tabText(pane), /2$/)
  await env.tick()
  assert.match(tabText(pane), /2$/, 'the backend agrees')
  await situation(pane, 'waiting')
  assert.deepEqual(order(pane), [1, 2])
  await situation(pane, 'all')
  await click(bar(pane, 'all'))
  assert.equal(count(pane), '2 of 4 chosen')
  api.checked(1, 'holds')
  await env.tick()
  assert.match(tabText(pane), /3$/)
})

test('a Decision already being checked has no checkbox, says why, and Mark all leaves it out', async () => {
  const { api, pane } = await openDecisions(range(3))
  await ask(pane, [2])
  await click(bar(pane, 'check'))
  assert.deepEqual(offered(pane), [1, 3])
  assert.match(line(pane, 2), /^Check asked/)
  await click(bar(pane, 'check-all'))
  await click(bar(pane, 'check-send'))
  assert.deepEqual(items(api)[1], [checkOf(1), checkOf(3)])
  assert.equal(bar(pane, 'check').disabled, true, 'nothing is left to check')
})

test('Mark all and the checkboxes act on the cards shown, and the marked ones a filter hides are named first', async () => {
  for (const [language, shown, one, more] of [
    ['en', 'Mark those shown', 'The filters hide 1 marked Decision that the request includes too: D5.', 'The filters hide 4 marked Decisions that the request includes too: D1–D3, D5.'],
    ['pt-BR', 'Marcar as mostradas', 'Os filtros escondem 1 decisão marcada, que também vai no pedido: D5.', 'Os filtros escondem 4 decisões marcadas, que também vão no pedido: D1–D3, D5.'],
  ]) {
    const { env, api, pane } = await openDecisions([1, 2, 3, 4, 5].map((n) => decision(n, { subject: n < 4 ? 'Low' : 'High' })), { language })
    await press(pane, 1, 'agree')
    await ask(pane, [5], { send: false })
    await click([...pane.querySelectorAll('[data-decisions-subject]')].find((el) => textOf(el).startsWith('Low')))
    assert.deepEqual([textOf(bar(pane, 'check-all')), hidden(pane)], [shown, one])
    assert.equal(bar(pane, 'check-send').getAttribute('aria-describedby').split(' ').includes(pane.querySelector('[data-decisions-hidden]').id), true)
    await click(bar(pane, 'check-all'))
    assert.deepEqual([marked(pane), hidden(pane)], [[1, 2, 3], one])
    await clearFilters(pane)
    assert.deepEqual([marked(pane), hidden(pane)], [[1, 2, 3, 5], ''])
    await search(pane, 'Question 4')
    assert.deepEqual([marked(pane), hidden(pane)], [[], more])
    await click(bar(pane, 'check-send'))
    assert.deepEqual(items(api), [[1, 2, 3, 5].map((n) => checkOf(n))])
    assert.deepEqual(order(pane), [4], 'the filter stays')
    await again(env)
  }
})

test('each Decision that moved on meanwhile is skipped, and the pane says which and why', async () => {
  for (const [language, said] of [
    ['en', [/D1 changed before the check was asked, so none was asked for it\. Look at it again\./, /D2 was already answered, so no check was asked for it\./, /D3 was withdrawn, so no check was asked for it\./, /D4 is already being checked\./]],
    ['pt-BR', [/D1 mudou antes do pedido, então a conferência dela não foi pedida\. Veja de novo\./, /D2 já estava respondida, então a conferência dela não foi pedida\./, /D3 foi retirada, então a conferência dela não foi pedida\./, /D4 já está sendo conferida\./]],
  ]) {
    for (const seenByPoll of [false, true]) {
      const { env, api, pane } = await openDecisions(range(6), { language })
      await ask(pane, [1, 2, 3, 4, 5], { send: false })
      const move = () => {
        api.onSend = null
        api.revise(1)
        api.patch(2, { status: 'answered', answer: { choice: 'B', followed_recommendation: false, note: null } })
        api.withdraw(3)
        api.patch(4, { check: { rev: 1, seq: 9, asked_at: 1_800_000_400, result: null, note: null, checked_at: null, lead_read: false } })
      }
      if (seenByPoll) {
        move()
        await env.tick()
        assert.deepEqual([marked(pane), offered(pane)], [[5], [1, 5, 6]])
      } else {
        api.onSend = move
        await click(bar(pane, 'check-send'))
        assert.deepEqual(items(api), [[1, 2, 3, 4, 5].map((n) => checkOf(n))])
      }
      for (const text of said) assert.match(status(pane), text)
      if (seenByPoll) {
        await click(bar(pane, 'check-send'))
        assert.deepEqual(items(api), [[checkOf(5)]])
      }
      assert.notEqual(line(pane, 5), '')
      await again(env)
    }
  }
})

test('every skipped Decision is named, however many share a reason', async () => {
  for (const [language, said] of [
    ['en', 'D1–D3, D5, D7, D9 changed before the check was asked'],
    ['pt-BR', 'D1–D3, D5, D7, D9 mudaram antes do pedido'],
  ]) {
    for (const seenByPoll of [false, true]) {
      const { env, api, pane } = await openDecisions(range(10), { language })
      await ask(pane, range(10).map((d) => d.n), { send: false })
      const move = () => {
        api.onSend = null
        for (const n of [1, 2, 3, 5, 7, 9]) api.revise(n)
      }
      if (seenByPoll) {
        move()
        await env.tick()
      } else {
        api.onSend = move
        await click(bar(pane, 'check-send'))
      }
      assert.ok(status(pane).replaceAll('\u2060', '').includes(said), status(pane))
      await again(env)
    }
  }
})

test('a request that records nothing tells the Lead nothing', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await ask(pane, [1], { send: false })
  api.onSend = () => { api.onSend = null; api.withdraw(1) }
  await click(bar(pane, 'check-send'))
  assert.deepEqual([env.fake.submits, has(pane, 'check')], [[], true])
  assert.match(status(pane), /D1 was withdrawn/)
})

// == Lost responses ===============================================================================

test('a lost response: the marks are locked, survive a reload, go out again with the same key and are recorded once', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  await press(pane, 3, 'agree')
  api.loseNext = true
  await ask(pane, [1, 2])
  assert.match(status(pane), /did not confirm your request.*records nothing twice/)
  assert.deepEqual([textOf(bar(pane, 'check-send')), env.fake.submits], ['Try again', []])
  assert.deepEqual([marked(pane), boxes(pane).map((el) => el.disabled), bar(pane, 'check-all').disabled], [[1, 2], [true, true, true], true])
  await env.tick()
  assert.deepEqual(marked(pane), [1, 2], 'also once the list says that they are being checked')
  const next = await reopen(env)
  assert.deepEqual([marked(next.pane), textOf(bar(next.pane, 'check-send'))], [[1, 2], 'Try again'])
  await click(bar(next.pane, 'check-send'))
  assert.deepEqual(api.sends[1], api.sends[0])
  assert.equal(env.backend.swarm('sw1').posts.filter((post) => post.text === '[check]').length, 1)
  assert.equal(env.fake.submits.length, 1)
  assert.match(env.fake.submits[0].text, /D1, D2\./)
  assert.deepEqual([has(next.pane, 'check'), count(next.pane)], [true, '1 of 3 chosen'], 'the staged answer is still there')
})

test('Cancel on an unconfirmed request drops only the retry: the next poll shows what was recorded', async () => {
  for (const arrived of [true, false]) {
    const { env, api, pane } = await openDecisions(range(2))
    if (arrived) api.loseNext = true
    else lose(api)
    await ask(pane, [1])
    await click(bar(pane, 'check-cancel'))
    await env.tick()
    assert.deepEqual([line(pane, 1) !== '', /did not confirm/.test(status(pane)), api.sends.length], [arrived, false, 1])
    const next = await reopen(env)
    assert.deepEqual([has(next.pane, 'check'), line(next.pane, 1) !== ''], [true, arrived])
    await again(next.env)
  }
})

test('the retry after another pane asked for its own check records nothing twice and says which is already checked', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  lose(api)
  await ask(pane, [1, 2])
  const { storage } = env.ctx
  const other = await reopen(env, { storage: false })
  await ask(other.pane, [2, 3])
  other.env.ctx.storage = storage
  const back = await reopen(other.env)
  assert.equal(textOf(bar(back.pane, 'check-send')), 'Try again')
  await click(bar(back.pane, 'check-send'))
  assert.deepEqual(api.sends[2], api.sends[0])
  assert.match(status(back.pane), /D2 is already being checked\./)
  assert.match(env.fake.submits.at(-1).text, /still hold: D1, D2, D3\./, 'the message names every check the Lead has not read')
})

test('the retry of a request the Lead already ended or read tells nobody again', async () => {
  for (const [end, submits] of [[(api) => api.checked(1, 'holds'), 0], [(api) => api.leadReads(), 0], [() => {}, 1]]) {
    const { env, api, pane } = await openDecisions(range(1))
    api.loseNext = true
    await ask(pane, [1])
    end(api)
    await click(bar(pane, 'check-send'))
    assert.deepEqual([env.fake.submits.length, has(pane, 'check')], [submits, true])
    await again(env)
  }
})

test('after a repeat, the Lead is told only from a list read after it', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.loseNext = true
  await ask(pane, [1])
  await env.tick()
  api.leadReads()
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    if (opts?.method !== 'POST' && path.includes('/decisions')) throw lostAnswer()
    return handle(path, opts)
  }
  await click(bar(pane, 'check-send'))
  assert.deepEqual(env.fake.submits, [])
})

test('the check and the answers never wait for, change or repeat each other', async () => {
  const { api, pane } = await openDecisions(range(3))
  await press(pane, 1, 'agree')
  api.loseNext = true
  await click(bar(pane, 'send'))
  api.loseNext = true
  await ask(pane, [2])
  const news = status(pane)
  assert.match(news, /did not confirm the last Send.*did not confirm your request/)
  await click(bar(pane, 'check-send'))
  assert.equal(textOf(bar(pane, 'send')), 'Try again', 'the answers still wait for their own')
  await click(bar(pane, 'send'))
  const [answers, asked, askedAgain, answersAgain] = api.sends
  assert.deepEqual([askedAgain, answersAgain], [asked, answers])
  assert.notEqual(asked.batch, answers.batch)
})

test('a double click sends one request, and nothing can change while it is on its way', async () => {
  const { api, pane } = await openDecisions(range(2))
  await ask(pane, [1], { send: false })
  api.holdNext = true
  const button = bar(pane, 'check-send')
  await act(async () => {
    for (let i = 0; i < 2; i += 1) button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    boxes(pane)[1].click()
  })
  await settle()
  assert.equal(api.sends.length, 1)
  assert.deepEqual(marked(pane), [1], 'a mark in the same instant is too late')
  assert.match(status(pane), /Sending your request/)
  assert.deepEqual([...boxes(pane), bar(pane, 'check-all'), bar(pane, 'check-cancel'), bar(pane, 'check-send')].map((el) => el.disabled), [true, true, true, true, true])
  await act(async () => api.release())
  await settle()
  assert.match(line(pane, 1), /^Check asked/)
})

test('an older backend and a Swarm closed meanwhile say that nothing was sent', async () => {
  for (const [language, said] of [['en', /Nothing was sent: the running Hermes dashboard is older than this pane and cannot ask for a check\. Your marks are kept\. Restart the dashboard, then send again\./], ['pt-BR', /Nada foi enviado: o dashboard do Hermes em execução é mais antigo que este painel e não sabe pedir uma conferência\. Suas marcas estão guardadas\. Reinicie o dashboard e envie de novo\./]]) {
    const { env, api, pane } = await openDecisions(range(2), { language })
    await ask(pane, [1], { send: false })
    for (const code of [400, 404, 405]) {
      api.refuse = [code, 'refused']
      await click(bar(pane, 'check-send'))
      assert.match(status(pane), said, String(code))
      assert.deepEqual([marked(pane), boxes(pane)[1].disabled], [[1], false])
    }
    assert.equal(new Set(api.sends.map((body) => body.batch)).size, 3, 'a refused request is over')
    await again(env)
  }
  const { env, api, pane } = await openDecisions(range(2))
  await ask(pane, [1], { send: false })
  api.onSend = () => { env.backend.swarm('sw1').state = 'closed'; env.backend.swarm('sw1').rev += 1 }
  await click(bar(pane, 'check-send'))
  await env.tick()
  assert.deepEqual([offered(pane), has(pane, 'check-send'), env.fake.submits], [[], false, []])
})

test('a Swarm that closes with the selection on or a request unconfirmed leaves nothing to press', async () => {
  for (const unconfirmed of [false, true]) {
    const { env, api, pane } = await openDecisions(range(50))
    if (unconfirmed) api.loseNext = true
    await click(bar(pane, 'check'))
    await click(bar(pane, 'check-all'))
    if (unconfirmed) await click(bar(pane, 'check-send'))
    for (const d of api.items) Object.assign(d, { status: 'withdrawn', withdrawn_at: 1_800_000_900, withdraw_reason: 'Swarm closed' })
    Object.assign(env.backend.swarm('sw1'), { state: 'closed' })
    env.backend.swarm('sw1').rev += 1
    await env.tick()
    assert.deepEqual([offered(pane), has(pane, 'check-send'), has(pane, 'check'), /confirm/.test(status(pane))], [[], false, false, false])
    const next = await reopen(env)
    assert.equal(has(next.pane, 'check-send'), false, 'nor after a reload')
    await again(next.env)
  }
})

// == The results ==================================================================================

test('still holds: the card says when and the sentence, and the marked answer stays', async () => {
  const sentence = 'Same code @impl-1 #1\n<b>bold</b> {time} '.padEnd(200, 'x')
  for (const [language, said] of [['en', /^Checked .+: still holds\. /], ['pt-BR', /^Conferida .+: ainda vale\. /]]) {
    const { env, api, pane } = await openDecisions(range(2), { language })
    await press(pane, 1, 'agree')
    await ask(pane, [1, 2])
    api.checked(1, 'holds', sentence)
    api.checked(2, 'holds', sentence)
    await env.tick()
    for (const n of [1, 2]) {
      assert.match(line(pane, n), said)
      assert.equal(card(pane, n).querySelector('[data-decision-check]').textContent.includes(sentence), true, 'shown as text, whole')
      assert.equal(card(pane, n).querySelectorAll('b').length, 0)
    }
    assert.equal(card(pane, 1).getAttribute('data-staged'), 'A')
    await click(bar(pane, 'send'))
    assert.deepEqual(items(api).at(-1), [{ n: 1, rev: 1, choice: 'A' }])
    api.revise(2)
    await env.tick()
    assert.equal(line(pane, 2), '', 'a later revision does not keep it')
    await again(env)
  }
})

test('the day of a check: today by its hour, another day by its date', async () => {
  const now = Math.floor(Date.now() / 1000)
  const check = { rev: 1, seq: 2, asked_at: now, result: 'holds', note: 'Same.', checked_at: now, lead_read: true }
  for (const [language, today] of [['en', /^Checked today, \d+:\d+ [AP]M: still holds\. Same\.$/], ['pt-BR', /^Conferida hoje, \d+:\d+: ainda vale\. Same\.$/]]) {
    const { env, pane } = await openDecisions([decision(1, { check }), decision(2, { check: { ...check, checked_at: 1_700_000_000 } })], { language })
    env.setNow?.(now * 1000)
    assert.match(line(pane, 1), today)
    assert.match(line(pane, 2), /1[45]\/11\/(20)?23|11\/1[45]\/23/)
    assert.doesNotMatch(line(pane, 2), /today|hoje/)
    await again(env)
  }
})

test('changed: the new text with the sentence, and the answer marked on the old one is dropped', async () => {
  for (const [language, said] of [['en', /^Checked .+: changed\. There are two now\.$/], ['pt-BR', /^Conferida .+: mudou\. There are two now\.$/]]) {
    const { env, api, pane } = await openDecisions(range(1), { language })
    await press(pane, 1, 'agree')
    await ask(pane, [1])
    api.checked(1, 'changed', 'There are two now.', { summary: 'Two scripts read it.' })
    await env.tick()
    assert.match(line(pane, 1), said)
    assert.match(cardText(pane, 1), /Two scripts read it\./)
    assert.equal(card(pane, 1).getAttribute('data-staged'), null)
    await again(env)
  }
})

test('no longer holds: the Withdrawn group says that a check found it, and an ordinary withdrawal does not', async () => {
  for (const [language, said] of [['en', /^Checked .+: no longer holds\.$/], ['pt-BR', /^Conferida .+: não vale mais\.$/]]) {
    const { env, api, pane } = await openDecisions(range(3), { language })
    await ask(pane, [1, 2])
    api.checked(1, 'withdrawn', 'Issue 12 removed it.')
    api.withdraw(2, 'settled')
    delete api.items[1].check
    await env.tick()
    await click(pane.querySelector('[data-decisions-group="withdrawn"] > button'))
    assert.match(line(pane, 1), said)
    assert.match(cardText(pane, 1), /Issue 12 removed it\./)
    assert.equal(line(pane, 2), '')
    await again(env)
  }
})

test('an ordinary revision ends the check: the card says that it was updated and claims no result', async () => {
  for (const [language, said] of [['en', 'Updated after you asked for a check'], ['pt-BR', 'Atualizada depois do seu pedido de conferência']]) {
    const { env, api, pane } = await openDecisions(range(1), { language })
    await ask(pane, [1])
    api.revise(1)
    await env.tick()
    assert.equal(line(pane, 1), said)
    await click(bar(pane, 'check'))
    assert.deepEqual(offered(pane), [1], 'it can be checked again')
    await again(env)
  }
})

// == The message to the Lead ======================================================================

test('the message: not delivered, sent again, then read; its line leaves with its time', async () => {
  const { env, api, pane } = await openDecisions(range(3), { leadChat: false })
  env.fake.onOpenSession = () => new Promise(() => {})
  await ask(pane, [1])
  assert.match(status(pane), /Opening the Lead chat/)
  await env.advance(30_000)
  assert.match(status(pane), /The Lead reads it on its next turn\. Open the Lead chat/)
  env.fake.composerSessions.add(LEAD)
  await click(tellAgain(pane))
  assert.match(status(pane), /handed to the Lead chat\. The Lead has not read it yet\./)
  await click(tellAgain(pane))
  assert.match(status(pane), /handed to the Lead chat 2 times/)
  await ask(pane, [2])
  assert.match(env.fake.submits.at(-1).text, /D1, D2\./, 'a new message names every check the Lead has not read')
  api.leadReads()
  await env.tick()
  assert.match(status(pane), /You asked for a check of D1, D2\. The Lead read it\./)
  assert.equal(tellAgain(pane), null)
  assert.match(line(pane, 1), /^Check asked .+\. The Lead read it\.$/)
  await env.advance(11_000)
  assert.equal(status(pane), '')
})

test('fifty at once: the message and the notice stay short, and the answers keep their own message', async () => {
  const { env, api, pane } = await openDecisions(range(50))
  await press(pane, 50, 'agree')
  await click(bar(pane, 'check'))
  await click(bar(pane, 'check-all'))
  await click(bar(pane, 'check-send'))
  assert.equal(api.sends[0].items.length, 50)
  assert.match(env.fake.submits[0].text, /D1, D2, D3, D4, D5, D6, D7, D8, D9, D10 \(\+40 more\)\./)
  assert.match(status(pane), /You asked for a check of D1, D2, D3, D4 \+46\./)
  assert.equal(/\d/.test(tabText(pane)), false, 'nothing waits for the operator')
  await click(bar(pane, 'send'))
  assert.match(env.fake.submits[1].text, /I answered 1 decision: D50/)
  assert.match(status(pane), /1 answer saved: D50.*You asked for a check of D1, D2, D3, D4 \+45\./)
  assert.equal(pane.querySelectorAll('[data-decisions-tell]').length, 2)
})

// == Keyboard, storage and other panes ============================================================

test('the keyboard focus follows: into the selection, back to the button on Cancel, to the notice after sending', async () => {
  const { pane } = await openDecisions(range(2))
  bar(pane, 'check').focus()
  await click(bar(pane, 'check'))
  assert.equal(focusedBar(), 'check-all')
  bar(pane, 'check-all').focus()
  await click(bar(pane, 'check-all'))
  assert.equal(focusedBar(), 'check-send', 'Mark all is disabled now')
  bar(pane, 'check-cancel').focus()
  await click(bar(pane, 'check-cancel'))
  assert.equal(focusedBar(), 'check')
  await ask(pane, [1], { send: false })
  bar(pane, 'check-send').focus()
  await click(bar(pane, 'check-send'))
  assert.equal(document.activeElement?.hasAttribute('data-decisions-status'), true)
  await click(bar(pane, 'check'))
  assert.equal(boxes(pane)[0].closest('label') !== null, true, 'the title marks the card too')
  assert.equal(boxes(pane)[0].getAttribute('aria-label'), 'D2 Question 2')
})

test('the selection survives a poll and another tab, and stays with its own Swarm', async () => {
  const env = await setup({
    language: 'en',
    swarms: ['Ship', 'Dock'].map((title, i) => ({ id: `sw${i + 1}`, title, members: [member('coordinator', { role: 'coordinator' })], posts: [{ text: 'hi' }] })),
  })
  env.fake.composerSessions = new Set([LEAD])
  serveDecisions(env.backend, 'sw1', range(2))
  const dock = serveDecisions(env.backend, 'sw2', range(2))
  const pane = await openPane(env)
  const show = async (title) => {
    await click(button(pane, title))
    await env.tick()
    await click(pane.querySelector('[data-tab="decisions"]'))
  }
  await show(/Ship/)
  await ask(pane, [2], { send: false })
  await env.tick()
  await click(pane.querySelector('[data-tab="overview"]'))
  await click(pane.querySelector('[data-tab="decisions"]'))
  assert.deepEqual(marked(pane), [2])
  await click(button(pane, /Swarms/))
  await show(/Dock/)
  assert.deepEqual([offered(pane), has(pane, 'check')], [[], true])
  await ask(pane, [1])
  assert.deepEqual(items(dock), [[checkOf(1)]])
  await click(button(pane, /Swarms/))
  await show(/Ship/)
  assert.deepEqual([marked(pane), line(pane, 1)], [[2], ''])
})

test('a pane that never asked for a check stores and sends what it did before', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  let stored = null
  env.ctx.storage.set = (key, value) => { if (key.startsWith('decisions.')) stored = JSON.stringify(value) }
  await press(pane, 1, 'agree')
  assert.equal(stored, '{"picks":{"1":{"rev":1,"choice":"A","note":""}},"forms":{},"pending":null,"sent":null}')
  await click(bar(pane, 'send'))
  assert.equal(JSON.stringify(api.sends[0].items), '[{"n":1,"rev":1,"choice":"A"}]')
})

test('every new text exists in both languages', () => {
  const keys = (language) => Object.keys(MESSAGES[language]).filter((key) => key.startsWith('decisions.check')).sort()
  assert.equal(keys('en').length > 15, true)
  assert.deepEqual(keys('pt-BR'), keys('en'))
})
