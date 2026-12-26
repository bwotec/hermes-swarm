// The Decisions tab. Reading the cards, choosing on them (staging, notes, undo, select all),
// what a reload or a revised Decision does to a choice, and the read-only history. Sending is in
// decisions-send-554.test.mjs. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, cleanup, click, makeCtx, settle, textOf } from './harness.mjs'
import { FIXTURE, decision, openDecisions, showDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const { MESSAGES, TABS } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const control = (pane, n, name) => card(pane, n)?.querySelector(`[data-decision-control="${name}"]`) ?? null
const press = async (pane, n, name) => {
  const el = control(pane, n, name)
  if (!el) throw new Error(`no ${name} on D${n}: ${textOf(card(pane, n))}`)
  await click(el)
}
const bar = (pane, name) => pane.querySelector(`[data-decisions-bar="${name}"]`)
const count = (pane) => textOf(pane.querySelector('[data-decisions-count]'))
const status = (pane) => textOf(pane.querySelector('[data-decisions-status]'))
const stagedOf = (pane, n) => card(pane, n)?.getAttribute('data-staged') ?? null
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const radios = (pane, n) => [...card(pane, n).querySelectorAll('input[type="radio"]')]
async function pick(pane, n, value) {
  await click(radios(pane, n).find((el) => el.value === value))
}
async function write(pane, n, value) {
  const area = card(pane, n).querySelector('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}
const decisionsTab = (pane) => pane.querySelector('[data-tab="decisions"]')
const range = (n) => Array.from({ length: n }, (_, i) => decision(i + 1))

test('Decisions is the third tab, always shown, and counts only open Decisions in both languages', async () => {
  assert.deepEqual(TABS.map(({ id }) => id), ['overview', 'board', 'decisions', 'members', 'graph', 'history'])
  for (const [language, label, one, two] of [
    ['en', 'Decisions', 'Decisions, 1 waiting for you', 'Decisions, 2 waiting for you'],
    ['pt-BR', 'Decisões', 'Decisões, 1 esperando você', 'Decisões, 2 esperando você'],
  ]) {
    const { env, api, pane } = await openDecisions([], { language })
    assert.equal(textOf(decisionsTab(pane)), label, `${language}: no count without an open Decision`)
    assert.equal(decisionsTab(pane).getAttribute('aria-label'), null, `${language}: no count name either`)
    api.add(decision(1))
    await env.tick()
    assert.equal(textOf(decisionsTab(pane)), `${label} 1`)
    assert.equal(decisionsTab(pane).getAttribute('aria-label'), one)
    await click(pane.querySelector('[data-tab="overview"]'))
    api.add(decision(2))
    await env.tick()
    assert.equal(textOf(decisionsTab(pane)), `${label} 2`, `${language}: the count follows the list while another tab is open`)
    assert.equal(decisionsTab(pane).getAttribute('aria-label'), two)
    await cleanup()
    env.unload()
  }
})

test('with nothing to decide the tab says so, with no bar', async () => {
  const { pane } = await openDecisions([])
  assert.match(textOf(pane.querySelector('[data-decisions-empty]')), /No decisions are waiting for you\./)
  assert.equal(absent(pane, '[data-decisions-bar]'), true)
})

test('a card shows its question, the recommendation and why, what it blocks and that Hermes will still ask', async () => {
  for (const [language, recommended, blocks, guard] of [
    ['en', 'Recommended: A · Install today', 'Blocks: the v1.5 release', 'Hermes will still ask before installing.'],
    ['pt-BR', 'Recomendado: A · Install today', 'Bloqueia: the v1.5 release', 'O Hermes ainda vai perguntar antes de instalar.'],
  ]) {
    const { env, pane } = await openDecisions(FIXTURE.list.decisions, { language })
    const text = textOf(card(pane, 3))
    for (const part of ['D3', 'Install the new build on the main profile?', 'older builds cannot open it again.', recommended, 'The backup is ready and the tests pass.', blocks, guard, 'The installer shows its own prompt.']) {
      assert.equal(text.includes(part), true, `${language}: the card says "${part}": ${text}`)
    }
    assert.equal(radios(pane, 3).length, 0, `${language}: the options wait behind Choose`)
    await cleanup()
    env.unload()
  }
})

test('open Decisions are listed by number, with or without something they block; the order holds while choosing', async () => {
  const { env, pane } = await openDecisions([decision(1), decision(2), decision(3, { blocks: 'the release' }), decision(4)])
  const order = () => [...pane.querySelectorAll('[data-decision]')].map((el) => el.getAttribute('data-decision'))
  assert.deepEqual(order(), ['1', '2', '3', '4'])
  await press(pane, 1, 'agree')
  await env.tick()
  assert.deepEqual(order(), ['1', '2', '3', '4'])
})

test('Agree stages the recommendation, folds the card to one line with a way back, and sends nothing', async () => {
  const { env, pane } = await openDecisions([decision(1), decision(2)])
  assert.equal(textOf(control(pane, 1, 'agree')), 'Agree: A')
  await press(pane, 1, 'agree')
  assert.deepEqual(staged(pane), ['1:A'])
  assert.equal(count(pane), '1 of 2 chosen')
  assert.equal(textOf(card(pane, 1)).includes('Summary 1'), false, 'the folded card drops the summary')
  assert.match(textOf(card(pane, 1)), /D1.*Question 1.*A · First 1/)
  assert.equal(document.activeElement === control(pane, 1, 'change'), true, 'focus stays on the card')
  assert.equal(env.calls.some((c) => c.opts?.method === 'POST'), false)
  await press(pane, 1, 'change')
  assert.equal(radios(pane, 1).find((el) => el.checked)?.value, 'A', 'Change opens on the current choice')
  await press(pane, 1, 'cancel')
  assert.deepEqual(staged(pane), ['1:A'], 'Cancel keeps the choice')
  await press(pane, 1, 'change')
  await press(pane, 1, 'clear')
  assert.deepEqual(staged(pane), [], 'the choice can be taken off')
})

test('Choose lists every option with its consequence, and Other, which needs a note', async () => {
  const { pane } = await openDecisions([decision(1)])
  await press(pane, 1, 'choose')
  assert.deepEqual(radios(pane, 1).map((el) => el.value), ['A', 'B', 'other'])
  assert.match(textOf(card(pane, 1)), /First happens 1.*Second happens 1.*Other/)
  await pick(pane, 1, 'B')
  assert.deepEqual(staged(pane), [], 'a radio alone stages nothing')
  assert.equal(textOf(control(pane, 1, 'decide')), 'Decide D1: B')
  await pick(pane, 1, 'other')
  assert.equal(control(pane, 1, 'decide').disabled, true)
  assert.match(textOf(card(pane, 1)), /Write your answer first\./)
  await write(pane, 1, '   ')
  assert.equal(control(pane, 1, 'decide').disabled, true, 'spaces are not an answer')
  await write(pane, 1, 'Do half of it')
  await press(pane, 1, 'decide')
  assert.deepEqual(staged(pane), ['1:other'])
  assert.match(textOf(card(pane, 1)), /Do half of it/)
})

test('any choice can carry a note', async () => {
  const { pane } = await openDecisions([decision(1)])
  await press(pane, 1, 'choose')
  await pick(pane, 1, 'B')
  await write(pane, 1, 'only for verifiers')
  await press(pane, 1, 'decide')
  assert.match(textOf(card(pane, 1)), /B · Second 1.*only for verifiers/)
  await press(pane, 1, 'change')
  assert.equal(card(pane, 1).querySelector('textarea').value, 'only for verifiers')
})

test('Select all recommended keeps choices already made; Undo steps back one action at a time', async () => {
  const { pane } = await openDecisions([decision(1), decision(2), decision(3)])
  assert.equal(bar(pane, 'undo').disabled, true)
  await press(pane, 2, 'choose')
  await pick(pane, 2, 'B')
  await press(pane, 2, 'decide')
  await click(bar(pane, 'all'))
  assert.deepEqual(staged(pane), ['1:A', '2:B', '3:A'])
  assert.equal(bar(pane, 'all').disabled, true, 'nothing left to select')
  await press(pane, 3, 'change')
  await press(pane, 3, 'clear')
  assert.deepEqual(staged(pane), ['1:A', '2:B'])
  await click(bar(pane, 'undo'))
  assert.deepEqual(staged(pane), ['1:A', '2:B', '3:A'])
  await click(bar(pane, 'undo'))
  assert.deepEqual(staged(pane), ['2:B'])
  await click(bar(pane, 'undo'))
  assert.deepEqual(staged(pane), [])
  assert.equal(bar(pane, 'undo').disabled, true)
})

/** A fresh plugin instance on the same Desktop storage, as after a pane reload. */
async function reload(env) {
  await cleanup()
  env.unload()
  const next = { ...makeCtx(env.backend), fake: env.fake, backend: env.backend }
  next.ctx.storage = env.ctx.storage
  env.plugin.register(next.ctx)
  return next
}

test('choices survive a reload, and stay in their own connection and profile', async () => {
  const { env, pane } = await openDecisions([decision(1), decision(2)])
  await press(pane, 1, 'choose')
  await pick(pane, 1, 'B')
  await write(pane, 1, 'keep me')
  await press(pane, 1, 'decide')
  const next = await reload(env)
  const again = await showDecisions(next)
  assert.deepEqual(staged(again), ['1:B'])
  assert.match(textOf(card(again, 1)), /keep me/)
  await cleanup()
  env.fake.profile.set('work')
  assert.deepEqual(staged(await showDecisions(next)), [], 'another profile does not see them')
  await cleanup()
  env.fake.profile.set('default')
  assert.deepEqual(staged(await showDecisions(next)), ['1:B'], 'back in its own profile')
})

test('a Decision revised while chosen drops the choice and says so, on screen and across a reload', async () => {
  for (const [language, said] of [
    ['en', /Changed since you picked: look again/],
    ['pt-BR', /Mudou depois da sua escolha: veja de novo/],
  ]) {
    const { env, api, pane } = await openDecisions([decision(1), decision(2)], { language })
    await press(pane, 1, 'agree')
    await press(pane, 2, 'agree')
    api.patch(1, { rev: 2, title: 'A different question' })
    await env.tick()
    assert.deepEqual(staged(pane), ['2:A'], `${language}: only the revised one is dropped`)
    assert.match(textOf(card(pane, 1)), said)
    await click(bar(pane, 'undo'))
    assert.equal(stagedOf(pane, 1), null, `${language}: Undo never brings back a choice on the old text`)
    await press(pane, 1, 'agree')
    assert.doesNotMatch(textOf(card(pane, 1)), said, `${language}: choosing again clears the message`)

    const next = await reload(env)
    api.patch(1, { rev: 3 })
    const again = await showDecisions(next)
    assert.equal(stagedOf(again, 1), null)
    assert.match(textOf(card(again, 1)), said, `${language}: said after a reload too`)
    await cleanup()
    next.unload()
  }
})

test('the note typed on a revised Decision is offered again', async () => {
  const { env, api, pane } = await openDecisions([decision(1)])
  await press(pane, 1, 'choose')
  await pick(pane, 1, 'other')
  await write(pane, 1, 'a long answer')
  await press(pane, 1, 'decide')
  api.patch(1, { rev: 2 })
  await env.tick()
  await press(pane, 1, 'choose')
  assert.equal(card(pane, 1).querySelector('textarea').value, 'a long answer')
})

test('a Decision withdrawn while chosen leaves the open list with a message', async () => {
  const { env, api, pane } = await openDecisions([decision(1), decision(2)])
  await press(pane, 1, 'agree')
  api.withdraw(1)
  await env.tick()
  assert.equal(count(pane), '0 of 1 chosen')
  assert.match(status(pane), /D1.*withdrawn/i)
})

test('More loads the details once, on demand, and lists links and Board references', async () => {
  const { env, pane } = await openDecisions(FIXTURE.list.decisions, { details: { 3: FIXTURE.details.markdown }, posts: Array.from({ length: 6 }, (_, i) => ({ text: `post ${i + 1}` })) })
  const opened = []
  env.ctx.os.openExternal = async (url) => opened.push(url) > 0
  const detailReads = () => env.paths().filter((p) => p.endsWith('/details'))
  assert.deepEqual(detailReads(), [])
  await press(pane, 3, 'more')
  assert.deepEqual(detailReads(), ['/swarms/sw1/decisions/3/details'])
  const markdown = card(pane, 3).querySelector('[data-markdown]')
  assert.match(markdown.textContent, /two new tables/)
  assert.deepEqual([markdown.getAttribute('data-media'), markdown.getAttribute('data-preview-only')], ['false', 'true'], 'no file or image of another machine is read')
  await press(pane, 3, 'more')
  await press(pane, 3, 'more')
  assert.equal(detailReads().length, 1, 'opening it again reads nothing')
  await click(card(pane, 3).querySelector('[data-decision-link]'))
  assert.deepEqual(opened, ['https://example.invalid/issues/554'])
  await click(card(pane, 3).querySelector('[data-decision-post="4"]'))
  assert.equal(pane.querySelector('[data-tab="board"]').getAttribute('aria-selected'), 'true')
  assert.equal(pane.querySelector('[data-seq="4"]').getAttribute('data-focused'), 'true')
})

test('evidence that is not an https link or a post number is not clickable', async () => {
  const evidence = [{ kind: 'link', ref: 'javascript:alert(1)', caption: 'bad' }, { kind: 'post', ref: 'x', caption: 'bad post' }, { kind: 'later', ref: 1, caption: 'unknown' }]
  const { pane } = await openDecisions([decision(1, { evidence })])
  await press(pane, 1, 'more')
  assert.equal(absent(card(pane, 1), '[data-decision-link]') && absent(card(pane, 1), '[data-decision-post="x"]'), true)
})

test('Answered and Withdrawn are folded and stay readable', async () => {
  const { pane } = await openDecisions(FIXTURE.list.decisions)
  assert.equal(card(pane, 1) === null && card(pane, 2) === null, true, 'folded at first')
  await click(pane.querySelector('[data-decisions-group="answered"] button'))
  assert.match(textOf(card(pane, 1)), /Keep the old export format\?.*B · Remove it now.*I will fix the scripts today\..*The Lead read it/)
  await press(pane, 1, 'more')
  assert.match(textOf(card(pane, 1)), /Two scripts still read the old file\..*Both formats are written/)
  await click(pane.querySelector('[data-decisions-group="withdrawn"] button'))
  assert.match(textOf(card(pane, 2)), /Rename the config key\?.*The key is gone from the plan\./)
})

test('a closed Swarm is read-only', async () => {
  const { pane } = await openDecisions(FIXTURE.list.decisions, { state: 'closed' })
  assert.equal(absent(pane, '[data-decisions-bar]'), true)
  assert.equal(absent(pane, '[data-decision-control="agree"], [data-decision-control="choose"]'), true)
  assert.match(textOf(card(pane, 3)), /Install the new build/)
  assert.match(textOf(pane.querySelector('[role="tabpanel"]')), /This Swarm is closed/)
})

test('an open chooser and its text survive a poll and a visit to another tab', async () => {
  const { env, api, pane } = await openDecisions([decision(1), decision(2)])
  await press(pane, 1, 'choose')
  await pick(pane, 1, 'other')
  await write(pane, 1, 'half written')
  api.add(decision(3))
  await env.tick()
  assert.equal(card(pane, 1).querySelector('textarea').value, 'half written')
  await click(pane.querySelector('[data-tab="board"]'))
  await click(decisionsTab(pane))
  assert.equal(card(pane, 1).querySelector('textarea').value, 'half written')
})

test('25 open Decisions: every one has its card, one click chooses them all, and each folds to one line', async () => {
  const { env, pane } = await openDecisions(range(25))
  assert.equal(textOf(decisionsTab(pane)), 'Decisions 25')
  assert.equal(pane.querySelectorAll('[data-decision]').length, 25)
  assert.equal(count(pane), '0 of 25 chosen')
  await click(bar(pane, 'all'))
  assert.equal(count(pane), '25 of 25 chosen')
  assert.equal(textOf(bar(pane, 'send')), 'Send 25 answers')
  assert.equal(pane.querySelectorAll('[data-decision][data-staged="A"]').length, 25)
  assert.equal(pane.querySelectorAll('[data-decision-control="agree"]').length, 0)
  const scroller = pane.querySelector('[data-decisions-scroll]')
  assert.equal(scroller.contains(bar(pane, 'send')), false, 'the bar stays on screen while the list scrolls')
  const reads = env.paths().filter((p) => p.includes('/decisions')).length
  await env.tick()
  await env.tick()
  assert.equal(env.paths().filter((p) => p.includes('/decisions')).length, reads, 'an unchanged Swarm is not read again')
})

test('a dashboard without the Decisions route says it needs a restart, and recovers by itself', async () => {
  for (const [language, said] of [['en', /restart/i], ['pt-BR', /reinici/i]]) {
    const { env, api, pane } = await openDecisions([decision(1)], { language, before: (_env, api) => { api.missing = true } })
    assert.match(textOf(pane.querySelector('[role="tabpanel"] [role="alert"]')), said)
    api.missing = false
    await env.tick()
    assert.equal(card(pane, 1) !== null, true, `${language}: the cards come once the route exists`)
    await cleanup()
    env.unload()
  }
})

test('a failed read keeps the cards on screen', async () => {
  const { env, api, pane } = await openDecisions([decision(1)])
  const handle = env.backend.handle
  env.backend.handle = (p, o) => {
    if (p.includes('/decisions')) throw Object.assign(new Error('503'), { status: 503 })
    return handle(p, o)
  }
  api.patch(1, { title: 'Newer' })
  await env.tick()
  assert.match(textOf(card(pane, 1)), /Question 1/)
  env.backend.handle = handle
  await env.tick()
  assert.match(textOf(card(pane, 1)), /Newer/)
})

test('every Decisions string exists in both languages', () => {
  const keys = Object.keys(MESSAGES.en).filter((key) => key.startsWith('decisions.'))
  assert.equal(keys.length > 30, true, `${keys.length} keys`)
  for (const key of keys) assert.equal(typeof MESSAGES['pt-BR'][key], 'string', key)
})
