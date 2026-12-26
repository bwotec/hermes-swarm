// Posts that arrive during a Replay join it, and nobody on the map moves for them. Never pass a DOM node, document or
// window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { mockGraphWidth } from './colony-port.mjs'
import { PLUGIN_PATH, act, cleanup, click, member, openPane, settle, setup, showRetired, type } from './harness.mjs'
import { recording } from './mentions-rows-616-checks.mjs'
import { captureMotion } from './motion.mjs'

const { mentionsBelowRing, mentionsLayout } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const LEAD = 'coordinator'
const T = 1_799_990_000
const req = (root, sel) => { const el = root.querySelector(sel); if (!el) throw new Error(`missing element: ${sel}`); return el }
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const tab = (pane, id) => click(req(pane, `[data-tab="${id}"]`))
const view = (pane, id) => click(req(pane, `[data-graph-view="${id}"]`))
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const at = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')
const total = (pane) => req(pane, '[data-replay-slider]').max
const playLabel = (pane) => ctrl(pane, 'play').getAttribute('aria-label')
const seen = (pane) => [at(pane), total(pane), playLabel(pane)]
const caption = (pane) => req(pane, '[data-replay-caption]').getAttribute('data-seq')

const crew = () => [member(LEAD, { role: LEAD, created_at: T, option_hint: null }), member('a', { created_at: T, option_hint: 'code' }), member('b', { created_at: T, option_hint: 'review' })]
const talk = (count) => Array.from({ length: count }, (_, i) => ({ author: i % 2 ? 'a' : 'b', text: `@${i % 2 ? 'b' : 'a'} step ${i + 1}`, created_at: T + 60 * (i + 1) }))

