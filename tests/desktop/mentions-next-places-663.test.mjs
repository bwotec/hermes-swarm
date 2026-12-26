// Who has joined at a past point of Replay, on the Mentions map: the ants that are there and the dimmed places of those
// who come next. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { stubReducedMotion } from './colony-port.mjs'
import { PLUGIN_PATH, act, cleanup, click, member, openPane, select, settle, setup, showRetired } from './harness.mjs'
import { crew, recording } from './mentions-rows-616-checks.mjs'
import { captureMotion } from './motion.mjs'

const { mentionsFold, mentionsJoins, mentionsLayout, mentionsNextWave, mentionsSlots } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const LEAD = 'coordinator'
const T = 1_799_990_000
const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const names = (pane, attribute) => [...pane.querySelectorAll(`[${attribute}]`)].map((el) => el.getAttribute(attribute))
const ants = (pane) => names(pane, 'data-mentions-node').sort()

async function openMentions({ posts, roster }, { language = 'en' } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  cleanups.push(() => env.unload())
  env.backend.swarm('sw1').posts.forEach((post, i) => { post.created_at = posts[i].created_at })
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]')); await env.tick()
  await click(req(pane, '[data-tab="graph"]')); await click(req(pane, '[data-graph-view="mentions"]'))
  await showRetired(pane)
  const seek = async (k) => {
    const slider = req(pane, 'input[type="range"]')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(slider, String(k))
      slider.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await settle()
  }
  return { env, pane, seek }
}

/** Members `[name, second]` and posts `[author, text, second]`. */
const tapeOf = (members, posts) => ({
  roster: [member(LEAD, { role: LEAD, created_at: T }), ...members.map(([name, at]) => member(name, { created_at: T + at }))],
  posts: posts.map(([author, text, at]) => ({ author, text, created_at: T + at })),
})

test('a Member joins with its own first post or Mention, also when a whole Wave has one second', async () => {
  const { pane, seek } = await openMentions(tapeOf(
    [['a', 0], ['b', 0], ['c', 0], ['quiet', 0], ['last', 9]],
    [[LEAD, '@c start', 0], [LEAD, '@a start', 0], ['b', 'here by myself', 0], [LEAD, 'next', 5], [LEAD, 'more', 9], [LEAD, '@last start', 9]],
  ))
  const seen = []
  for (const k of [0, 1, 2, 3, 4, 5, 6]) { await seek(k); seen.push(ants(pane).filter((name) => name !== LEAD).join()) }
  assert.deepEqual(seen, ['', 'c', 'a,c', 'a,b,c', 'a,b,c,quiet', 'a,b,c,quiet', 'a,b,c,last,quiet'])
})

test('a name that a post writes before it is in the Swarm joins in its own second', async () => {
  const { pane, seek } = await openMentions(tapeOf(
    [['a', 0], ['b', 7]],
    [[LEAD, '@a wait for @b', 0], ['a', '@b are you there', 3], [LEAD, 'soon', 7], [LEAD, '@b start', 7]],
  ))
  const seen = []
  for (const k of [1, 2, 3, 4]) { await seek(k); seen.push(ants(pane).includes('b')) }
  assert.deepEqual(seen, [false, false, false, true])
})

const box = (el) => ['left', 'top', 'width', 'height'].map((side) => el.style[side]).join()
const boxes = (pane, attribute) => new Map([...pane.querySelectorAll(`[${attribute}]`)].map((el) => [el.getAttribute(attribute), box(el)]))
const dimmed = (pane) => names(pane, 'data-mentions-later')
const forward = (pane) => click(req(pane, '[data-replay-control="forward"]'))
const start = (pane) => click(req(pane, '[data-replay-control="start"]'))
const hideRetired = (pane) => click(req(pane, '[data-mentions-toggle="hide-retired"]'))
const layoutOf = (pane) => req(pane, '[data-mentions-graph]').getAttribute('data-layout')

