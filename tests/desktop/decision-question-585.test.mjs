// A question about a Decision: one more wish of the request for context. It needs a text, leaves the card open
// until the Lead revises it, and can take over the text that was already written under Other.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, cleanup, click, makeCtx, select, settle, textOf } from './harness.mjs'
import { decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const cardText = (pane, n) => textOf(card(pane, n))
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const has = (pane, n, name) => control(pane, n, name) !== null
const press = (pane, n, name) => click(control(pane, n, name))
const input = (pane, n, value) => card(pane, n).querySelector(`input[value="${value}"]`)
const marked = (pane, n) => [...card(pane, n).querySelectorAll('input:checked')].map((el) => el.value)
const noteOf = (pane, n) => card(pane, n)?.querySelector('textarea')?.value ?? null
const noteLabel = (pane, n) => textOf(card(pane, n).querySelector('textarea').closest('label').querySelector('span'))
const state = (pane, n) => textOf(control(pane, n, 'context-state'))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const count = (pane) => textOf(pane.querySelector('[data-decisions-count]'))
const tabText = (pane) => textOf(pane.querySelector('[data-tab="decisions"]'))
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const items = (api) => api.sends.map((body) => body.items)
const texts = (env) => env.fake.submits.map((s) => s.text)
const focused = () => (document.activeElement?.tagName === 'TEXTAREA' ? 'text' : (document.activeElement?.getAttribute('data-decision-control') ?? null))
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
/** Ask `note` about Decision `n` through Ask for context, with the wishes `also`. */
async function question(pane, n, note, also = []) {
  await press(pane, n, 'context')
  if (!marked(pane, n).includes('question')) await click(input(pane, n, 'question'))
  for (const wish of also) await click(input(pane, n, wish))
  await write(pane, n, note)
  await press(pane, n, 'context-send')
}
/** Open the Choose form of Decision `n`, mark Other and write `note`. */
async function other(pane, n, note, opener = 'choose') {
  await press(pane, n, opener)
  await click(input(pane, n, 'other'))
  await write(pane, n, note)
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

// == The form of a request ======================================================================

test('the question is the first wish; it asks for a text, takes the focus there, and the form says that the card stays open', async () => {
  for (const [language, wish, stays, optional, label, needed] of [
    ['en', 'I have a question', 'The Decision stays open, and the Lead answers on this card.', 'In your own words (optional)', 'Your question', 'Write your question first.'],
    ['pt-BR', 'Tenho uma dúvida', 'A decisão continua aberta, e o Lead responde neste cartão.', 'Com suas palavras (opcional)', 'Sua dúvida', 'Escreva sua dúvida primeiro.'],
  ]) {
    const { env, api, pane } = await openDecisions(range(1), { language })
    await press(pane, 1, 'context')
    assert.equal(cardText(pane, 1).includes(stays), true, cardText(pane, 1))
    const wishes = [...card(pane, 1).querySelectorAll('[data-decision-control="wish"]')]
    assert.deepEqual(wishes.map((el) => el.value), ['question', 'explain', 'today', 'compare', 'video'])
    assert.equal(textOf(wishes[0].closest('label')), wish)
    assert.deepEqual([noteLabel(pane, 1), focused()], [optional, 'wish'])

    await click(input(pane, 1, 'question'))
    assert.deepEqual([noteLabel(pane, 1), focused(), cardText(pane, 1).includes(needed)], [label, 'text', true])
    await click(input(pane, 1, 'today'))
    const send = () => control(pane, 1, 'context-send')
    assert.equal(send().disabled, true, 'another wish does not replace the text')
    for (const [note, disabled] of [[' \n ', true], ['?', false], ['x'.repeat(4000), false], ['', true]]) {
      await write(pane, 1, note)
      assert.deepEqual([send().disabled, cardText(pane, 1).includes(needed)], [disabled, disabled], JSON.stringify(note))
    }
    await click(input(pane, 1, 'question'))
    assert.deepEqual([send().disabled, noteLabel(pane, 1), marked(pane, 1)], [false, optional, ['today']])
    assert.deepEqual(api.sends, [])
    await cleanup()
    env.unload()
  }
})

test('a question leaves the card open and says so with its text, also after a reload and in another pane', async () => {
  for (const [language, asked, first, more] of [
    ['en', 'You asked a question', /^I have a question about D1 before I decide\. Answer by revising D1, with the answer first in summary; .*swarm_admin\(action="status"\)\.$/, /D2 before I decide, and I also need a picture of how it is today, a video that shows it\. Answer/],
    ['pt-BR', 'Você enviou uma dúvida', /^Tenho uma dúvida sobre a D1 antes de decidir\. Responda revisando a D1, com a resposta primeiro em summary; .*swarm_admin\(action="status"\)\.$/, /D2 antes de decidir, e também preciso de uma imagem de como é hoje, um vídeo mostrando\. Responda/],
  ]) {
    const { env, api, pane } = await openDecisions(range(3), { language })
    await question(pane, 1, ' What does @impl-1\nlose? ')
    await question(pane, 2, 'why?', ['video', 'today'])
    assert.deepEqual(items(api), [
      [{ n: 1, rev: 1, choice: 'context', wants: ['question'], note: 'What does @impl-1\nlose?' }],
      [{ n: 2, rev: 1, choice: 'context', wants: ['question', 'today', 'video'], note: 'why?' }],
    ])
    assert.equal(focused(), 'context-state')
    assert.match(texts(env)[0], first)
    assert.match(texts(env)[1], more)
    assert.doesNotMatch(texts(env).join(), /impl-1|why\?/)
    const check = (at) => {
      assert.equal(state(at, 1).startsWith(asked) && state(at, 1).includes('What does @impl-1 lose?'), true, state(at, 1))
      assert.equal(state(at, 2).includes(MESSAGES[language]['decisions.context.wish.today']) && state(at, 2).includes('why?'), true, state(at, 2))
      assert.equal(state(at, 2).includes(MESSAGES[language]['decisions.context.wish.question']), false, 'the title says it already')
      assert.deepEqual([1, 2].map((n) => [has(at, n, 'agree'), has(at, n, 'context')]), [[true, true], [true, true]])
    }
    check(pane)
    const again = await reopen(env)
    check(again.pane)
    const elsewhere = await reopen(again.env, { storage: false })
    check(elsewhere.pane)
    await press(elsewhere.pane, 1, 'agree')
    await click(bar(elsewhere.pane, 'send'))
    assert.deepEqual(items(api).at(-1), [{ n: 1, rev: 1, choice: 'A' }], 'it can still be answered')
    await cleanup()
    env.unload()
  }
})

test('two rounds on one card: each revision answers the question, and the next one starts empty', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  for (const rev of [1, 2]) {
    await question(pane, 1, `Question ${rev}?`)
    assert.deepEqual(items(api).at(-1), [{ n: 1, rev, choice: 'context', wants: ['question'], note: `Question ${rev}?` }])
    assert.match(state(pane, 1), new RegExp(`You asked a question.*Question ${rev}\\?`))
    api.revise(1, { summary: `Answer ${rev}. Pick one.` })
    await env.tick()
    assert.match(cardText(pane, 1), new RegExp(`Updated after your request ?Answer ${rev}\\.`))
    assert.deepEqual([has(pane, 1, 'context-state'), has(pane, 1, 'agree')], [false, true])
    await press(pane, 1, 'context')
    assert.deepEqual([marked(pane, 1), noteOf(pane, 1)], [[], ''])
    await press(pane, 1, 'cancel')
  }
  assert.equal(new Set(api.sends.map(({ batch }) => batch)).size, 2)
})

test('a question that waits keeps its card in the list under every filter that shows it, and leaves the count', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  assert.equal(tabText(pane), 'Decisions 2')
  await question(pane, 1, 'why?')
  assert.equal(tabText(pane), 'Decisions 1')
  const shown = {}
  const situations = [...pane.querySelector('[data-decisions-filter="situation"]').options].map((option) => option.value)
  for (const value of situations) {
    await select(pane.querySelector('[data-decisions-filter="situation"]'), value)
    await settle()
    shown[value] = card(pane, 1) !== null
  }
  assert.deepEqual(shown, { all: true, unmarked: true, marked: false, updated: false, waiting: true })
  api.revise(1)
  await env.tick()
  assert.equal(tabText(pane), 'Decisions 2')
})