async function openGraph({ members = crew(), posts = talk(30), width = 380, language = 'en', ...rest } = {}) {
  const stage = mockGraphWidth(width, cleanups)
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts, ...rest }, { id: 'sw2', title: 'Other', members: crew(), posts: talk(3) }] })
  cleanups.push(() => env.unload())
  env.backend.swarm('sw1').posts.forEach((post, i) => { post.created_at = posts[i].created_at })
  const pane = await openPane(env)
  await openSwarm(env, pane, 'sw1')
  await showRetired(pane)
  await stage.resize(width)
  return { env, pane, stage }
}
async function openSwarm(env, pane, id) {
  await click(req(pane, `[data-swarm-row="${id}"]`))
  await env.tick()
  await tab(pane, 'graph')
}
const toList = (pane) => click([...pane.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Swarms' || el.getAttribute('aria-label') === 'Swarms'))
async function poll(env) {
  await act(async () => env.liveIntervals().find((timer) => timer.ms > 1000).fn())
  await settle()
}
/** One post in the store; the next poll brings it. */
function say(env, author, text, second = null) {
  const { posts } = env.backend.swarm('sw1')
  env.backend.addPost('sw1', { author, text })
  posts.at(-1).created_at = second ?? posts.at(-2).created_at + 60
}
/** `names` enter the Swarm, each with the brief of the Lead. */
function join(env, names, over = {}) {
  const swarm = env.backend.swarm('sw1')
  const second = swarm.posts.at(-1).created_at + 60
  env.backend.setMembers('sw1', [...swarm.members, ...names.map((name) => member(name, { created_at: second, ...over }))])
  for (const name of names) say(env, LEAD, `@${name} start`, second)
}
const news = async (env, count) => { for (let i = 0; i < count; i += 1) say(env, i % 2 ? 'a' : 'b', `@${i % 2 ? 'b' : 'a'} news`); await poll(env) }

// -- the total, the position and the end ------------------------------------------------------

for (const shown of ['colony', 'mentions']) {
  test(`five posts that arrive during a Replay of thirty join it, and playback goes on to the last (${shown})`, async () => {
    const { env, pane } = await openGraph()
    await view(pane, shown)
    await seek(pane, 20)
    await click(ctrl(pane, 'play'))
    await news(env, 5)
    assert.deepEqual([...seen(pane), caption(pane)], ['20', '35', 'Pause', '20'])
    for (let k = 21; k <= 35; k += 1) {
      await env.advance(1400)
      assert.equal(caption(pane), String(k))
    }
    assert.deepEqual(seen(pane), ['35', '35', 'Play'])
    assert.equal(ctrl(pane, 'live').getAttribute('aria-pressed'), 'false', 'the end is not the present')
  })
}

test('a poll with news does not delay the step that waits', async () => {
  const { env, pane } = await openGraph()
  await seek(pane, 10)
  await click(ctrl(pane, 'play'))
  await env.advance(200)
  await news(env, 1)
  await env.advance(99)
  assert.equal(at(pane), '10')
  await env.advance(1)
  assert.equal(at(pane), '11')
})

test('posts join a paused Replay, which stays at its post and paused', async () => {
  const { env, pane } = await openGraph()
  for (const k of [0, 8]) {
    await seek(pane, k)
    const before = Number(total(pane))
    await news(env, 2)
    await env.advance(60_000)
    assert.deepEqual(seen(pane), [String(k), String(before + 2), 'Play'])
  }
})

test('posts that arrive while another tab is open join on the way back', async () => {
  const { env, pane } = await openGraph()
  await seek(pane, 8)
  await click(ctrl(pane, 'play'))
  await tab(pane, 'board')
  await news(env, 5)
  await env.advance(60_000)
  await tab(pane, 'graph')
  assert.deepEqual([...seen(pane), caption(pane)], ['8', '35', 'Play', '8'])
})

test('a Replay that stopped at its end does not start by itself, and Play goes on with the new posts', async () => {
  const { env, pane } = await openGraph()
  await seek(pane, 29)
  await click(ctrl(pane, 'play'))
  await env.advance(1400)
  assert.deepEqual(seen(pane), ['30', '30', 'Play'])
  await news(env, 2)
  await env.advance(60_000)
  assert.deepEqual(seen(pane), ['30', '32', 'Play'])
  await click(ctrl(pane, 'play'))
  assert.deepEqual(seen(pane), ['30', '32', 'Pause'])
  await env.advance(1400)
  assert.equal(at(pane), '31')
  await env.advance(1400)
  assert.deepEqual(seen(pane), ['32', '32', 'Play'])
  await click(ctrl(pane, 'play'))
  assert.equal(at(pane), '0', 'without news Play starts again, as before')
})

test('Follow goes to the present, with the posts that joined', async () => {
  const { env, pane } = await openGraph()
  await seek(pane, 8)
  await news(env, 5)
  await click(ctrl(pane, 'live'))
  assert.deepEqual([at(pane), total(pane), ctrl(pane, 'live').getAttribute('aria-pressed')], [null, '35', 'true'])
})

test('an arrival starts nothing again on the post that is on screen', async () => {
  const motion = captureMotion(cleanups)
  for (const shown of ['colony', 'mentions']) {
    const { env, pane } = await openGraph()
    await view(pane, shown)
    await seek(pane, 8)
    assert.ok(motion.take().length > 0, shown)
    await news(env, 2)
    assert.deepEqual([at(pane), motion.take()], ['8', []], shown)
    await view(pane, shown === 'colony' ? 'mentions' : 'colony')
    motion.take()
    await view(pane, shown)
    assert.deepEqual(motion.take(), [], `back in ${shown}`)
    await cleanup()
  }
})

test('the state of a Member that changes without a post leaves the past frame alone', async () => {
  const { env, pane } = await openGraph()
  await seek(pane, 8)
  const before = req(pane, '[data-colony-map]').innerHTML
  env.backend.setMembers('sw1', env.backend.swarm('sw1').members.map((m) => (m.name === 'a' ? { ...m, status: 'done', run_state: 'stopped' } : m)))
  await poll(env)
  assert.ok(req(pane, '[data-colony-map]').innerHTML === before)
})

test('many posts while another Swarm was open: the place shows at once, the gap loads, then they join', async () => {
  const { env, pane } = await openGraph({ posts: talk(500) })
  await seek(pane, 8)
  assert.equal(at(pane), '8')
  await toList(pane)
  await openSwarm(env, pane, 'sw2')
  for (let i = 0; i < 450; i += 1) say(env, 'a', '@b more')
  const pages = []
  const answer = env.backend.handle
  env.backend.handle = (path, opts) => {
    if (/before_seq=/.test(path)) pages.push(at(pane))
    // The newest 200 posts come alone, as after a long time away.
    return path.startsWith('/swarms/sw1?') ? env.backend.detail(env.backend.swarm('sw1'), new URLSearchParams({ tail: '200' })) : answer(path, opts)
  }
  await toList(pane)
  await openSwarm(env, pane, 'sw1')
  await poll(env)
  assert.deepEqual([...seen(pane), caption(pane)], ['8', '950', 'Play', '8'])
  assert.ok(pages.length > 0 && pages.every((k) => k === null || k === '8'), String(pages))
})

test('a Board that went back starts live, without an error', async () => {
  for (const keep of [4, 20]) {
    const { env, pane } = await openGraph()
    await seek(pane, 8)
    env.backend.swarm('sw1').posts.splice(keep)
    env.backend.swarm('sw1').rev += 1
    await poll(env)
    assert.deepEqual([at(pane), total(pane), playLabel(pane)], [null, String(keep), 'Play'], `${keep} posts left`)
    await seek(pane, 2)
    assert.equal(caption(pane), '2')
    await cleanup()
  }
})

// -- nobody moves -----------------------------------------------------------------------------

const box = (el) => ['left', 'top', 'width', 'height'].map((side) => el.style[side]).join()
const boxes = (pane, attribute) => new Map([...pane.querySelectorAll(`[${attribute}]`)].map((el) => [el.getAttribute(attribute), box(el)]))
const here = (pane) => boxes(pane, 'data-mentions-node')
const later = (pane) => boxes(pane, 'data-mentions-later')
const moved = (before, now) => [...before].filter(([name, place]) => now.get(name) !== place).map(([name]) => name)
const atEnd = (pane) => ctrl(pane, 'forward').getAttribute('aria-disabled') === 'true'

/** Steps to the end. Says who moved, and who joined at another place than the dimmed one before. */
async function walk(pane) {
  const wrong = []
  let [before, places] = [here(pane), later(pane)]
  while (!atEnd(pane)) {
    await click(ctrl(pane, 'forward'))
    const now = here(pane)
    for (const name of moved(before, now)) wrong.push(`post ${at(pane)}: ${name} moved`)
    for (const [name, place] of now) if (!before.has(name) && places.get(name) !== place) wrong.push(`post ${at(pane)}: ${name} joined at ${place}, dimmed at ${places.get(name)}`)
    ;[before, places] = [now, later(pane)]
  }
  return wrong
}

for (const [mode, tape, width] of [['ring', { members: crew(), posts: talk(12) }, 380], ['rows', recording(13), 380], ['rows', recording(24), 720]]) {
  test(`Members that join during the Replay move no name, and stand where their dimmed place was (${mode}, ${width} px)`, async () => {
    const { env, pane } = await openGraph({ members: tape.members ?? tape.roster, posts: tape.posts, width })
    await view(pane, 'mentions')
    assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), mode)
    await seek(pane, tape.posts.length - 1)
    const start = here(pane)
    // A long job that none had before, and more Members than the map had places for.
    for (const names of [['n1'], ['n2', 'n3', 'n4'], Array.from({ length: 14 }, (_, i) => `n${i + 5}`)]) {
      const [placed, dimmed] = [here(pane), later(pane)]
      join(env, names, { option_hint: 'custom-release-operator' })
      say(env, names[0], `@${LEAD} here`)
      await poll(env)
      assert.deepEqual([moved(placed, here(pane)), moved(dimmed, later(pane))], [[], []], `${names[0]} is in the Swarm`)
    }
    assert.deepEqual(await walk(pane), [])
    assert.deepEqual([moved(start, here(pane)), here(pane).size], [[], start.size + 18])
  })
}

