// What a screen reader hears in the Graph: one status text says each press on a Replay button and each card that opens,
// once. jsdom has no screen reader, so these tests count what every live region of the pane would say. Never pass a DOM
// node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, cleanup, click, settle, showRetired, textOf, type } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'
import { LEAD, lead, person } from './graph-tasks.mjs'

const cleanups = []
const close = async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() }
afterEach(close)

const START = 1_800_000_000
const LIVE = '[role="status"], [role="alert"], [role="log"], [aria-live="polite"], [aria-live="assertive"]'
const said = (pane) => req(pane, '[data-graph-said]')
const press = (pane, name) => click(req(pane, `[data-replay-control="${name}"]`))
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const view = (pane, id) => click(req(pane, `[data-graph-view="${id}"]`))
const cell = (pane, id) => req(pane, `[data-colony-cell-btn="${id}"]`)
const position = (pane) => Number(req(pane, '[data-replay-slider]').value)

/** Listens to `pane`. The answer gives what its live regions said since the last call, one entry for each change. */
function listenTo(pane) {
  const heard = []
  const note = (records) => {
    for (const { type: kind, target, addedNodes } of records) {
      const region = (target.nodeType === 1 ? target : target.parentElement)?.closest(LIVE)
      if (region) {
        if (kind === 'characterData' || addedNodes.length) heard.push(textOf(region))
      } else for (const node of addedNodes) if (node.nodeType === 1) for (const el of [node, ...node.querySelectorAll('*')]) if (el.matches(LIVE)) heard.push(textOf(el))
    }
  }
  const observer = new window.MutationObserver(note)
  observer.observe(pane, { subtree: true, childList: true, characterData: true })
  cleanups.push(() => observer.disconnect())
  return () => { note(observer.takeRecords()); return heard.splice(0).filter(Boolean) }
}

// Two of these retire on the way, so with Hide retired the line below the map has another number from post to post.
const story = (over = {}) => ({
  members: [
    lead(),
    person('coder-1', 'working'),
    person('coder-2', 'retired', { killed_at: START + 2 }),
    person('rev-1', 'working'),
    person('rev-2', 'retired', { killed_at: START + 3 }),
    person('scout-1', 'working', { created_at: START + 4 }),
  ],
  posts: [
    { author: LEAD, text: '@coder-1 a brief that nobody wants to hear twice' },
    { author: 'coder-1', text: `@${LEAD} the first half` },
    { author: 'rev-1', text: '@coder-1 one thing' },
    { author: LEAD, text: '@scout-1 look around' },
    { author: 'coder-1', text: `@${LEAD} [done]` },
  ],
  ...over,
})
const poll = async (env) => { await env.fireIntervals(1500) }

const WORDS = {
  en: { empty: '0 of 5', at: (k, author) => `${k} of 5 · Post #${k} by @${author}`, card: 'Coder · 1/2 live' },
  'pt-BR': { empty: '0 de 5', at: (k, author) => `${k} de 5 · Post #${k} de @${author}`, card: 'Coder · 1/2 ativos' },
}

for (const [language, words] of Object.entries(WORDS)) for (const map of ['colony', 'mentions']) {
  test(`${language}, ${map}: each press on a step says the position, the post and its author once, in one element`, async () => {
    const { pane } = await openGraph(story(), cleanups, { language })
    const first = said(pane)
    assert.deepEqual([textOf(first), first.getAttribute('role')], ['', 'status'], 'it is there and silent before the first press')
    await view(pane, map)
    for (const isHidden of ['true', 'false']) {
      const toggle = req(pane, '[data-mentions-toggle="hide-retired"]')
      if (toggle.getAttribute('aria-checked') !== isHidden) await click(toggle)
      await press(pane, 'live')
      const heard = listenTo(pane)
      const steps = [['back', words.at(4, LEAD)], ['back', words.at(3, 'rev-1')], ['back', words.at(2, 'coder-1')], ['forward', words.at(3, 'rev-1')], ['start', words.empty], ['forward', words.at(1, LEAD)], ['forward', words.at(2, 'coder-1')], ['forward', words.at(3, 'rev-1')], ['forward', words.at(4, LEAD)], ['forward', words.at(5, 'coder-1')]]
      for (const [button, text] of steps) {
        await press(pane, button)
        assert.deepEqual([heard(), textOf(said(pane)), said(pane) === first], [[text], text, true], `${button}, hidden ${isHidden}`)
      }
      await press(pane, 'forward')
      assert.deepEqual(heard(), [], 'a button that has nothing to do says nothing')
    }
  })
}