test('in rows the Members of the next Wave have a dimmed place, and those after them have none', async () => {
  const wave = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `w-${from + i}`)
  const waves = [[wave(1, 3), 0], [wave(4, 6), 100], [wave(7, 13), 200]]
  const { pane, seek } = await openMentions(tapeOf(
    waves.flatMap(([list, at]) => list.map((name) => [name, at])),
    waves.flatMap(([list, at]) => [...list.map((name) => [LEAD, `@${name} start`, at]), [list[0], 'a note', at + 50]]),
  ))
  assert.equal(layoutOf(pane), 'rows')
  const seen = []
  for (const k of [0, 1, 2, 3, 4, 5, 7, 8]) { await seek(k); seen.push(dimmed(pane).join()) }
  assert.deepEqual(seen, ['w-1,w-2,w-3', 'w-2,w-3', 'w-3', 'w-4,w-5,w-6', 'w-4,w-5,w-6', 'w-5,w-6', wave(7, 13).join(), wave(7, 13).join()])
})

test('in a ring everybody who joins later has a dimmed place', async () => {
  const { pane, seek } = await openMentions(tapeOf(
    [['a', 0], ['b', 100], ['c', 200]],
    [[LEAD, '@a start', 0], ['a', 'a note', 50], [LEAD, '@b start', 100], ['b', 'a note', 150], [LEAD, '@c start', 200]],
  ))
  assert.equal(layoutOf(pane), 'ring')
  const seen = []
  for (const k of [0, 1, 2, 3, 5]) { await seek(k); seen.push(dimmed(pane).sort().join()) }
  assert.deepEqual(seen, ['a,b,c', 'b,c', 'b,c', 'c', ''])
  await seek(1)
  await hideRetired(pane)
  assert.deepEqual(dimmed(pane).sort(), ['b', 'c'], 'nobody closes up in a ring, so the places stay')
})

test('with Hide retired ticked, rows have no dimmed place', async () => {
  const { pane, seek } = await openMentions(recording(24))
  await seek(1)
  await seek(4)
  const later = dimmed(pane).length
  assert.ok(later > 0)
  await hideRetired(pane)
  for (const k of [0, 4, 20]) { await seek(k); assert.deepEqual(dimmed(pane), [], `post ${k}`) }
  await hideRetired(pane)
  await seek(4)
  assert.equal(dimmed(pane).length, later)
})

for (const n of [7, 9, 11, 13, 24, 47]) {
  test(`at every point of a recording of ${n} names each ant appears in its dimmed place and no ant changes place`, async () => {
    const { pane } = await openMentions(recording(n))
    await start(pane)
    const wrong = []
    let [joined, before, places] = [0, boxes(pane, 'data-mentions-node'), boxes(pane, 'data-mentions-later')]
    for (let k = 1; req(pane, '[data-replay-control="forward"]').getAttribute('aria-disabled') !== 'true'; k += 1) {
      await forward(pane)
      const now = boxes(pane, 'data-mentions-node')
      for (const [name, at] of before) if (now.get(name) !== at) wrong.push(`post ${k}: ${name} moved`)
      for (const [name, at] of now) {
        if (before.has(name)) continue
        joined += 1
        if (places.get(name) !== at) wrong.push(`post ${k}: ${name} joined at ${at}, dimmed at ${places.get(name)}`)
      }
      ;[before, places] = [now, boxes(pane, 'data-mentions-later')]
      for (const name of places.keys()) if (now.has(name)) wrong.push(`post ${k}: ${name} is there and dimmed`)
    }
    assert.deepEqual(wrong, [])
    assert.equal(joined, n - 1)
  })
}

