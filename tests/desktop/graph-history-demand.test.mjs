// The Graph asks for the older posts of a long Board only when Mentions or Replay needs them.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent, act, button, cleanup, click, member, openPane, select, setDocumentHidden, settle, setup, textOf, type,
} from './harness.mjs'

const T = 1_800_000_000
const PENDING = 'Loading the full Board history. Replay starts right after.'
const PARTIAL = 'Replay is off: only part of the Board history is loaded.'
const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const view = (pane, name) => click(req(pane, `[data-graph-view="${name}"]`))
const slider = (pane) => req(pane, '[data-replay-slider]')
const pos = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')
const summary = (pane) => textOf(req(pane, '[data-graph-summary]'))
const note = (pane) => (absent(pane, '[data-replay-off]') ? null : textOf(req(pane, '[data-replay-off]')))
const playing = (pane) => ctrl(pane, 'play').getAttribute('aria-label') === 'Pause'
const pages = (env) => env.paths().filter((p) => p.includes('/messages')).length
const focused = (pane, el) => pane.ownerDocument.activeElement === el

const LONG = 'x'.repeat(119)
// A 120-character preview whose post is in the loaded tail, and one whose post is not.
const members = [
  member('coordinator', { role: 'coordinator', status: 'idle' }),
  member('impl-1', { state: 'waiting', waiting_on: ['verifier'] }),
  member('impl-2', { state: 'awaiting_verdict', waiting_on: ['coordinator'] }),
  member('impl-3', { state: 'accepted', status: 'done', last_post_seq: 498, last_post_preview: `y${LONG}` }),
  member('impl-4', { state: 'accepted', status: 'done', last_post_seq: 40, last_post_preview: `z${LONG}` }),
  member('verifier', { role: 'verifier', state: 'must_act', state_reason: 'unread_mention' }),
]
const plan = {
  goal: 'Ship',
  threads: [{ title: 'Build', tasks: [{ title: 'Work', owner: 'impl-1' }, { title: 'More', owner: 'impl-2' }, { title: 'Check', owner: 'verifier' }] }],
}

function longBoard(total = 500) {
  return Array.from({ length: total }, (_, i) => {
    const seq = i + 1
    if (seq === 40) return { author: 'impl-4', text: `z${LONG} and the rest of it` }
    if (seq === 498) return { author: 'impl-3', text: `y${LONG} and the rest of it` }
    if (seq === total) return { author: 'impl-1', text: '@verifier ready for review' }
    return seq % 2 ? { author: 'coordinator', text: `@impl-1 @impl-2 step ${seq}` } : { author: 'verifier', text: `@all step ${seq}` }
  })
}