test('a lost response: the question goes out again with the same key and is recorded once', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.loseNext = true
  await question(pane, 1, 'why?')
  assert.match(state(pane, 1), /did not confirm your request/)
  const next = await reopen(env)
  assert.deepEqual([marked(next.pane, 1), noteOf(next.pane, 1), textOf(control(next.pane, 1, 'context-send'))], [['question'], 'why?', 'Try again: D1'])
  await press(next.pane, 1, 'context-send')
  assert.deepEqual(api.sends[1], api.sends[0])
  assert.equal(env.backend.swarm('sw1').posts.filter((post) => post.text === '[context]').length, 1)
  assert.match(state(next.pane, 1), /You asked a question.*why\?/)
})

test('a dashboard that does not know questions: the card says so, and nothing leaves in its place', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  api.refuse = [400, 'bad_request']
  await question(pane, 1, 'why?', ['today'])
  assert.match(state(pane, 1), /Nothing was sent: the running Hermes dashboard is older than this pane.*Your text is kept\. Restart/)
  assert.deepEqual([marked(pane, 1), noteOf(pane, 1), api.sends.length, texts(env)], [['question', 'today'], 'why?', 1, []])
})

// == The way out of Other =======================================================================

test('Other offers to ask instead; the text moves, nothing is sent until Send request, and Cancel brings Other back', async () => {
  for (const [language, label] of [['en', 'This is a question: ask without closing'], ['pt-BR', 'É uma dúvida: perguntar sem encerrar']]) {
    const { env, api, pane } = await openDecisions(range(2), { language })
    await press(pane, 1, 'choose')
    assert.equal(has(pane, 1, 'question'), false, 'only Other offers it')
    await click(input(pane, 1, 'other'))
    assert.equal(textOf(control(pane, 1, 'question')), label)
    await write(pane, 1, 'Does it cost more?')
    await press(pane, 1, 'question')
    assert.deepEqual([marked(pane, 1), noteOf(pane, 1), focused(), has(pane, 1, 'decide')], [['question'], 'Does it cost more?', 'text', false])
    await write(pane, 1, 'Does it cost more now?')
    await press(pane, 1, 'cancel')
    assert.deepEqual([marked(pane, 1), noteOf(pane, 1), focused(), has(pane, 1, 'context-send')], [['other'], 'Does it cost more?', 'question', false])
    assert.deepEqual([api.sends, texts(env)], [[], []])

    await press(pane, 1, 'question')
    await press(pane, 1, 'context-send')
    assert.deepEqual(items(api), [[{ n: 1, rev: 1, choice: 'context', wants: ['question'], note: 'Does it cost more?' }]])
    assert.deepEqual([has(pane, 1, 'agree'), has(pane, 1, 'question'), noteOf(pane, 1), staged(pane)], [true, false, null, []])
    assert.equal(state(pane, 1).includes('Does it cost more?'), true)
    await cleanup()
    env.unload()
  }
})