test('at every point and at every width the next Wave stands where it will be, below those who are there', () => {
  let joined = 0
  for (const n of [9, 13, 24, 47, 90, 160]) {
    const { posts, roster } = recording(n)
    const { labelOf } = crew(n)
    const slots = mentionsSlots([], roster, mentionsFold(null, posts, roster).firstPostOrder)
    const joins = mentionsJoins(posts, roster)
    for (const width of [270, 330, 350, 490, 690, 870]) {
      if (mentionsLayout(slots, width, { labelOf, snap: 8 }).mode !== 'rows') continue
      let [before, dimmedAt] = [new Map(), new Map()]
      for (let k = 0; k <= posts.length; k += 1) {
        const here = new Set(joins.filter((join) => join.k <= k).map((join) => join.name))
        const next = new Set(mentionsNextWave(joins, k).map((join) => join.name))
        const { nodes } = mentionsLayout(slots, width, { labelOf, snap: 8, shown: [...here, ...next] })
        const at = new Map(nodes.map((node) => [node.name, `${node.x},${node.y},${node.w}`]))
        const wrong = [...here].filter((name) => at.get(name) !== (before.get(name) ?? (k ? dimmedAt.get(name) : at.get(name))))
        assert.deepEqual(wrong, [], `post ${k} of ${n} names at ${width} px`)
        joined += [...here].filter((name) => k && !before.has(name)).length
        before = new Map([...at].filter(([name]) => here.has(name)))
        dimmedAt = new Map([...at].filter(([name]) => next.has(name)))
      }
    }
  }
  assert.ok(joined > 1500, `only ${joined} joins were looked at`)
})

test('a dimmed place is only for the eye: no focus, no click, and a screen reader does not hear it', async () => {
  const { pane, seek } = await openMentions(tapeOf([['a', 0], ['zoe', 100]], [[LEAD, '@a start', 0], [LEAD, '@zoe start', 100]]))
  await seek(1)
  const place = req(pane, '[data-mentions-later="zoe"]')
  assert.equal(place.closest('[aria-hidden="true"]') !== null, true)
  assert.equal(place.matches('button, a, [tabindex], [title], [role]') || place.querySelector('button, a, [tabindex], [title], [role]') !== null, false)
  assert.equal(window.getComputedStyle(place).pointerEvents, 'none')
  assert.equal(place.querySelector('[data-ant]') === null, true)
  const word = place.textContent
  assert.ok(word.length > 0)
  const heard = [...req(pane, '[data-mentions-graph]').parentElement.querySelectorAll('*')].filter((el) => el.closest('[aria-hidden="true"]') === null)
  const words = heard.flatMap((el) => [...[...el.attributes].map((item) => item.value), ...[...el.childNodes].map((node) => node.nodeValue ?? '')]).join('\n')
  assert.ok(words.includes(LEAD))
  assert.equal(words.includes('zoe') || words.includes(word), false)
  await seek(2)
  assert.equal(req(pane, '[data-mentions-node="zoe"]').textContent, word, 'the ant has the same word')
})

test('the live map has no dimmed place, also for a Member that has taken no part', async () => {
  const { pane, seek } = await openMentions(tapeOf([['a', 0], ['silent', 500]], [[LEAD, '@a start', 0]]))
  const live = req(pane, '[data-mentions-graph]').outerHTML
  assert.deepEqual([dimmed(pane), ants(pane)], [[], ['a', LEAD, 'silent']])
  await seek(1)
  assert.deepEqual([dimmed(pane), ants(pane)], [['silent'], ['a', LEAD]])
  await click(req(pane, '[data-replay-control="live"]'))
  assert.equal(req(pane, '[data-mentions-graph]').outerHTML === live, true)
})

// -- the ant at the point where it joins -------------------------------------------------------

const JOINS = tapeOf(
  [['a', 0], ['b', 100], ['quiet', 100], ['late', 200]],
  [[LEAD, '@a start', 0], [LEAD, '@b start', 100], ['a', 'a note', 150], [LEAD, '@late start', 200]],
)
const poll = async (env) => { await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn()); await settle() }