test('two fast presses are said once each, and a second one with nowhere to go is not', async () => {
  const { pane } = await openGraph(story(), cleanups)
  await seek(pane, 1)
  const heard = listenTo(pane)
  const fast = async (name) => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = false // as in the browser, each press is drawn by itself
    try {
      for (let i = 0; i < 2; i += 1) {
        req(pane, `[data-replay-control="${name}"]`).dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: i + 1 }))
        for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      globalThis.IS_REACT_ACT_ENVIRONMENT = true
    }
  }
  await fast('forward')
  assert.deepEqual([heard(), position(pane)], [[WORDS.en.at(2, 'coder-1'), WORDS.en.at(3, 'rev-1')], 3])
  await fast('back')
  assert.deepEqual([heard(), position(pane)], [[WORDS.en.at(2, 'coder-1'), WORDS.en.at(1, LEAD)], 1])
  await fast('start')
  assert.deepEqual([heard(), position(pane)], [[WORDS.en.empty], 0])
  await seek(pane, 4)
  await fast('forward')
  assert.deepEqual([heard(), position(pane)], [[WORDS.en.at(5, 'coder-1')], 5])
})

test('the slider, Follow and the other view say nothing here, and a step back to the same post is said again', async () => {
  const { pane } = await openGraph(story(), cleanups)
  const heard = listenTo(pane)
  for (const k of [3, 1, 2]) await seek(pane, k)
  assert.deepEqual(heard(), [], 'before the first press')
  await press(pane, 'forward')
  assert.deepEqual(heard(), [WORDS.en.at(3, 'rev-1')])
  for (const k of [5, 0, 2]) await seek(pane, k)
  assert.deepEqual([heard(), textOf(said(pane))], [[], ''], 'no old position stays behind either')
  await press(pane, 'forward')
  assert.deepEqual(heard(), [WORDS.en.at(3, 'rev-1')], 'the same words, said again')
  for (const map of ['mentions', 'colony']) await view(pane, map)
  await press(pane, 'live')
  assert.deepEqual([heard(), textOf(said(pane))], [[], ''])
})

test('playback says no post; a pause says the position once, and so does the end', async () => {
  const { env, pane } = await openGraph(story(), cleanups)
  await press(pane, 'start')
  const heard = listenTo(pane)
  await press(pane, 'play')
  while (position(pane) < 3) await env.advance(100)
  assert.deepEqual([heard(), textOf(said(pane))], [[], ''], 'while it plays')
  await press(pane, 'play')
  assert.deepEqual(heard(), [WORDS.en.at(3, 'rev-1')], 'paused')
  await env.advance(10_000)
  assert.deepEqual([heard(), position(pane)], [[], 3], 'after the pause')
  await press(pane, 'play')
  await press(pane, 'play')
  assert.deepEqual(heard(), [WORDS.en.at(3, 'rev-1')], 'paused again before the next post came')
  await press(pane, 'play')
  while (position(pane) < 5) await env.advance(100)
  await env.advance(10_000)
  assert.deepEqual(heard(), [WORDS.en.at(5, 'coder-1')], 'the end')
  // A step while it plays pauses it: one press, one text.
  await press(pane, 'start'); await press(pane, 'play')
  heard()
  await press(pane, 'forward')
  assert.deepEqual(heard(), [WORDS.en.at(1, LEAD)])
})

