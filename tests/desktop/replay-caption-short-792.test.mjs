// The Replay caption stays short for a post to many Members: it names them as the Board does, and a post to everybody
// says how many it reached. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'
import { req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const LEAD = 'coordinator'
const numbered = (count, stem = 'impl') => Array.from({ length: count }, (_, i) => `${stem}-${i + 1}`)
const at = (names) => names.map((name) => `@${name}`).join(', ')
const lead = member(LEAD, { role: 'coordinator', created_at: T })
const crew = (names) => [lead, ...names.map((name) => member(name, { created_at: T }))]

/** The Graph of one Swarm, with ten seconds between its posts. */
async function openGraph({ members, posts, language = 'en' }) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  cleanups.push(() => env.unload())
  env.backend.swarm('sw1').posts.forEach((post, i) => { post.created_at = T + 10 * (i + 1) })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  return pane
}
/** What the line below the header shows, and what a hover and a screen reader get of it (null: the same words). */
async function reachedAt(pane, k) {
  await type(req(pane, '[data-replay-slider]'), String(k))
  const line = req(pane, '[data-replay-caption] [data-replay-reached]')
  const short = line.querySelector('[role="img"]')
  return { seen: textOf(line), hover: short?.getAttribute('title') ?? null, heard: short?.getAttribute('aria-label') ?? null }
}
const routeOf = (scope) => {
  const route = scope.querySelector('[data-post-routing]')
  return route && [textOf(route), ...[...route.querySelectorAll('[role="img"]')].map((el) => `${el.getAttribute('aria-label')} | ${el.title}`)]
}

const WORDS = {
  en: { reached: 'Reached', count: (n) => `Reached everyone · ${n} Members`, none: 'Reached no Member' },
  'pt-BR': { reached: 'Chegou a', count: (n) => `Chegou a todos · ${n} membros`, none: 'Não chegou a nenhum Membro' },
}
for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: a post to everybody that reached 15 Members shows the number, and its accessible text has all 15`, async () => {
    const pane = await openGraph({ language, members: crew([...numbered(14), 'rev-1']), posts: [{ author: LEAD, text: '@all stop' }, { author: LEAD, text: '@all @impl-3 you first' }] })
    const whole = `${words.reached} ${at([...numbered(14), 'rev-1'])}`
    for (const view of ['colony', 'mentions']) {
      await click(req(pane, `[data-graph-view="${view}"]`))
      for (const k of [1, 2]) assert.deepEqual(await reachedAt(pane, k), { seen: words.count(15), hover: whole, heard: whole }, `${view}, post ${k}`)
    }
  })

  test(`${language}: a post to everybody names one to three Members, counts from four on, and says when it reached nobody`, async () => {
    const names = ['ana', 'bo', 'cy', 'dan']
    for (let count = 0; count <= 4; count += 1) {
      const pane = await openGraph({ language, members: crew(names.slice(0, count)), posts: [{ author: LEAD, text: '@all go on' }] })
      const whole = `${words.reached} ${at(names.slice(0, count))}`
      const expected = count === 4 ? { seen: words.count(4), hover: whole, heard: whole } : { seen: count ? whole : words.none, hover: null, heard: null }
      assert.deepEqual(await reachedAt(pane, 1), expected, `${count} Members`)
      await cleanup()
    }
  })

  test(`${language}: numbered names stand together in the route and in the line below, in the order of the numbers`, async () => {
    const names = numbered(14)
    const pane = await openGraph({ language, members: crew([...names, 'rev-1']), posts: [{ author: LEAD, text: `${names.map((name) => `@${name}`).join(' ')} go` }, { author: LEAD, text: '@rev-1 @impl-12 @impl-2 @impl-11 look' }] })
    const whole = `${words.reached} ${at(names)}`
    assert.deepEqual(await reachedAt(pane, 1), { seen: `${words.reached} @impl-1–14`, hover: whole, heard: whole })
    assert.deepEqual(routeOf(req(pane, '[data-replay-caption]')), ['→ @impl-1–14', `${at(names)} | ${at(names)}`])
    const some = `${words.reached} ${at(['impl-2', 'impl-11', 'impl-12', 'rev-1'])}`
    assert.deepEqual(await reachedAt(pane, 2), { seen: `${words.reached} @impl-2, 11–12, @rev-1`, hover: some, heard: some }, 'four names are no post to everybody')
  })
}

test('the route in the caption is the route on the Board, for every kind of post', async () => {
  const names = numbered(5)
  const posts = [
    { author: LEAD, text: '@all start' },
    { author: LEAD, text: '@impl-1 @impl-2 @impl-3 @impl-5 and @rev-1' },
    { author: 'impl-1', text: '@all @impl-1 @rev-1 @coordinator mine' },
    { author: 'impl-2', text: '@impl-2 a note to myself' },
    { author: 'rev-1', text: '@coordinator @impl-4 ok' },
    { author: 'rev-1', text: 'thinking out loud' },
  ]
  const pane = await openGraph({ members: crew([...names, 'rev-1']), posts })
  const caption = []
  for (let k = 1; k <= posts.length; k += 1) {
    await reachedAt(pane, k)
    caption.push(routeOf(req(pane, '[data-replay-caption]')))
  }
  await click(req(pane, '[data-tab="board"]'))
  const board = posts.map((_, i) => routeOf(req(pane, `[data-board-feed] [data-seq="${i + 1}"]`)))
  assert.deepEqual(caption, board)
  const group = at(['impl-1', 'impl-2', 'impl-3', 'impl-5'])
  assert.deepEqual(board, [['→ @all'], ['→ @impl-1–3, 5, @rev-1', `${group} | ${group}`], ['→ @rev-1, @coordinator, @all'], null, ['→ @coordinator, @impl-4'], null])
})

test('the number counts who was there at that point: not the author, not who joined later, not who was retired', async () => {
  const members = [
    ...crew(['ana', 'bo', 'cy', 'dan', 'eve']),
    member('gone', { created_at: T, killed_at: T + 15, run_state: 'killed', status: 'done' }),
    member('late', { created_at: T + 25 }),
  ]
  const pane = await openGraph({ members, posts: [{ author: LEAD, text: '@all one' }, { author: 'ana', text: '@all two' }, { author: 'ana', text: '@all three' }] })
  const seen = []
  for (const k of [1, 2, 3]) {
    const { seen: words, heard } = await reachedAt(pane, k)
    seen.push([words, heard])
  }
  assert.deepEqual(seen, [
    ['Reached everyone · 6 Members', `Reached ${at(['ana', 'bo', 'cy', 'dan', 'eve', 'gone'])}`],
    ['Reached everyone · 5 Members', `Reached ${at(['bo', LEAD, 'cy', 'dan', 'eve'])}`],
    ['Reached everyone · 6 Members', `Reached ${at(['bo', LEAD, 'cy', 'dan', 'eve', 'late'])}`],
  ])
  await click(req(pane, '[data-tab="board"]'))
  assert.equal(absent(pane, '[data-replay-reached]'), true, 'the Board has no such line')
})
