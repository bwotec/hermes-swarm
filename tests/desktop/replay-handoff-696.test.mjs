// Replay: the lines of the post on screen pulse once, the card says who contacted a Member last, and the caption names
// everybody that the post reached. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, member, openPane, select, settle, setup, textOf, type } from './harness.mjs'
import { req, stubReducedMotion } from './colony-port.mjs'
import { captureMotion } from './motion.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const LEAD = 'coordinator'
const members = [member(LEAD, { role: 'coordinator' }), member('coder-1', { option_hint: 'code' }), member('coder-2', { option_hint: 'code' }), member('check-1', { role: 'verifier', option_hint: 'audit' })]

/** The Graph of one Swarm, with a second between its posts. */
async function openGraph(posts, { language = 'en' } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  return { env, pane }
}
const show = (pane, view) => click(req(pane, `[data-graph-view="${view}"]`))
const control = (pane, name) => click(req(pane, `[data-replay-control="${name}"]`))
const goTo = async (pane, k) => {
  await type(req(pane, '[data-replay-slider]'), String(k))
  assert.equal(req(pane, '[data-graph-summary]').getAttribute('data-replay-position'), String(k))
}
const keys = (pane, selector, attribute) => [...pane.querySelectorAll(selector)].map((el) => el.getAttribute(attribute)).sort()
async function poll(env) {
  await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn())
  await settle()
}

// -- the lines of the current post ------------------------------------------------------------

const TALK = [
  { author: LEAD, text: '@coder-1 start' },
  { author: 'coder-1', text: '@coder-2 @check-1 both' },
  { author: 'check-1', text: '@coder-1 fix it' },
]

for (const view of ['mentions', 'colony']) {
  test(`the lines of the post on screen travel and pulse once, and neither a pause nor the end starts them again (${view})`, async () => {
    const motion = captureMotion(cleanups)
    const { env, pane } = await openGraph(TALK)
    await show(pane, view)
    await goTo(pane, 2)
    assert.deepEqual(motion.take(), ['dot coder-1->check-1', 'dot coder-1->coder-2', 'pulse coder-1->check-1', 'pulse coder-1->coder-2'])
    await control(pane, 'play')
    await control(pane, 'play')
    await poll(env)
    assert.deepEqual(motion.take(), [], 'play and pause on the same post')
    await control(pane, 'play')
    await env.advance(1400)
    assert.deepEqual(motion.take(), ['dot check-1->coder-1', 'pulse check-1->coder-1'])
    await env.advance(5000)
    assert.deepEqual(motion.take(), [], 'the end')

    await select(req(pane, '[data-replay-speed]'), '8')
    await control(pane, 'start')
    await control(pane, 'play')
    await env.advance(300 + 175)
    await control(pane, 'play')
    assert.deepEqual(motion.take(), [], 'a post that is on screen for less than a trip')
  })

  test(`a line of Replay stays, with its dot at the target, until the next post (${view})`, async () => {
    const { env, pane } = await openGraph(TALK)
    await show(pane, view)
    await goTo(pane, 2)
    await env.advance(60_000)
    const [line, dot] = view === 'colony' ? ['data-beam', 'data-beam-dot'] : ['data-mentions-edge', 'data-replay-dot']
    for (const key of ['coder-1->check-1', 'coder-1->coder-2']) {
      const path = req(pane, `[${line}="${key}"]`)
      const [x, y] = (path.getAttribute('d') ?? path.querySelector('path').getAttribute('d')).match(/-?\d+(?:\.\d+)?/g).slice(-2).map(Number)
      const at = ['cx', 'cy'].map((name) => Number(req(pane, `[${dot}="${key}"]`).getAttribute(name)))
      assert.ok(Math.hypot(at[0] - x, at[1] - y) < 0.1, `${key}: the dot is at ${at}, the line ends at ${x},${y}`)
    }
  })
}

test('on a past post its arrows have the current ink and those of the posts before it are dimmed', async () => {
  const { pane } = await openGraph(TALK)
  await show(pane, 'mentions')
  await goTo(pane, 2)
  const ink = (key) => ['stroke', 'stroke-opacity'].map((name) => req(pane, `[data-mentions-edge="${key}"]`).getAttribute(name))
  assert.deepEqual([ink('coder-1->coder-2'), ink('coder-1->check-1')], [['var(--ui-text-primary)', '1'], ['var(--ui-text-primary)', '1']])
  const [stroke, opacity] = ink(`${LEAD}->coder-1`)
  assert.deepEqual([stroke, Number(opacity) < 0.6], ['var(--ui-text-secondary)', true])
})

// -- who contacted a Member last --------------------------------------------------------------

const CONTACTS = [
  { author: 'coder-1', text: '[checkpoint] the parser is ready' },
  { author: 'check-1', text: '@coder-1 one line is empty' },
  { author: LEAD, text: '@all go on' },
  { author: 'coder-1', text: '[done] fixed' },
  { author: 'coder-2', text: '@all @coder-1 look at mine too' },
]
const SAYS = {
  en: { auditor: 'Last contacted by Auditor @check-1 · #2', coder: 'Last contacted by Coder 2 @coder-2 · #5', none: 'No update yet' },
  'pt-BR': { auditor: 'Último contato de Auditor @check-1 · #2', coder: 'Último contato de Coder 2 @coder-2 · #5', none: 'Nenhuma atualização ainda' },
}
/** What the card of the Coders says of `name` below its name. */
const says = (pane, name) => {
  const row = req(pane, `[data-colony-card-row="${name}"]`)
  const [contact, update] = ['[data-member-action]', '[data-colony-no-update]'].map((selector) => row.querySelector(selector))
  return contact ? textOf(contact) : update ? textOf(update) : textOf(row)
}