for (const width of [306, 380, 520, 720]) {
  test(`arrows to and from the names below the ring move no name of it (${width} px)`, async () => {
    const { env, pane } = await openGraph({ posts: talk(12), width })
    await view(pane, 'mentions')
    await seek(pane, 12)
    const names = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']
    join(env, names, { option_hint: 'design' })
    for (const name of names) {
      say(env, name, `@${LEAD} @a @b here`)
      for (const from of [LEAD, 'a', 'b']) say(env, from, `@${name} thanks`)
    }
    await poll(env)
    assert.deepEqual(await walk(pane), [])
    assert.equal(pane.querySelectorAll('[data-mentions-edge]').length, 38)
  })
}

test('the names below a ring stand in rows, on no other name and inside the map, at every width', () => {
  const wrong = []
  let checked = 0
  for (let width = 250; width <= 900; width += 7) {
    for (const count of [1, 2, 5, 9]) {
      const ring = mentionsLayout(Array.from({ length: count }, (_, i) => `r${i}`), width)
      if (ring.mode !== 'ring') continue
      for (const late of [1, 2, 7, 30]) {
        const { nodes, height } = mentionsBelowRing(ring, Array.from({ length: late }, (_, i) => `n${i}`))
        checked += 1
        if (JSON.stringify(nodes.slice(0, count)) !== JSON.stringify(ring.nodes)) wrong.push(`${width}/${count}/${late}: the ring changed`)
        nodes.forEach((a, i) => {
          if (a.x < 0 || a.x + a.w > width || a.y + a.h > height) wrong.push(`${width}/${count}/${late}: ${a.name} is outside`)
          for (const b of nodes.slice(i + 1)) if (a.x < b.x + b.w + 8 && b.x < a.x + a.w + 8 && a.y < b.y + b.h + 8 && b.y < a.y + a.h + 8) wrong.push(`${width}/${count}/${late}: ${a.name} on ${b.name}`)
        })
      }
    }
  }
  assert.deepEqual([wrong.slice(0, 5), checked > 900], [[], true])
})