test('the moved text at 0, 1 and 4,000 characters', async () => {
  const { api, pane } = await openDecisions(range(3))
  for (const [n, note] of [[1, ''], [2, '?'], [3, 'x'.repeat(4000)]]) {
    await other(pane, n, note)
    await press(pane, n, 'question')
    assert.deepEqual([noteOf(pane, n), focused(), control(pane, n, 'context-send').disabled], [note, 'text', !note])
    await press(pane, n, 'context-send')
  }
  assert.deepEqual(items(api).map(([{ n, note }]) => [n, note.length]), [[2, 1], [3, 4000]])
})

test('the moved form survives a reload, and Cancel still brings Other back', async () => {
  const { env, pane } = await openDecisions(range(1))
  await other(pane, 1, 'half written')
  assert.equal(pane.querySelectorAll('[data-decisions-open]').length, 1)
  await press(pane, 1, 'question')
  assert.equal(pane.querySelectorAll('[data-decisions-open]').length, 0, 'there is no Decide to press any more, and no mark left out')
  const next = await reopen(env)
  assert.deepEqual([marked(next.pane, 1), noteOf(next.pane, 1)], [['question'], 'half written'])
  await press(next.pane, 1, 'cancel')
  assert.deepEqual([marked(next.pane, 1), noteOf(next.pane, 1)], [['other'], 'half written'])
})