for (const [language, line] of Object.entries(SAYS)) {
  test(`${language}: the card says who contacted a Member after its own last post, else it shows that post`, async () => {
    const { pane } = await openGraph(CONTACTS, { language })
    await click(req(pane, '[data-colony-cell-btn="job:Coder"]'))
    await goTo(pane, 1)
    assert.ok(says(pane, 'coder-1').includes('the parser is ready'))
    await goTo(pane, 2)
    assert.equal(says(pane, 'coder-1'), line.auditor)
    assert.equal(req(pane, '[data-member-action]').style.display, 'block', 'it wraps in a narrow pane, so no part of it is cut')
    assert.equal(textOf(req(pane, '[data-colony-card-row="coder-1"]')).includes('the parser is ready'), false, 'the older post is not shown beside it')
    await goTo(pane, 3)
    assert.equal(says(pane, 'coder-1'), line.auditor, 'a post to all is no contact')
    assert.equal(says(pane, 'coder-2'), line.none)
    await goTo(pane, 4)
    assert.ok(says(pane, 'coder-1').includes('fixed'))
    assert.equal(absent(pane, '[data-colony-card-row="coder-1"] [data-member-action]'), true)
    await goTo(pane, 5)
    assert.equal(says(pane, 'coder-1'), line.coder, 'a post to all that also names the Member is one')
    await control(pane, 'live')
    assert.equal(absent(pane, '[data-member-action]'), true, 'the live card has no such line')
  })
}

test('the brief of the Lead is a contact, a system post and an own mention are none', async () => {
  const { pane } = await openGraph([
    { author: LEAD, kind: 'brief', text: '@coder-1 write the parser' },
    { author: LEAD, kind: 'system', text: '@coder-2 joined' },
    { author: 'coder-2', text: '@coder-2 a note to myself' },
  ])
  await click(req(pane, '[data-colony-cell-btn="job:Coder"]'))
  await goTo(pane, 2)
  assert.deepEqual([says(pane, 'coder-1'), says(pane, 'coder-2')], ['Last contacted by Coordinator @coordinator · #1', 'No update yet'])
  await goTo(pane, 3)
  assert.ok(says(pane, 'coder-2').includes('a note to myself'))
})

// -- the caption ------------------------------------------------------------------------------

const REACH = [
  { kind: 'direct', text: '@coder-1 @check-1 start', reached: ['check-1', 'coder-1'], direct: ['check-1', 'coder-1'] },
  { kind: 'mixed', text: '@all @coder-2 you first', reached: ['check-1', 'coder-1', 'coder-2'], direct: ['coder-2'] },
  { kind: 'broadcast', text: '@all go on', reached: ['check-1', 'coder-1', 'coder-2'], direct: [] },
]
for (const { kind, text, reached, direct } of REACH) {
  test(`the caption of a ${kind} post names everybody that it reached, in both views and with Expand @all on and off`, async () => {
    const { pane } = await openGraph([{ author: LEAD, text }, { author: 'coder-1', text: 'a note' }])
    const caption = () => textOf(req(pane, '[data-replay-reached]'))
    const names = `Reached ${reached.map((name) => `@${name}`).join(', ')}`
    const links = (names) => names.map((name) => `${LEAD}->${name}`)
    await goTo(pane, 1)
    assert.deepEqual([caption(), keys(pane, '[data-beam]', 'data-beam')], [names, links(reached)], 'the Colony draws them all')
    await show(pane, 'mentions')
    const current = () => keys(pane, '[data-mentions-edge][data-current="true"]', 'data-mentions-edge')
    assert.deepEqual([caption(), current()], [names, links(direct)], 'the closed post to all has no arrow')
    await click(req(pane, '[data-mentions-toggle="expand-all"]'))
    assert.deepEqual([caption(), current()], [names, links(reached)])
  })
}

// -- reduced motion ---------------------------------------------------------------------------

test('with reduced motion nothing moves: not the live line, not the arrows, and nothing in Replay', async () => {
  stubReducedMotion(true, cleanups)
  const motion = captureMotion(cleanups)
  const { env, pane } = await openGraph(TALK)
  env.backend.addPost('sw1', { author: 'coder-1', text: '@coder-2 live' })
  await poll(env)
  const [end, dot] = [req(pane, '[data-beam] path').getAttribute('d').match(/-?\d+(?:\.\d+)?/g).slice(-2).map(Number), req(pane, '[data-beam-dot]')]
  assert.ok(Math.hypot(Number(dot.getAttribute('cx')) - end[0], Number(dot.getAttribute('cy')) - end[1]) < 0.1, 'the line is there, its dot at the target')
  await env.advance(3000)
  assert.equal(absent(pane, '[data-beam]'), true, 'and it leaves in the same time')

  await show(pane, 'mentions')
  env.backend.addPost('sw1', { author: 'coder-1', text: '@check-1 live too' })
  await poll(env)
  for (const view of ['mentions', 'colony']) {
    await show(pane, view)
    await goTo(pane, 2)
    await control(pane, 'forward')
    await control(pane, 'play')
    await env.advance(5000)
  }
  assert.deepEqual([motion.take(), pane.querySelectorAll('[data-beam-pulse], [data-mentions-pulse]').length], [[], 0])
})
