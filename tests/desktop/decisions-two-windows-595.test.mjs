// The same Swarm open in two Desktop windows that share one storage. Only what the operator does to the answers,
// forms and requests of a window stores them: its view, its timers, its list and a late response never do that
// over what the other window stored. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, makeCtx, select, settle, textOf, type, unmount } from './harness.mjs'
import { decision, lostAnswer, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const press = (pane, n, name) => click(card(pane, n).querySelector(`[data-decision-control="${name}"]`))
const mark = (pane, n, value) => click(card(pane, n).querySelector(`input[value="${value}"]`))
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const push = (pane, name) => click(bar(pane, name))
const filter = (pane, name) => pane.querySelector(`[data-decisions-filter="${name}"]`)
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const noteOf = (pane, n) => card(pane, n)?.querySelector('textarea')?.value ?? null
const order = (pane) => [...pane.querySelectorAll('[data-decisions-open-list] > [data-decision]')].map((el) => Number(el.getAttribute('data-decision')))
const subject = (pane, name) => [...pane.querySelectorAll('[data-decisions-subject]')].find((el) => textOf(el).replace(/ \d+$/, '') === name)
const pick = async (pane, name, value) => { await select(filter(pane, name), value); await settle() }
const search = (pane, text) => type(filter(pane, 'search'), text)
async function write(pane, n, value) {
  await act(async () => {
    const area = card(pane, n).querySelector('textarea')
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
async function showAll(pane) {
  await click(subject(pane, 'All'))
  await search(pane, '')
  await pick(pane, 'situation', 'all')
  await pick(pane, 'order', 'number')
}
const lose = (api) => { api.onSend = () => { api.onSend = null; throw lostAnswer() } } // it never arrives

const list = () => Array.from({ length: 9 }, (_, i) => decision(i + 1, i > 6 ? { subject: 'Late' } : {}))

/** Another window of this Desktop: a plugin instance of its own on the same backend and storage. */
async function openWindow(env) {
  const next = { ...makeCtx(env.backend), plugin: env.plugin, fake: env.fake, backend: env.backend }
  next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  return { env: next, pane: await showDecisions(next) }
}
/** Two windows, `a` and `b`, opened before either stored anything. */
async function twoWindows(decisions = list(), options) {
  const { env, api, pane } = await openDecisions(decisions, options)
  return { api, a: { env, pane }, b: await openWindow(env) }
}
/** Reload the window `w`; the other one stays open. */
async function reload(w) {
  await unmount(w.pane)
  w.env.unload()
  return openWindow(w.env)
}

// == What the other window holds =================================================================

const HELD = {
  'marks, notes, open forms, a request, a sent answer and a Send that waits': {
    async fill({ env, pane }, api) {
      await env.tick()
      await press(pane, 6, 'agree')
      await push(pane, 'send')
      await press(pane, 4, 'agree')
      lose(api)
      await push(pane, 'send')
      await press(pane, 1, 'agree')
      await press(pane, 5, 'choose')
      await mark(pane, 5, 'other')
      await write(pane, 5, 'my own words')
      await press(pane, 5, 'decide')
      await press(pane, 2, 'choose')
      await mark(pane, 2, 'other')
      await write(pane, 2, 'half written')
      await press(pane, 3, 'context')
      await write(pane, 3, 'why now?')
    },
    async check({ pane }, api) {
      assert.deepEqual(staged(pane), ['1:A', '4:A', '5:other'])
      assert.deepEqual([noteOf(pane, 2), noteOf(pane, 3), textOf(bar(pane, 'send'))], ['half written', 'why now?', 'Try again'])
      assert.match(status(pane), /1 answer saved: D6\./)
      const lost = api.sends.findLast((body) => body.items[0].n === 4)
      await push(pane, 'send')
      assert.deepEqual(api.sends.at(-1), lost, 'the same batch goes again')
      assert.match(card(pane, 5).textContent, /my own words/)
    },
  },
  'a check that waits': {
    async fill({ env, pane }, api) {
      await env.tick()
      await push(pane, 'check')
      await press(pane, 1, 'check-mark')
      lose(api)
      await push(pane, 'check-send')
    },
    async check({ pane }, api) {
      assert.equal(textOf(bar(pane, 'check-send')), 'Try again')
      const lost = api.sends.at(-1)
      await push(pane, 'check-send')
      assert.deepEqual(api.sends.at(-1), lost, 'the same batch goes again')
    },
  },
}

/** What `b` does by itself, or with its view, after `a` stored all of that. `before` runs before `a` does. */
async function keepsWhatTheOtherHolds(t, cases, options) {
  for (const [name, { before, after }] of Object.entries(cases)) {
    for (const [held, { fill, check }] of Object.entries(HELD)) {
      await t.test(`${name}: ${held}`, async () => {
        const { api, a, b } = await twoWindows(list(), options)
        await before?.(b, api)
        await fill(a, api)
        await after(b, api)
        const again = await reload(a)
        await showAll(again.pane) // the last view of either window is the one a reload finds
        await check(again, api)
      })
      await cleanup()
    }
  }
}

/** An action that stores nothing. */
const lookAtChecks = async ({ pane }) => {
  await push(pane, 'check')
  await push(pane, 'check-cancel')
}
const answer8 = async ({ pane }) => {
  await press(pane, 8, 'agree')
  await push(pane, 'send')
}

test('a search, a filter or an order in one window leaves what the other one stored', async (t) => {
  await keepsWhatTheOtherHolds(t, {
    search: { after: ({ pane }) => search(pane, 'question 7') },
    situation: { after: ({ pane }) => pick(pane, 'situation', 'unmarked') },
    subject: { after: ({ pane }) => click(subject(pane, 'Late')) },
    order: { after: ({ pane }) => pick(pane, 'order', 'newest') },
    'clearing the filters': {
      before: ({ pane }) => search(pane, 'question 7'),
      after: ({ pane }) => search(pane, ''),
    },
  })
})

test('an action that changes nothing to store leaves what the other window stored', async (t) => {
  await keepsWhatTheOtherHolds(t, {
    'the selection for a check, turned on and off': { after: lookAtChecks },
    'the same after a new list changed the window': {
      before: ({ pane }) => press(pane, 7, 'agree'),
      async after(b, api) {
        api.revise(7)
        await b.env.tick()
        await lookAtChecks(b)
      },
    },
  })
})

test('the end of the line about read answers leaves what the other window stored', async (t) => {
  await keepsWhatTheOtherHolds(t, {
    'read line': {
      async before(b, api) {
        await answer8(b)
        api.leadReads()
        await b.env.tick()
        assert.match(status(b.pane), /The Lead read it/)
      },
      async after(b) {
        await b.env.advance(10_000)
        assert.equal(status(b.pane), '')
      },
    },
  })
})

test('the progress of a message to the Lead chat leaves what the other window stored', async (t) => {
  await keepsWhatTheOtherHolds(t, {
    message: {
      async before(b) {
        await answer8(b)
        assert.match(status(b.pane), /Opening the Lead chat/)
      },
      async after(b) {
        await b.env.advance(60_000)
        assert.match(status(b.pane), /on its next turn/)
      },
    },
  }, { leadChat: false })
})

test('a new list that changes one window leaves what the other one stored', async (t) => {
  await keepsWhatTheOtherHolds(t, {
    'the Lead read an answer': {
      before: answer8,
      async after(b, api) {
        api.patch(8, { lead_read: true })
        await b.env.tick()
        assert.match(status(b.pane), /D8\. The Lead read it/)
      },
    },
    'a marked Decision was revised': {
      before: ({ pane }) => press(pane, 7, 'agree'),
      async after(b, api) {
        api.revise(7)
        await b.env.tick()
        assert.deepEqual(staged(b.pane), [])
      },
    },
    'a Decision with an open form was withdrawn': {
      before: ({ pane }) => press(pane, 7, 'choose'),
      async after(b, api) {
        api.withdraw(7)
        await b.env.tick()
        assert.equal(Boolean(card(b.pane, 7)?.querySelector('textarea')), false)
        await b.env.advance(1000) // and nothing later stores the difference
        await search(b.pane, 'question')
      },
    },
  })
})

test('a response that comes late to one window leaves what the other one stored meanwhile', async (t) => {
  const release = async (b, api) => {
    await act(async () => api.release())
    await settle()
  }
  await keepsWhatTheOtherHolds(t, {
    'of a Send': {
      async before(b, api) {
        api.holdNext = true
        await answer8(b)
      },
      after: release,
    },
    'of a request': {
      async before({ pane }, api) {
        await press(pane, 8, 'context')
        await mark(pane, 8, 'today')
        api.holdNext = true
        await press(pane, 8, 'context-send')
      },
      after: release,
    },
    'of a check': {
      async before({ pane }, api) {
        await push(pane, 'check')
        await press(pane, 8, 'check-mark')
        api.holdNext = true
        await push(pane, 'check-send')
      },
      after: release,
    },
  })
})

test('a response that comes after the other window stored something: a repeat has the same batch and records nothing twice', async () => {
  const request = async ({ pane }) => {
    await press(pane, 8, 'context')
    await mark(pane, 8, 'today')
    await press(pane, 8, 'context-send')
  }
  const check = async ({ pane }) => {
    await push(pane, 'check')
    await press(pane, 8, 'check-mark')
    await push(pane, 'check-send')
  }
  const retryOf = (name) => (pane) => card(pane, 8)?.querySelector(`[data-decision-control="${name}"]`)
  for (const [tag, start, retry, isSeen] of [
    ['[answer]', answer8, (pane) => bar(pane, 'send'), true],
    ['[context]', request, retryOf('context-send'), true],
    // A window that opens during the wait shows only the locked selection, so this one was open before.
    ['[check]', check, null, false],
  ]) {
    const { env, api, pane } = await openDecisions(list())
    const b = { env, pane }
    const early = isSeen ? null : await openWindow(env)
    api.holdNext = true
    await start(b)
    const a = early ?? await openWindow(env)
    await press(a.pane, 1, 'agree')
    await act(async () => api.release())
    await settle()
    const again = await reload(b)
    assert.equal(staged(again.pane).includes('1:A'), true, `${tag}: the mark of the other window stays`)
    if (retry) {
      assert.equal(textOf(retry(again.pane)), tag === '[context]' ? 'Try again: D8' : 'Try again', tag)
      await click(retry(again.pane))
      assert.deepEqual([api.sends.length, api.sends[1]], [2, api.sends[0]], `${tag}: the same batch`)
      assert.equal(retry(again.pane) === null || !textOf(retry(again.pane)).startsWith('Try again'), true, `${tag}: and it is settled`)
      assert.deepEqual(staged((await reload(again)).pane), ['1:A'], tag)
    } else assert.deepEqual([api.sends.length, bar(again.pane, 'check-send') === null], [1, true], `${tag}: nothing to repeat`)
    assert.equal(env.backend.swarm('sw1').posts.filter((post) => post.text === tag).length, 1, `${tag}: recorded once`)
    await cleanup()
    env.unload()
  }
})

// == What the window itself stores ===============================================================

const viewOf = (pane) => [order(pane), filter(pane, 'order').value, filter(pane, 'situation').value, filter(pane, 'search').value]
const WHOLE = [[1, 2, 3, 4, 5, 6, 7, 8, 9], 'number', 'all', '']

test('search, filter and order survive a reload, also when the other window marks an answer, and so does clearing them', async () => {
  const { a, b } = await twoWindows()
  await pick(b.pane, 'order', 'newest')
  await search(b.pane, 'question')
  await click(subject(b.pane, 'Late'))
  await press(a.pane, 1, 'agree')
  let again = await reload(b)
  assert.deepEqual(viewOf(again.pane), [[9, 8], 'newest', 'all', 'question'])
  await showAll(again.pane)
  again = await reload(again)
  assert.deepEqual([viewOf(again.pane), staged(again.pane)], [WHOLE, ['1:A']])
})

test('what the operator marks is stored, also in the window that did not see the marks of the other one', async () => {
  const { a, b } = await twoWindows()
  await press(a.pane, 1, 'agree')
  await search(b.pane, 'question')
  await press(b.pane, 7, 'agree')
  assert.deepEqual(staged((await reload(b)).pane), ['7:A'], 'the last write wins')
})

/** The storage of the Desktop with `desk` in it, as the version before stored it for the Swarm of `env`. */
async function storeAsBefore({ env, pane }, desk) {
  const { storage } = env.ctx
  let key = null
  const { set } = storage
  storage.set = (name, value) => {
    if (name.startsWith('decisions.')) key = name
    set(name, value)
  }
  await press(pane, 1, 'agree')
  storage.set = set
  storage.set(key, desk)
}
const BEFORE = {
  picks: { 1: { rev: 1, choice: 'A', note: '' }, 4: { rev: 1, choice: 'B', note: '' } },
  forms: { 2: { rev: 1, choice: 'other', note: 'half written' } },
  pending: { batch: '00000000-0000-4000-8000-000000000001', items: [{ n: 4, rev: 1, choice: 'B' }], lead: 'lead-session' },
  sent: [{ n: 6, rev: 1, choice: 'A' }],
  asks: { 3: { rev: 1, wants: ['today'], note: 'why now?', pending: null } },
  view: { order: 'newest', situation: 'all', search: 'question', subjects: [] },
}
const answered6 = () => list().map((d) => (d.n === 6 ? { ...d, status: 'answered', answer: { choice: 'A', followed_recommendation: true, note: null }, answer_seq: 1, answered_at: 1_800_000_300 } : d))

test('what the version before stored is read whole, its view included, and stays after the next mark', async () => {
  const opened = await openDecisions(answered6())
  await storeAsBefore(opened, BEFORE)
  let w = await reload(opened)
  const NEWEST = [[9, 8, 7, 5, 4, 3, 2, 1], 'newest', 'all', 'question']
  for (const [when, marks] of [['at once', ['4:B', '1:A']], ['after a mark', ['7:A', '4:B', '1:A']]]) {
    assert.deepEqual([viewOf(w.pane), staged(w.pane)], [NEWEST, marks], when)
    assert.deepEqual([noteOf(w.pane, 2), noteOf(w.pane, 3), textOf(bar(w.pane, 'send'))], ['half written', 'why now?', 'Try again'], when)
    assert.match(status(w.pane), /1 answer saved: D6\./, when)
    if (when === 'at once') await press(w.pane, 7, 'agree')
    w = await reload(w)
  }
})

test('a view that the version before stored does not come back once it is cleared', async () => {
  const opened = await openDecisions(list())
  await storeAsBefore(opened, BEFORE)
  let w = await reload(opened)
  await search(w.pane, '')
  await pick(w.pane, 'order', 'number')
  w = await reload(w)
  assert.deepEqual([viewOf(w.pane), staged(w.pane)], [WHOLE, ['1:A', '4:B']])
})

test('a search over what the version before stored leaves the marks the other window made since', async () => {
  const opened = await openDecisions(list())
  await storeAsBefore(opened, BEFORE)
  const b = await openWindow(opened.env)
  const a = await openWindow(opened.env)
  await press(a.pane, 7, 'agree')
  await search(b.pane, 'question 9')
  await click(button(b.pane, 'Clear filters'))
  await lookAtChecks(b)
  assert.deepEqual(staged((await reload(a)).pane).sort(), ['1:A', '4:B', '7:A'])
})