test('a second Member of a job, which gives the first one a number, widens no box', async () => {
  const tape = recording(13)
  const members = tape.roster.map((m, i) => ({ ...m, ...(i ? { option_hint: i === 4 ? 'research' : 'qa' } : {}) }))
  const { env, pane } = await openGraph({ members, posts: tape.posts, width: 520 })
  await view(pane, 'mentions')
  assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-layout'), 'rows')
  await seek(pane, tape.posts.length)
  const placed = here(pane)
  join(env, ['n1'], { option_hint: 'research' })
  await poll(env)
  assert.ok([...pane.querySelectorAll('[data-mentions-node]')].some((el) => el.textContent === 'Researcher 1'))
  assert.deepEqual([moved(placed, here(pane)), await walk(pane)], [[], []])
})

test('a Member that is on the map stays there when a post of its own second is the first to name it', async () => {
  const second = T + 2000
  const { env, pane } = await openGraph({ members: [...crew(), member('x', { created_at: second })], posts: [...talk(12), { author: LEAD, text: 'next', created_at: second }] })
  await view(pane, 'mentions')
  await seek(pane, 13)
  const placed = here(pane)
  assert.ok(placed.has('x'))
  say(env, LEAD, '@x start', second)
  await poll(env)
  assert.deepEqual(moved(placed, here(pane)), [])
})

test('a silent Member that posts for the first time during the Replay moves nobody', async () => {
  const members = [...crew(), member('quiet', { created_at: T }), member('shy', { created_at: T })]
  const { env, pane } = await openGraph({ members, posts: talk(12) })
  await view(pane, 'mentions')
  await seek(pane, 8)
  const placed = here(pane)
  say(env, 'shy', '@a hello')
  say(env, 'quiet', '@b hello')
  await poll(env)
  assert.deepEqual([placed.size, moved(placed, here(pane))], [5, []])
  assert.deepEqual(await walk(pane), [])
})