/** The Graph tab of a 500-post Swarm made ten minutes before its first post, one post a minute. */
async function openGraph({ posts = longBoard(), language = 'en', before = async () => {}, ...swarm } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, plan, posts, ...swarm }] })
  cleanups.push(() => env.unload())
  const sw = env.backend.swarm('sw1')
  sw.created_at = T
  sw.posts.forEach((post, i) => {
    post.created_at = T + 600 + 60 * i
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await before(env, pane)
  env.clearCalls()
  await click(req(pane, '[data-tab="graph"]'))
  return { env, pane, sw }
}

/** Holds every `/messages` answer until `releaseAll()`. */
function hold(env) {
  const orig = env.backend.handle
  const held = []
  env.backend.handle = (path, opts) =>
    path.includes('/messages') ? new Promise((resolve) => held.push(() => resolve(orig(path, opts)))) : orig(path, opts)
  return {
    count: () => held.length,
    async releaseAll() {
      env.backend.handle = orig
      for (const go of held.splice(0)) go()
      await settle()
    },
  }
}

/** Fails every `/messages` request until `stop()`. */
function failPages(env) {
  const orig = env.backend.handle
  env.backend.handle = (path, opts) => {
    if (path.includes('/messages')) throw new Error('temporary failure')
    return orig(path, opts)
  }
  return { stop: () => (env.backend.handle = orig) }
}

/** Counts the animations of the Colony's beam dots, the Mentions pulses and the Replay dots. */
function captureMotion() {
  const proto = window.Element.prototype
  const orig = proto.animate
  const keys = []
  proto.animate = function animate() {
    for (const name of ['data-beam-dot', 'data-mentions-pulse', 'data-replay-dot']) {
      const key = this.getAttribute?.(name)
      if (key != null) keys.push(key)
    }
    return { cancel: () => {}, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => {
    if (orig === undefined) delete proto.animate
    else proto.animate = orig
  })
  return { take: () => keys.splice(0) }
}

async function poll(env) {
  await act(async () => env.liveIntervals().find((t) => t.ms !== 250).fn())
  await settle()
}

const FIRST_MOVES = {
  start: { press: (pane) => click(ctrl(pane, 'start')), at: '0', plays: false },
  back: { press: (pane) => click(ctrl(pane, 'back')), at: '499', plays: false },
  play: { press: (pane) => click(ctrl(pane, 'play')), at: '0', plays: true },
  seek: { press: (pane) => type(slider(pane), '123'), at: '123', plays: false },
}

// -- when the load starts ---------------------------------------------------------------------

test('opening the Graph on a 500-post Board asks for no older post, nor do the polls that follow', async () => {
  const { env, pane } = await openGraph()
  assert.equal(absent(pane, '[data-colony-map]'), false)
  assert.match(summary(pane), /^500 posts in /)
  await env.tick()
  await env.tick()
  assert.deepEqual([pages(env), note(pane), ctrl(pane, 'play').getAttribute('aria-disabled')], [0, null, null])
  assert.deepEqual([slider(pane).max, slider(pane).value, slider(pane).hasAttribute('disabled')], ['500', '500', false])
})

for (const [name, { press, at, plays }] of Object.entries(FIRST_MOVES)) {
  test(`the first ${name} loads the history once and then does what was asked`, async () => {
    const { env, pane } = await openGraph()
    const held = hold(env)
    await press(pane)
    assert.deepEqual([held.count(), note(pane), pos(pane)], [1, PENDING, null], 'the map stays live while it loads')
    assert.equal(summary(pane), '500 posts in 8 h 29 min')
    // More presses and view switches join the load that runs.
    await press(pane)
    for (const other of ['start', 'back', 'play']) await click(ctrl(pane, other))
    await view(pane, 'mentions')
    await view(pane, 'colony')
    assert.equal(held.count(), 1)

    await held.releaseAll()
    assert.deepEqual([pages(env), note(pane), pos(pane), playing(pane)], [3, null, at, plays])
    env.clearCalls()
    await view(pane, 'mentions')
    await view(pane, 'colony')
    await click(ctrl(pane, 'live'))
    await press(pane)
    assert.equal(pages(env), 0, 'a complete history is never asked again')
  })
}

test('Mentions loads the history once, and switching back and forth does not restart it', async () => {
  const { env, pane } = await openGraph()
  const held = hold(env)
  await view(pane, 'mentions')
  assert.equal(held.count(), 1)
  await view(pane, 'colony')
  await view(pane, 'mentions')
  assert.equal(held.count(), 1)
  await held.releaseAll()
  assert.deepEqual([pages(env), req(pane, '[data-mentions-graph]').getAttribute('data-partial')], [3, null])
})

test('Next post and Follow at the live end ask for nothing', async () => {
  const { env, pane } = await openGraph()
  await click(ctrl(pane, 'forward'))
  await click(ctrl(pane, 'live'))
  assert.deepEqual([pages(env), pos(pane)], [0, null])
})

// -- one press of Play ------------------------------------------------------------------------

test('one press of Play says what happens, keeps focus on Play, and plays once the history is in', async () => {
  for (const [language, words] of [
    ['en', PENDING],
    ['pt-BR', 'Carregando todo o histórico do Board. O replay começa em seguida.'],
  ]) {
    const { env, pane } = await openGraph({ language })
    const held = hold(env)
    ctrl(pane, 'play').focus()
    await click(ctrl(pane, 'play'))
    assert.equal(note(pane), words)
    assert.deepEqual(
      ['start', 'back', 'play', 'forward', 'live'].map((name) => ctrl(pane, name).getAttribute('aria-disabled')),
      ['true', 'true', 'true', 'true', null],
    )
    assert.equal(focused(pane, ctrl(pane, 'play')), true)
    await held.releaseAll()
    assert.deepEqual([pos(pane), focused(pane, ctrl(pane, 'play'))], ['0', true])
    await env.advance(300)
    assert.equal(pos(pane), '1')
    await env.advance(1400)
    assert.equal(pos(pane), '2')
    await cleanup()
  }
})

test('Play pressed while Mentions loads the history waits for that load', async () => {
  const { env, pane } = await openGraph()
  const held = hold(env)
  await view(pane, 'mentions')
  assert.equal(note(pane), null, 'Mentions says by itself that it loads')
  await click(ctrl(pane, 'play'))
  assert.deepEqual([held.count(), note(pane)], [1, PENDING])
  await held.releaseAll()
  assert.deepEqual([pos(pane), playing(pane)], ['0', true])
})

test('a slider drag keeps its slider and lands on its last value', async () => {
  const { env, pane } = await openGraph()
  const held = hold(env)
  slider(pane).focus()
  await type(slider(pane), '480')
  await type(slider(pane), '310')
  await type(slider(pane), '222')
  assert.deepEqual([held.count(), slider(pane).value, slider(pane).max, slider(pane).hasAttribute('disabled')], [1, '222', '500', false])
  assert.equal(focused(pane, slider(pane)), true)
  await held.releaseAll()
  assert.deepEqual([pos(pane), slider(pane).value, focused(pane, slider(pane))], ['222', '222', true])
})

test('Follow gives the waiting move up, and the load goes on', async () => {
  const { env, pane } = await openGraph()
  const held = hold(env)
  await click(ctrl(pane, 'play'))
  await click(ctrl(pane, 'live'))
  assert.equal(note(pane), 'Loading full Board history…')
  await held.releaseAll()
  assert.deepEqual([pos(pane), note(pane), playing(pane), pages(env)], [null, null, false, 3])
})

test('a hidden pane loads on, and Play starts when the pane is back', async () => {
  const { env, pane } = await openGraph()
  const held = hold(env)
  await click(ctrl(pane, 'play'))
  await setDocumentHidden(true)
  await held.releaseAll()
  assert.deepEqual([pos(pane), env.liveTimeouts().length], [null, 0], 'nothing plays out of sight')
  await setDocumentHidden(false)
  assert.deepEqual([pos(pane), playing(pane)], ['0', true])
})

test('a closed Swarm loads and plays the same way', async () => {
  const { env, pane } = await openGraph({ state: 'closed' })
  assert.equal(pages(env), 0)
  await click(ctrl(pane, 'play'))
  assert.deepEqual([pages(env), pos(pane), playing(pane)], [3, '0', true])
})

// -- a load that ends early -------------------------------------------------------------------

test('a failed page offers Retry in the Colony, and Retry loads the rest and then plays', async () => {
  const { env, pane } = await openGraph()
  const failure = failPages(env)
  ctrl(pane, 'play').focus()
  await click(ctrl(pane, 'play'))
  assert.equal(note(pane), `${PARTIAL} Retry`)
  assert.deepEqual([ctrl(pane, 'play').getAttribute('aria-disabled'), slider(pane).hasAttribute('disabled'), pos(pane)], ['true', true, null])
  assert.equal(focused(pane, ctrl(pane, 'play')), true, 'focus did not move')
  await click(ctrl(pane, 'play'))
  assert.equal(pos(pane), null, 'a partial history does not play')

  failure.stop()
  const held = hold(env)
  const retry = button(req(pane, '[data-replay-off]'), 'Retry')
  retry.focus()
  await click(retry)
  assert.deepEqual([held.count(), note(pane), focused(pane, req(pane, '[data-replay-off]'))], [1, PENDING, true])
  await held.releaseAll()
  assert.deepEqual([pos(pane), playing(pane), focused(pane, ctrl(pane, 'play'))], ['0', true, true])
})

test('a Retry that fails again puts focus on the new Retry', async () => {
  const { env, pane } = await openGraph()
  failPages(env)
  await click(ctrl(pane, 'start'))
  const retry = button(req(pane, '[data-replay-off]'), 'Retry')
  retry.focus()
  await click(retry)
  assert.equal(focused(pane, button(req(pane, '[data-replay-off]'), 'Retry')), true)
})

test('a seek that fails keeps the slider and its focus', async () => {
  const { env, pane } = await openGraph()
  const failure = failPages(env)
  slider(pane).focus()
  await type(slider(pane), '300')
  await type(slider(pane), '200')
  assert.deepEqual([note(pane), slider(pane).value, focused(pane, slider(pane))], [`${PARTIAL} Retry`, '200', true])
  failure.stop()
  await click(button(req(pane, '[data-replay-off]'), 'Retry'))
  assert.equal(pos(pane), '200')
})

test('the page limit offers Load more in the Colony; in Mentions its own row has the only button', async () => {
  const { env, pane } = await openGraph()
  const orig = env.backend.handle
  env.backend.handle = (path, opts) => {
    if (!path.includes('/messages')) return orig(path, opts)
    const url = new URL(path, 'http://plugin.invalid')
    url.searchParams.set('limit', '1')
    return orig(`${url.pathname}${url.search}`, opts)
  }
  await click(ctrl(pane, 'back'))
  assert.equal(note(pane), `${PARTIAL} Load more`)
  await view(pane, 'mentions')
  assert.deepEqual([note(pane), textOf(req(pane, '[data-mentions-status]'))], [PARTIAL, 'Showing partial history: page limit reached. Load more'])
  await view(pane, 'colony')
  env.backend.handle = orig
  await click(button(req(pane, '[data-replay-off]'), 'Load more'))
  assert.equal(pos(pane), '499')
})

test('a load that the Board search left unfinished says nothing here and does not stop the first Play', async () => {
  let failure
  const { env, pane } = await openGraph({
    before: async (env, pane) => {
      failure = failPages(env)
      await click(req(pane, '[data-tab="board"]'))
      await type(req(pane, '[data-board-search]'), 'needle')
    },
  })
  failure.stop()
  assert.deepEqual([pages(env), note(pane), ctrl(pane, 'play').getAttribute('aria-disabled')], [0, null, null])
  await click(ctrl(pane, 'play'))
  assert.deepEqual([pos(pane), playing(pane)], ['0', true])
})

for (const shown of ['mentions', 'colony']) {
  test(`a gap that opens in a complete history loads when ${shown === 'mentions' ? 'Mentions shows it' : 'Replay needs it'}`, async () => {
    const { env, pane } = await openGraph()
    await view(pane, 'mentions')
    await view(pane, shown)
    env.clearCalls()
    // The newest 200 posts come alone, as after a long time out of sight.
    env.backend.addPosts('sw1', 350)
    const orig = env.backend.handle
    env.backend.handle = (path, opts) =>
      path.startsWith('/swarms/sw1?') ? env.backend.detail(env.backend.swarm('sw1'), new URLSearchParams({ tail: '200' })) : orig(path, opts)
    await poll(env)
    if (shown === 'colony') {
      assert.deepEqual([pages(env), note(pane)], [0, null], 'the Colony does not need them')
      await click(ctrl(pane, 'back'))
      assert.equal(pos(pane), '849')
    } else {
      assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
    }
    assert.equal(pages(env), 2, 'the missing posts are asked for')
  })
}

// -- the live Colony says the same before and after -------------------------------------------

/** Every fact the live Colony shows, one string each. */
function colonyFacts(pane) {
  const all = (sel, read) => [...pane.querySelectorAll(sel)].map(read)
  const marker = req(pane, '[data-colony-map] marker').id
  return {
    summary: summary(pane),
    hub: all('[data-colony-hub-line]', textOf),
    cells: all('[data-colony-cell]', (el) => `${el.getAttribute('data-colony-cell')} ${el.getAttribute('data-colony-tint')} ${textOf(el)}`),
    ants: all('[data-colony-ant]', (el) => `${el.title} ${el.querySelector('[data-ant]').outerHTML}`),
    waits: all('[data-waiting-link]', (el) => `${el.getAttribute('data-waiting-link')} ${el.getAttribute('data-link-count')} ${el.getAttribute('d')}`),
    beams: all('[data-beam]', (el) => `${el.getAttribute('data-beam')} #${el.getAttribute('data-beam-seq')} ${el.getAttribute('data-link-count')}`),
    card: all('[data-colony-card-row]', (el) => `${textOf(el)} ${[...el.querySelectorAll('[title]')].map((x) => x.title).join('|')}`),
    map: req(pane, '[data-colony-map]').outerHTML.replaceAll(marker, 'marker'),
  }
}

/** The facts with no cell open, and with each job cell open in turn. */
async function allColonyFacts(pane) {
  const facts = { closed: colonyFacts(pane) }
  for (const btn of [...pane.querySelectorAll('[data-colony-cell-btn]')]) {
    const id = btn.getAttribute('data-colony-cell-btn')
    if (id === 'hub') continue
    await click(btn)
    facts[id] = colonyFacts(pane)
    await click(btn)
  }
  return facts
}

for (const language of ['en', 'pt-BR']) {
  for (const state of ['active', 'closed']) {
    test(`the live Colony of a 500-post Swarm shows the same facts with the tail and with the full history (${state}, ${language})`, async () => {
      const motion = captureMotion()
      const { env, pane } = await openGraph({ state, language })
      const tail = await allColonyFacts(pane)
      assert.equal(pages(env), 0)
      const cards = Object.values(tail).flatMap((facts) => facts.card)
      assert.deepEqual([tail.closed.beams, tail.closed.waits.length, tail.closed.hub.length], [[], state === 'closed' ? 0 : 2, state === 'closed' ? 0 : 1])
      assert.equal(cards.length, 5)
      // The whole last post is read only from the loaded tail; one that is older keeps the engine's preview.
      assert.deepEqual(['and the rest of it', 'yxxx', 'zxxx'].map((words) => cards.filter((row) => row.includes(words)).length), [1, 1, 1])

      // Follow right after the first page is asked: the full history arrives and the map stays live.
      const held = hold(env)
      await click(ctrl(pane, 'start'))
      await click(ctrl(pane, 'live'))
      await held.releaseAll()
      assert.equal(pages(env), 3)
      assert.deepEqual(await allColonyFacts(pane), tail, 'after the load')

      await click(req(pane, '[data-tab="history"]'))
      await click(req(pane, '[data-tab="graph"]'))
      assert.deepEqual(await allColonyFacts(pane), tail, 'opened again on the full history')
      assert.deepEqual(motion.take(), [], 'no dot moves for a post that was already there')
    })
  }
}

test('elapsed time counts from the start of the Swarm in every state of the history', async () => {
  const { env, pane } = await openGraph()
  assert.equal(summary(pane), '500 posts in 8 h 29 min')
  await click(ctrl(pane, 'start'))
  await click(ctrl(pane, 'live'))
  assert.equal(pages(env), 3)
  assert.equal(summary(pane), '500 posts in 8 h 29 min')
  // The Replay position still counts from the first post.
  await click(ctrl(pane, 'back'))
  await click(ctrl(pane, 'forward'))
  assert.match(summary(pane), /\(\+8 h 19 min/)
})

test('a new post beams once, also when it comes while the history loads, and the end of the load fires nothing', async () => {
  const motion = captureMotion()
  const { env, pane, sw } = await openGraph()
  const held = hold(env)
  await click(ctrl(pane, 'start'))
  await click(ctrl(pane, 'live'))
  env.backend.addPost('sw1', { author: 'verifier', text: '@impl-1 found one' })
  sw.posts.at(-1).created_at = T + 40_000
  await poll(env)
  assert.deepEqual(motion.take(), ['verifier->impl-1'])
  await held.releaseAll()
  assert.deepEqual(motion.take(), [])
  assert.deepEqual([...pane.querySelectorAll('[data-beam]')].map((el) => el.getAttribute('data-beam-seq')), ['501'])
})

test('the end of a load pulses nothing in Mentions', async () => {
  const motion = captureMotion()
  const { env, pane } = await openGraph()
  const held = hold(env)
  await view(pane, 'mentions')
  await click(req(pane, '[data-mentions-toggle="expand-all"]'))
  await held.releaseAll()
  assert.equal(req(pane, '[data-mentions-graph]').getAttribute('data-partial'), null)
  assert.deepEqual([motion.take(), pane.querySelectorAll('[data-mentions-pulse]').length], [[], 0])
  await select(req(pane, '[data-replay-speed]'), '2')
  assert.deepEqual(motion.take(), [])
})