/** Mark A on D1 and B with a note on D2, one Undo step each. */
async function markTwo(pane) {
  await press(pane, 1, 'agree')
  await press(pane, 2, 'choose')
  await click(input(pane, 2, 'B'))
  await write(pane, 2, 'mine')
  await press(pane, 2, 'decide')
}
/** D1 is open again with the question on it, and only D2 is marked, with its note. */
function assertTakenOff(pane) {
  assert.deepEqual([staged(pane), count(pane), textOf(bar(pane, 'send'))], [['2:B'], '1 of 2 chosen', 'Send 1 answer'])
  assert.deepEqual([has(pane, 1, 'agree'), has(pane, 1, 'question'), has(pane, 1, 'context-send')], [true, false, false])
  assert.match(state(pane, 1), /You asked a question.*why\?/)
  assert.match(cardText(pane, 2), /mine/)
}

test('a recorded question takes the marked answer of its card off, and no other, also after a reload', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await markTwo(pane)
  await other(pane, 1, 'why?', 'change')
  await press(pane, 1, 'question')
  assert.equal(count(pane), '1 of 2 chosen')
  assert.match(textOf(pane.querySelector('[data-decisions-open]')), /^D1 is open/, 'it says why one is left out')
  await press(pane, 1, 'context-send')
  assertTakenOff(pane)
  assert.equal(focused(), 'context-state')
  const next = await reopen(env)
  assertTakenOff(next.pane)
  await click(bar(next.pane, 'send'))
  assert.deepEqual(items(api).at(-1), [{ n: 2, rev: 1, choice: 'B', note: 'mine' }])
  assert.equal(has(next.pane, 1, 'agree'), true, 'the card waits for the Lead')
  await press(next.pane, 1, 'choose')
  assert.deepEqual([marked(next.pane, 1), noteOf(next.pane, 1)], [['A'], ''], 'the recommended option, as on any open card')
})

test('Undo does not bring back a mark from before the question', async () => {
  for (const way of ['Other', 'Ask for context']) {
    const { env, pane } = await openDecisions(range(2))
    await click(bar(pane, 'all')) // one step for both cards
    if (way === 'Other') {
      await other(pane, 1, 'why?', 'change')
      await press(pane, 1, 'question')
      await press(pane, 1, 'context-send')
    } else {
      await press(pane, 1, 'change')
      await press(pane, 1, 'clear') // a step that would mark A again
      await question(pane, 1, 'why?')
    }
    assert.deepEqual(staged(pane), ['2:A'], way)
    await click(bar(pane, 'undo'))
    assert.deepEqual([staged(pane), bar(pane, 'undo').disabled], [[], true], `${way}: the one step left is that of D2`)
    assert.match(state(pane, 1), /You asked a question/)
    await cleanup()
    env.unload()
  }
})

test('the mark and its Undo step go also when the list cannot be read after the question', async () => {
  const { env, api, pane } = await openDecisions(range(1))
  await press(pane, 1, 'agree')
  const { handle } = env.backend
  env.backend.handle = (path, opts) => {
    if (api.sends.length && opts?.method !== 'POST') throw new Error('offline')
    return handle(path, opts)
  }
  await other(pane, 1, 'why?', 'change')
  await press(pane, 1, 'question')
  await press(pane, 1, 'context-send')
  assert.deepEqual([staged(pane), bar(pane, 'undo').disabled], [[], true])
  assert.match(state(pane, 1), /You asked a question.*why\?/)
})