test('an ant pulses once at the post with which it joins, and nothing starts it again', async () => {
  const motion = captureMotion(cleanups)
  const { env, pane, seek } = await openMentions(JOINS)
  const joining = () => {
    const runs = motion.calls.filter((call) => call.part === 'join').map((call) => call.options.iterations ?? 1)
    assert.deepEqual(runs.filter((n) => n !== 1), [], 'each pulse runs one time')
    return motion.take().filter((words) => words.startsWith('join '))
  }
  assert.deepEqual(joining(), [], 'the live map')
  await start(pane)
  assert.deepEqual(joining(), [], 'nobody joins before the first post')
  const seen = []
  for (let k = 1; k <= 4; k += 1) { await forward(pane); seen.push(joining()) }
  assert.deepEqual(seen, [['join a'], ['join b'], ['join quiet'], ['join late']])
  await seek(2)
  assert.deepEqual(joining(), ['join b'], 'a jump to that post')
  await click(req(pane, '[data-replay-control="play"]')); await click(req(pane, '[data-replay-control="play"]'))
  await poll(env)
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  assert.deepEqual(joining(), [], 'play, pause, a poll and a switch on the same post')
  await click(req(pane, '[data-replay-control="live"]'))
  assert.deepEqual(joining(), [], 'back to the live map')
})

test('a post that is on screen for less than a trip starts no pulse of an ant', async () => {
  const motion = captureMotion(cleanups)
  const { env, pane } = await openMentions(JOINS)
  await select(req(pane, '[data-replay-speed]'), '8')
  await start(pane)
  await click(req(pane, '[data-replay-control="play"]'))
  await env.advance(300 + 175)
  await click(req(pane, '[data-replay-control="play"]'))
  assert.ok(ants(pane).includes('a'))
  assert.deepEqual(motion.take(), [])
})

test('with reduced motion no ant pulses', async () => {
  stubReducedMotion(true, cleanups)
  const motion = captureMotion(cleanups)
  const { pane } = await openMentions(JOINS)
  await start(pane)
  for (let k = 1; k <= 4; k += 1) await forward(pane)
  assert.ok(ants(pane).includes('late'))
  assert.deepEqual([motion.take(), pane.querySelectorAll('[data-mentions-join]').length], [[], 0])
})

const show = (pane, view) => click(req(pane, `[data-graph-view="${view}"]`))

test('what a post starts on the map starts once while Replay stays there, also when the view changes in between', async () => {
  const motion = captureMotion(cleanups)
  const { pane, seek } = await openMentions(JOINS)
  const ALL = [`dot ${LEAD}->b`, 'join b', `pulse ${LEAD}->b`]
  await seek(2)
  assert.deepEqual(motion.take(), ALL)
  await show(pane, 'colony')
  const colony = motion.take()
  assert.deepEqual(colony, [`dot ${LEAD}->b`, `pulse ${LEAD}->b`], 'the first look at the Colony')
  for (const view of ['mentions', 'colony', 'mentions']) {
    await show(pane, view)
    assert.deepEqual(motion.take(), [], `back in ${view}`)
  }
  assert.ok(ants(pane).includes('b'))
  await seek(1)
  motion.take()
  await seek(2)
  assert.deepEqual(motion.take(), ALL, 'a step away and back')
  await show(pane, 'colony')
  await seek(3)
  await seek(2)
  motion.take()
  await show(pane, 'mentions')
  assert.deepEqual(motion.take(), ALL, 'a step away and back in the Colony')
  await click(req(pane, '[data-tab="members"]'))
  await click(req(pane, '[data-tab="graph"]'))
  await show(pane, 'mentions')
  assert.deepEqual(motion.take(), [], 'another tab ends Replay, and the live map starts nothing')
})

test('a switch that takes a name or an arrow away and brings it back starts nothing again', async () => {
  const motion = captureMotion(cleanups)
  const tape = tapeOf([['a', 0], ['gone', 0]], [[LEAD, '@a start', 0], [LEAD, '@all hello', 5]])
  tape.roster.find((entry) => entry.name === 'gone').killed_at = T + 3
  const { pane, seek } = await openMentions(tape)
  await seek(2)
  assert.deepEqual(motion.take(), ['join gone'])
  await hideRetired(pane)
  await hideRetired(pane)
  assert.deepEqual([ants(pane).includes('gone'), motion.take()], [true, []])
  const expandAll = () => click(req(pane, '[data-mentions-toggle="expand-all"]'))
  await expandAll()
  assert.deepEqual(motion.take(), [`dot ${LEAD}->a`, `pulse ${LEAD}->a`], 'the arrow of the post is there for the first time')
  await expandAll()
  await expandAll()
  assert.deepEqual(motion.take(), [])
})