test('a new width lays the map out again, with everybody on it', async () => {
  const { env, pane, stage } = await openGraph({ posts: talk(12) })
  await view(pane, 'mentions')
  await seek(pane, 12)
  join(env, ['n1', 'n2'])
  await poll(env)
  await seek(pane, 14)
  const [wide, count] = [here(pane), here(pane).size]
  await stage.resize(720)
  assert.deepEqual([count, here(pane).size, moved(wide, here(pane)).length > 0], [5, 5, true])
  await stage.resize(380)
  assert.deepEqual(moved(wide, here(pane)), [])
})

const cells = (pane) => [...pane.querySelectorAll('[data-colony-cell]')].map((el) => el.getAttribute('data-colony-cell'))
const colony = (pane) => req(pane, '[data-colony-map]').innerHTML

test('in the Colony a new job gets its cell with its first Member, and the cells before it keep their order', async () => {
  const { env, pane } = await openGraph({ posts: talk(12), width: 720 })
  await seek(pane, 12)
  const [map, before] = [colony(pane), cells(pane)]
  // Without the rule the second one stands between the two jobs that are there, and before the first new one.
  join(env, ['n1'], { option_hint: 'audit' })
  join(env, ['n2'], { option_hint: 'frontend' })
  await poll(env)
  assert.equal(total(pane), '14')
  assert.ok(colony(pane) === map, 'nothing changes before the first of them has joined')
  await seek(pane, 13)
  const one = cells(pane)
  assert.deepEqual([one.slice(0, before.length), one.length], [before, before.length + 1])
  await seek(pane, 14)
  const two = cells(pane)
  assert.deepEqual([two.slice(0, one.length), two.length], [one, one.length + 1])
  await seek(pane, 12)
  assert.ok(colony(pane) === map, 'and back')
})

// -- the same as a Replay that begins now -----------------------------------------------------

/** What the map says at each point, without the places. */
async function facts(pane, from) {
  const out = []
  const all = (sel, read) => [...pane.querySelectorAll(sel)].map(read).sort()
  // Back from the end, so that no point is drawn from the one before it.
  for (let k = Number(total(pane)); k >= from; k -= 1) {
    await seek(pane, k)
    const mentions = all('[data-mentions-edge]', (el) => `${el.getAttribute('data-mentions-edge')} ${el.getAttribute('data-current') ?? ''} ${el.getAttribute('stroke-width')}`)
    const posts = all('[data-mentions-node]', (el) => `${el.getAttribute('data-mentions-node')} ${el.getAttribute('aria-label') ?? el.title}`)
    await view(pane, 'colony')
    const ants = all('[data-colony-ant]', (el) => `${el.title} ${el.getAttribute('data-replay-state')}`)
    await view(pane, 'mentions')
    out.push({ k, mentions, posts, ants })
  }
  return out
}

test('at every point the map says the same as in a Replay that begins with all the posts', async () => {
  const { env, pane } = await openGraph({ posts: [...talk(99), { author: LEAD, text: '@all sync', created_at: T + 6000 }], verdicts: [] })
  await view(pane, 'mentions')
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  await seek(pane, 4)
  const swarm = env.backend.swarm('sw1')
  // Replay keeps what it had counted up to post 100. In the second of that post one enters and one retires, which the posts to everyone before them have to notice.
  env.backend.setMembers('sw1', [...swarm.members.map((m) => (m.name === 'b' ? { ...m, killed_at: T + 6000, run_state: 'killed', status: 'done' } : m)), member('n1', { created_at: T + 6000, option_hint: 'design' })])
  say(env, LEAD, '@n1 start', T + 6000)
  await poll(env)
  join(env, ['n2', 'n3'], { option_hint: 'qa' })
  say(env, 'n2', '@n3 @a hello')
  await poll(env)
  say(env, LEAD, '@all done?')
  say(env, 'n3', `[done] @${LEAD} all of it`)
  await poll(env)
  const grown = await facts(pane, 98)
  assert.equal(grown.length, 9)
  await click(ctrl(pane, 'live'))
  await click(ctrl(pane, 'start'))
  assert.deepEqual(await facts(pane, 98), grown)
})