test('a mark that Undo puts back while the question is on its way goes too', async () => {
  const { api, pane } = await openDecisions(range(1))
  await press(pane, 1, 'agree')
  await press(pane, 1, 'change')
  await press(pane, 1, 'clear')
  api.holdNext = true
  await question(pane, 1, 'why?')
  await click(bar(pane, 'undo'))
  assert.deepEqual(staged(pane), ['1:A'])
  await act(async () => api.release())
  await settle()
  assert.deepEqual([staged(pane), count(pane)], [[], '0 of 1 chosen'])
  assert.match(state(pane, 1), /You asked a question.*why\?/)
})

test('an unconfirmed question keeps the mark, and its retry takes it off, also after a reload', async () => {
  for (const reload of [false, true]) {
    const { api, ...opened } = await openDecisions(range(2))
    let { env, pane } = opened
    const { fake } = env
    await markTwo(pane)
    await other(pane, 1, 'why?', 'change')
    await press(pane, 1, 'question')
    api.loseNext = true
    await press(pane, 1, 'context-send')
    if (reload) ({ env, pane } = await reopen(env))
    else await env.tick()
    assert.match(state(pane, 1), /did not confirm your request/)
    assert.equal(count(pane), '1 of 2 chosen', 'Send leaves the card out while the form is open')
    await press(pane, 1, 'context-send')
    assertTakenOff(pane)
    assert.equal(fake.submits.length, 1)
    await cleanup()
    env.unload()
  }
})

test('Cancel, a refused question and a request without a question keep the mark', async () => {
  const { api, pane } = await openDecisions(range(2))
  await markTwo(pane)
  const both = (why) => assert.deepEqual([staged(pane), count(pane)], [['1:A', '2:B'], '2 of 2 chosen'], why)
  const open = async () => {
    await other(pane, 1, 'why?', 'change')
    await press(pane, 1, 'question')
  }
  const leave = async () => {
    await press(pane, 1, 'cancel')
    await press(pane, 1, 'cancel')
  }
  await open()
  await leave()
  both('Cancel')
  for (const refusal of [[400, 'bad_request'], [409, 'conflict']]) {
    await open()
    api.refuse = refusal
    await press(pane, 1, 'context-send')
    assert.match(state(pane, 1), /Nothing was sent/)
    api.refuse = null
    await leave()
    both(String(refusal))
  }
  await open()
  await click(input(pane, 1, 'question'))
  await click(input(pane, 1, 'today'))
  await press(pane, 1, 'context-send')
  assert.deepEqual(items(api).at(-1), [{ n: 1, rev: 1, choice: 'context', wants: ['today'], note: 'why?' }])
  both('a request for a picture')
  await click(bar(pane, 'undo'))
  await click(bar(pane, 'undo'))
  assert.deepEqual(staged(pane), [], 'and its Undo step')
})

test('an answer marked after the question is a new choice: it stays, shows the question, and is sent', async () => {
  const { env, api, pane } = await openDecisions(range(2))
  await markTwo(pane)
  await other(pane, 1, 'why?', 'change')
  await press(pane, 1, 'question')
  await press(pane, 1, 'context-send')
  await press(pane, 1, 'agree')
  const both = (at) => {
    assert.deepEqual([staged(at), count(at)], [['1:A', '2:B'], '2 of 2 chosen'])
    assert.match(state(at, 1), /You asked a question.*why\?/)
  }
  both(pane)
  await click(bar(pane, 'undo'))
  assertTakenOff(pane)
  await press(pane, 1, 'agree')
  const next = await reopen(env)
  both(next.pane)
  await click(bar(next.pane, 'send'))
  assert.deepEqual(items(api).at(-1), [{ n: 1, rev: 1, choice: 'A' }, { n: 2, rev: 1, choice: 'B', note: 'mine' }])
})

test('Select all recommended leaves out a card whose question waits, until the Lead answers', async () => {
  const { env, api, pane } = await openDecisions(range(3))
  await question(pane, 2, 'why?')
  await click(bar(pane, 'all'))
  assert.deepEqual([staged(pane), bar(pane, 'all').disabled], [['1:A', '3:A'], true])
  api.revise(2, { summary: 'Because.' })
  await env.tick()
  await click(bar(pane, 'all'))
  assert.deepEqual(staged(pane), ['1:A', '2:A', '3:A'])
})