test('a poll, a new post and a new action of a Member say nothing, live, in Replay and with a card open', async () => {
  const { env, pane } = await openGraph(story(), cleanups)
  const { overview } = env.backend
  let tool = 'command'
  env.backend.overview = (swarm) => {
    const sent = overview(swarm)
    return { ...sent, actions: true, members: sent.members.map((row) => (row.name === 'coder-1' ? { ...row, last_action: { kind: tool, at: START + 500 } } : row)) }
  }
  await click(cell(pane, 'job:Coder'))
  const heard = listenTo(pane)
  let posts = 5
  const action = () => textOf(pane.querySelector('[data-member-action]')).split(' · ').at(-1)
  const news = async (kind) => {
    tool = kind
    env.backend.addPost('sw1', { author: 'rev-1', text: '@coder-1 more' }); posts += 1
    env.backend.setMembers('sw1', env.backend.swarm('sw1').members.map((m) => (m.name === 'coder-1' && kind === 'read' ? { ...m, run_state: 'killed', killed_at: START + 600, state: 'retired' } : m)))
    await poll(env)
    await env.advance(5000)
  }
  const before = action()
  await news('edit')
  assert.deepEqual([heard(), textOf(said(pane))], [[], WORDS.en.card], 'live, with a card open')
  assert.notEqual(action(), before, 'the line on the card did change')
  await press(pane, 'back')
  assert.deepEqual(heard(), ['5 of 6 · Post #5 by @coder-1'])
  await news('web')
  assert.deepEqual([heard(), textOf(said(pane)), req(pane, '[data-replay-slider]').max], [[], '5 of 6 · Post #5 by @coder-1', '7'], 'in Replay')
  await press(pane, 'live')
  await news('read')
  assert.deepEqual([heard(), textOf(req(pane, '[data-colony-label="job:Coder"] [data-colony-count]')), posts], [[], '0/2 live', 8], 'the count of the open card changed')
})

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: a card that opens is said once with its title and count, and the focus stays on its cell`, async () => {
    const { pane } = await openGraph(story(), cleanups, { language })
    const heard = listenTo(pane)
    const button = cell(pane, 'job:Coder')
    const focused = () => document.activeElement.getAttribute('data-colony-cell-btn')
    await act(async () => button.focus())
    await click(button)
    assert.deepEqual([heard(), focused()], [[words.card], 'job:Coder'])
    await click(button)
    assert.deepEqual([heard(), focused(), textOf(said(pane))], [[], 'job:Coder', ''], 'a card that closes')
    await click(button)
    assert.deepEqual([heard(), focused()], [[words.card], 'job:Coder'], 'opened again')
    await click(req(pane, '[data-colony-cell="job:Researcher"]'))
    assert.deepEqual(heard(), [words.card.replace('Coder', textOf(req(pane, '[data-colony-card="job:Researcher"]').firstElementChild.firstElementChild)).replace('1/2', '1/1')], 'by a click on the map')
    await press(pane, 'back')
    assert.deepEqual(heard(), [words.at(4, LEAD)], 'the card stays open and is not said again')
    await press(pane, 'back')
    assert.deepEqual([heard(), pane.querySelector('[data-colony-card]') === null], [[words.at(3, 'rev-1')], true], 'its cell went away with the step')
    await click(cell(pane, 'job:Coder'))
    assert.deepEqual(heard(), [words.card], 'also in Replay')
  })
}

test('a card without a count says its title, a Group its own words, and the card that Group by task opens is said once', async () => {
  const alone = await openGraph({ members: [lead()], posts: [{ author: LEAD, text: 'go' }] }, cleanups)
  let heard = listenTo(alone.pane)
  await click(cell(alone.pane, 'hub'))
  assert.deepEqual(heard(), ['Coordinator'])
  await close()

  const { pane } = await openGraph({ ...story(), member_groups: [{ title: 'Export', members: ['coder-1', 'rev-2'] }, { title: 'Import', members: ['coder-2', 'rev-1'] }] }, cleanups)
  heard = listenTo(pane)
  await click(cell(pane, 'job:Coder'))
  assert.deepEqual(heard(), [WORDS.en.card])
  await click(req(pane, '[data-graph-by-task] input'))
  assert.deepEqual(heard(), ['Export · 1 running · 1 retired'])
  await view(pane, 'mentions')
  await view(pane, 'colony')
  assert.deepEqual(heard(), [], 'a look at the other view')
})

test('two Groups with the same title and count are each said when their card opens', async () => {
  const members = [lead(), person('coder-1', 'working'), person('qa-1', 'working'), person('coder-2', 'working'), person('qa-2', 'working')]
  const member_groups = [1, 2].map((i) => ({ title: 'Run tests', members: [`coder-${i}`, `qa-${i}`] }))
  const { env, pane } = await openGraph({ members, member_groups, posts: [{ author: LEAD, text: 'go' }] }, cleanups)
  await click(req(pane, '[data-graph-by-task] input'))
  const heard = listenTo(pane)
  const first = said(pane)
  for (const id of ['task:coder-1', 'task:coder-2', 'task:coder-1']) {
    await click(cell(pane, id))
    assert.deepEqual([heard(), req(pane, '[data-colony-card]').getAttribute('data-colony-card'), said(pane) === first], [['Run tests · 2 running'], id, true])
    await poll(env)
    env.backend.addPost('sw1', { author: 'coder-1', text: 'more' })
    await poll(env)
    for (const map of ['mentions', 'colony']) await view(pane, map)
    assert.deepEqual([heard(), textOf(said(pane))], [[], 'Run tests · 2 running'], 'a poll, a new post and the other view')
  }
})

test('a card that Hide retired closed leaves no words, and is said when it opens again', async () => {
  const { pane } = await openGraph(story({ members: [lead(), person('coder-1', 'retired', { killed_at: START + 2 })] }), cleanups)
  await showRetired(pane)
  const heard = listenTo(pane)
  const first = said(pane)
  const toggle = () => click(req(pane, '[data-mentions-toggle="hide-retired"]'))
  for (let turn = 0; turn < 2; turn += 1) {
    await click(cell(pane, 'job:Coder'))
    assert.deepEqual([heard(), said(pane) === first], [['Coder · 0/1 live'], true])
    await toggle()
    assert.deepEqual([pane.querySelector('[data-colony-card]') === null, textOf(said(pane))], [true, ''])
    await toggle()
    assert.equal(textOf(said(pane)), '', 'the cell is back, its card is not')
    heard() // the line that counts the hidden
  }
})

test('the same position twice in a row is said each time', async () => {
  const { env, pane } = await openGraph(story(), cleanups)
  const heard = listenTo(pane)
  const toTheEnd = async () => { while (position(pane) < 5) await env.advance(100) }
  for (const [what, words, again] of [
    ['Previous post from the live map', WORDS.en.at(4, LEAD), async () => { await press(pane, 'live'); await press(pane, 'back') }],
    ['To the start', WORDS.en.empty, async () => { await press(pane, 'live'); await press(pane, 'start') }],
    ['a pause before the first post', WORDS.en.empty, async () => { await press(pane, 'play'); await press(pane, 'play') }],
    ['the end', WORDS.en.at(5, 'coder-1'), async () => { await press(pane, 'play'); await toTheEnd() }],
  ]) {
    for (let turn = 0; turn < 2; turn += 1) {
      await again()
      assert.deepEqual(heard(), [words], `${what}, ${turn}`)
    }
  }
})

test('a first press that waits for the older posts says the position once they are here', async () => {
  const posts = Array.from({ length: 260 }, (_, i) => ({ author: i % 2 ? 'coder-1' : LEAD, text: `post ${i + 1}` }))
  const { env, pane } = await openGraph({ members: [lead(), person('coder-1', 'working')], posts }, cleanups)
  await showRetired(pane)
  const el = said(pane)
  const texts = []
  const observer = new window.MutationObserver((records) => texts.push(...records.map(() => textOf(el))))
  observer.observe(el, { subtree: true, childList: true, characterData: true })
  cleanups.push(() => observer.disconnect())
  await press(pane, 'back')
  for (let i = 0; i < 5; i += 1) { await env.advance(500); await settle() }
  assert.deepEqual([texts, position(pane), said(pane) === el], [['259 of 260 · Post #259 by @coordinator'], 259, true])
})

test('the status text takes no room', async () => {
  const { pane } = await openGraph(story(), cleanups)
  await press(pane, 'back')
  const { position: place, width, height, overflow, clipPath } = said(pane).style
  assert.deepEqual([place, width, height, overflow, clipPath], ['absolute', '1px', '1px', 'hidden', 'inset(50%)'])
})