// -- the words around the map -----------------------------------------------------------------

const WORDS = {
  en: { some: 'Reached @a, @b', none: 'Reached no Member', all: 'Reached @a, @b, @zoe', hidden: ['1 retired and 2 Mentions are hidden.', '1 retired and 3 Mentions are hidden.'] },
  'pt-BR': { some: 'Chegou a @a, @b', none: 'Não chegou a nenhum Membro', all: 'Chegou a @a, @b, @zoe', hidden: ['1 encerrado e 2 menções estão ocultos.', '1 encerrado e 3 menções estão ocultos.'] },
}
const textOf = (el) => el.textContent.replace(/\s+/g, ' ').trim()

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: no text of Mentions in Replay names or counts a Member that joins with a later post of the same second`, async () => {
    // `gone` retires before the second of the two Waves, in which `zoe` joins after two posts to everyone.
    const tape = tapeOf(
      [['gone', 0], ['a', 0], ['b', 0], ['zoe', 100]],
      [[LEAD, '@all hello', 0], [LEAD, '@gone start', 0], ['gone', '@a @b done', 0], [LEAD, '@all go on', 100], [LEAD, '@zoe start', 100], [LEAD, '@all and now', 100]],
    )
    tape.roster.find((entry) => entry.name === 'gone').killed_at = T + 50
    const { pane, seek } = await openMentions(tape, { language })
    const reached = () => textOf(req(pane, '[data-replay-reached]'))
    await seek(1)
    assert.equal(reached(), words.none, 'nobody but the Lead is there at the first post')
    await seek(4)
    assert.equal(reached(), words.some)
    const word = textOf(req(pane, '[data-mentions-later="zoe"]'))
    assert.ok(word.length > 0, 'the eye sees who comes next')
    const heard = [...pane.querySelectorAll('[data-graph-tab] *')].filter((el) => el.closest('[aria-hidden="true"]') === null)
    const said = heard.flatMap((el) => [...[...el.attributes].map((item) => item.value), ...[...el.childNodes].map((node) => node.nodeValue ?? '')])
    assert.ok(said.some((text) => text.includes('@b')))
    assert.deepEqual(said.filter((text) => text.includes('zoe') || text.includes(word)), [])

    await show(pane, 'colony')
    assert.equal(reached(), words.all, 'the Colony shows a whole second at once')
    await show(pane, 'mentions')
    assert.equal(reached(), words.some)
    await seek(6)
    assert.equal(reached(), words.all)
  })

  test(`${language}: the count of hidden Mentions leaves out a Member that joins later`, async () => {
    const tape = tapeOf(
      [['gone', 0], ['a', 0], ['zoe', 100]],
      [[LEAD, '@gone start', 0], ['gone', '@a done', 0], ['a', 'thanks', 60], [LEAD, '@all go on', 100], [LEAD, '@zoe start', 100], [LEAD, '@gone thanks', 100]],
    )
    tape.roster.find((entry) => entry.name === 'gone').killed_at = T + 50
    const { pane, seek } = await openMentions(tape, { language })
    await seek(4)
    await hideRetired(pane)
    await click(req(pane, '[data-mentions-toggle="expand-all"]'))
    const hidden = () => textOf(req(pane, '[data-mentions-hidden] span'))
    const seen = []
    for (const k of [4, 5, 6]) { await seek(k); seen.push(hidden()) }
    assert.deepEqual(seen, [words.hidden[0], words.hidden[0], words.hidden[1]])
  })
}