test('only a question shows on a folded card: another request that waits is as before', async () => {
  const { pane } = await openDecisions(range(1))
  await press(pane, 1, 'context')
  await click(input(pane, 1, 'today'))
  await press(pane, 1, 'context-send')
  await press(pane, 1, 'agree')
  assert.deepEqual([staged(pane), has(pane, 1, 'context-state')], [['1:A'], false])
})

test('the wishes of a request that still waits go along, because the new request replaces it', async () => {
  const { pane, api } = await openDecisions(range(1))
  await press(pane, 1, 'context')
  await click(input(pane, 1, 'today'))
  await press(pane, 1, 'context-send')
  await other(pane, 1, 'why?')
  await press(pane, 1, 'question')
  assert.deepEqual(marked(pane, 1), ['question', 'today'])
  await press(pane, 1, 'context-send')
  assert.deepEqual(items(api)[1][0].wants, ['question', 'today'])
})

test('a revision while the moved form is open: nothing is recorded, the text stays, and it can go out on the new text', async () => {
  for (const seenByPoll of [false, true]) {
    const { env, api, pane } = await openDecisions(range(1))
    await other(pane, 1, 'why?')
    await press(pane, 1, 'question')
    if (seenByPoll) {
      api.revise(1, { summary: 'Clearer now' })
      await env.tick()
    } else {
      api.onSend = () => {
        api.onSend = null
        api.revise(1, { summary: 'Clearer now' })
      }
      await press(pane, 1, 'context-send')
    }
    assert.match(cardText(pane, 1), /Clearer now.*The Lead revised this Decision before your request was sent/)
    assert.doesNotMatch(cardText(pane, 1), /Changed since you picked/)
    assert.deepEqual([marked(pane, 1), noteOf(pane, 1), texts(env)], [['question'], 'why?', []])
    await press(pane, 1, 'cancel')
    assert.deepEqual([marked(pane, 1), noteOf(pane, 1), focused()], [[], 'why?', 'context'], 'the old choice is dropped, as for any open form')
    await click(input(pane, 1, 'other'))
    await press(pane, 1, 'question')
    await press(pane, 1, 'context-send')
    assert.deepEqual(items(api).at(-1), [{ n: 1, rev: 2, choice: 'context', wants: ['question'], note: 'why?' }])
    assert.equal(has(pane, 1, 'agree'), true)
    await cleanup()
    env.unload()
  }
})

test('a Decision that ends while the moved form is open is told about once', async () => {
  for (const seenByPoll of [false, true]) {
    const { env, api, pane } = await openDecisions(range(2))
    await other(pane, 1, 'why?')
    await press(pane, 1, 'question')
    if (seenByPoll) {
      api.withdraw(1)
      await env.tick()
    } else {
      api.onSend = () => {
        api.onSend = null
        api.withdraw(1)
      }
      await press(pane, 1, 'context-send')
    }
    assert.equal(status(pane), 'D1 was withdrawn, so your request for context was not used.')
    await cleanup()
    env.unload()
  }
})

test('a double click on the button opens the form and sends nothing, wherever its second click lands', async () => {
  const fire = async (el, name, detail) => {
    await act(async () => { el.dispatchEvent(new window.MouseEvent(name, { bubbles: true, cancelable: true, button: 0, detail })) })
    await settle()
  }
  const mouse = async (el, detail) => { for (const name of ['mousedown', 'mouseup', 'click']) await fire(el, name, detail) }
  const { api, pane } = await openDecisions(range(1))
  await other(pane, 1, 'why?')
  for (const name of ['context-send', 'cancel', 'wish']) {
    await mouse(control(pane, 1, 'question'), 1)
    await mouse(control(pane, 1, name), 2)
    assert.deepEqual([marked(pane, 1), noteOf(pane, 1), api.sends], [['question'], 'why?', []], name)
    await mouse(control(pane, 1, 'cancel'), 1)
    assert.deepEqual(marked(pane, 1), ['other'])
  }
  await mouse(control(pane, 1, 'question'), 1)
  await mouse(control(pane, 1, 'context-send'), 1)
  assert.equal(api.sends.length, 1, 'a click of its own sends')
})
