// The Team strip: two rows of tiles before a worker is hidden, what a Member said last on its tile, and an unread
// count that is loud only for a Member that must act.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

const undo = []
afterEach(async () => {
  for (const fn of undo.splice(0).reverse()) fn()
  await cleanup()
})

const req = (root, selector) => {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing ${selector}`)
  return el
}
const lead = member('coordinator', { role: 'coordinator' })
const crew = (count) => Array.from({ length: count }, (_, i) => member(`code-${i + 1}`))

/** A ResizeObserver whose `resize(width)` reports the content width of the strip, as a browser does. */
function stripObserver() {
  const before = globalThis.ResizeObserver
  const live = new Set()
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback
    }
    observe(el) {
      this.el = el
      live.add(this)
    }
    unobserve() {}
    disconnect() {
      live.delete(this)
    }
  }
  globalThis.ResizeObserver = window.ResizeObserver = FakeResizeObserver
  undo.push(() => (globalThis.ResizeObserver = window.ResizeObserver = before))
  return (width) =>
    act(async () => {
      for (const it of live) if (it.el.hasAttribute('data-team-row')) it.callback([{ target: it.el, contentRect: { width } }])
    })
}

async function openOverview({ members, posts = [], state = 'active', language = 'en' }) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: [lead, ...members], posts, state }] })
  undo.push(() => env.unload())
  const pane = await openPane(env)
  await click(req(pane, '[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, pane }
}
const tile = (pane, name) => req(pane, `[data-team-tile="${name}"]`)
const names = (pane) => [...pane.querySelectorAll('[data-team-tile]')].map((el) => el.dataset.teamTile).filter((name) => name !== 'all')
const hidden = (pane) => {
  const more = pane.querySelector('[data-team-more]')
  return more ? Number(textOf(more).match(/\+(\d+)/)[1]) : 0
}
const px = (value) => Number(/^(\d+(?:\.\d+)?)px$/.exec(value)[1])

const itemsOf = (pane) => [...pane.querySelectorAll('[data-team-tile], [data-team-more]')]
/** The styles a browser lays the strip out by: it wraps, and every item has one fixed width. */
function stripStyle(pane) {
  const strip = req(pane, '[data-team-row]')
  assert.equal(strip.style.flexWrap, 'wrap')
  const sizes = new Set(itemsOf(pane).flatMap((el) => [el.style.width, el.style.minWidth]))
  assert.equal(sizes.size, 1, 'every item has one fixed width')
  return { size: px([...sizes][0]), gap: px(strip.style.gap) }
}
/** The rows of the strip in `width` px of content. */
function rowsOf(pane, width, { size, gap } = stripStyle(pane)) {
  const items = itemsOf(pane)
  const perRow = Math.max(1, Math.floor((width + gap) / (size + gap)))
  return { perRow, rows: Math.ceil(items.length / perRow), items: items.length, last: items.at(-1).hasAttribute('data-team-more') }
}
/** The workers the strip showed before it had a second row, at the same content width. */
function shownInOneRow(width, count) {
  const slots = Math.max(2, Math.floor((width - 4 + 8) / 62))
  return count > Math.max(1, slots - 1) ? Math.max(1, slots - 2) : count
}

// The content of the strip in a pane of `pane` px: its padding and the strip's own.
const stripIn = (pane) => pane - 2 * 0.75 * 15.5 - 4

// -- two rows -----------------------------------------------------------------------------------

test('at 380 px six workers are six tiles in two rows; when they no longer fit, the second row ends in +N', async () => {
  const resize = stripObserver()
  const { env, pane } = await openOverview({ members: crew(6) })
  await resize(stripIn(380))
  assert.deepEqual(names(pane), crew(6).map((m) => m.name))
  assert.equal(hidden(pane), 0)
  assert.deepEqual(rowsOf(pane, stripIn(380)), { perRow: 5, rows: 2, items: 7, last: false })
  env.backend.setMembers('sw1', [lead, ...crew(9)])
  await env.tick()
  assert.deepEqual([names(pane).length, hidden(pane)], [9, 0], 'nine still fit')
  env.backend.setMembers('sw1', [lead, ...crew(12)])
  await env.tick()
  assert.deepEqual([names(pane), hidden(pane)], [crew(8).map((m) => m.name), 4])
  assert.deepEqual(rowsOf(pane, stripIn(380)), { perRow: 5, rows: 2, items: 10, last: true }, '+N is the last place of the second row')
})

test('every width from 300 to 900 px with 1 to 40 workers: at most two full rows, the right +N, and never fewer tiles than before', async () => {
  const resize = stripObserver()
  const { env, pane } = await openOverview({ members: crew(1) })
  const wrong = []
  // From 20 px less than the narrowest strip, for a pane with a scrollbar.
  const first = Math.floor(stripIn(300)) - 20
  const every = Array.from({ length: Math.floor(stripIn(900)) - first + 1 }, (_, i) => first + i)
  const edges = new Set([every[0], every.at(-1)])
  const sweep = async (count, widths) => {
    env.backend.setMembers('sw1', [lead, ...crew(count)])
    await env.tick()
    await resize(widths.at(-1))
    const style = stripStyle(pane)
    let before = 0
    for (const width of widths) {
      await resize(width)
      const shown = names(pane).length
      const more = hidden(pane)
      const { perRow, rows, items, last } = rowsOf(pane, width, style)
      const ok =
        shown + more === count &&
        rows <= 2 &&
        (more === 0 || (last && items === 2 * perRow && more > 1)) &&
        shown >= shownInOneRow(width, count) &&
        shown >= before
      if (!ok) wrong.push({ count, width, shown, more, perRow, rows, items, before })
      if (before && shown !== before) for (const edge of [width - 1, width]) edges.add(edge)
      before = shown
    }
  }
  // Forty workers never fit, so their sweep finds each width where a place is added. Every count is then tried on
  // both sides of each one.
  await sweep(40, every)
  assert.equal(edges.size >= 20, true, `${edges.size} edges`)
  const both = [...edges].sort((a, b) => a - b)
  for (let count = 1; count < 40; count += 1) await sweep(count, both)
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} wrong`)
})

test('the first measure and the observer agree on the places in a row', async () => {
  const proto = window.HTMLElement.prototype
  const before = Object.getOwnPropertyDescriptor(proto, 'clientWidth')
  // 302 px of content hold five tiles exactly; the box has the padding of the strip as well.
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return this.hasAttribute('data-team-row') ? 306 : 0 } })
  undo.push(() => (before ? Object.defineProperty(proto, 'clientWidth', before) : delete proto.clientWidth))
  const resize = stripObserver()
  const { pane } = await openOverview({ members: crew(12) })
  assert.equal(names(pane).length, 8)
  await resize(302)
  assert.equal(names(pane).length, 8)
  await resize(301)
  assert.equal(names(pane).length, 6)
})

test('a chosen worker and the focus stay while the strip gets narrower and wider, and retired workers stay out', async () => {
  const resize = stripObserver()
  const { pane } = await openOverview({ members: [...crew(14), member('gone', { run_state: 'killed', rule: 'member_killed', status: 'done', state: 'retired' })] })
  await resize(stripIn(900))
  assert.equal(names(pane).includes('gone'), false)
  const chosen = tile(pane, 'code-13')
  await click(chosen)
  await act(async () => chosen.focus())
  for (const width of [380, 300, 525, 380, 900]) {
    await resize(stripIn(width))
    assert.equal(names(pane).includes('code-13'), true, `${width}`)
    assert.equal(tile(pane, 'code-13').getAttribute('aria-pressed'), 'true')
    assert.equal(document.activeElement === chosen, true, `${width}: the focus is on the same tile`)
    assert.equal(names(pane).length + hidden(pane), 14)
  }
})

// -- the last post ------------------------------------------------------------------------------

const tipOf = (pane, name) => tile(pane, name).closest('[data-tip]')?.getAttribute('data-tip') ?? ''

test('a tile says the first sentence of the last post, cleaned, at the end of its hover and as its description', async () => {
  const cases = [
    ['[checkpoint] The parser accepts `every` sample. Next I read the long file.', 'The parser accepts every sample.'],
    ['@code-2 [done] Parser in src/parse.rs at v1.2, e.g. for dates. 14 checks pass.', 'Parser in src/parse.rs at v1.2, e.g. for dates.'],
    ['Is the oldest one enough? I think so.', 'Is the oldest one enough?'],
    ['The log says “Done.” Next I will check the database.', 'The log says “Done.”'],
    ['Two files changed (both in `src`.) The gate runs.', 'Two files changed (both in src.)'],
    ['No full stop here', 'No full stop here'],
    ['## Result\n\nTwo lines\nof text.', 'Result Two lines of text.'],
  ]
  for (const language of ['en', 'pt-BR']) {
    const posts = cases.map(([text], i) => ({ author: `code-${i + 1}`, text }))
    const members = [...cases.map(([text], i) => member(`code-${i + 1}`, { last_post_seq: i + 1, last_post_preview: text.slice(0, 120) })), member('silent')]
    const { pane } = await openOverview({ members, posts, language })
    for (const [i, [, sentence]] of cases.entries()) {
      const name = `code-${i + 1}`
      assert.equal(tile(pane, name).getAttribute('aria-description'), sentence)
      assert.equal(tipOf(pane, name).endsWith(` · ${sentence}`), true, tipOf(pane, name))
      assert.equal(tipOf(pane, name).includes(`@${name}`), true)
    }
    assert.equal(tile(pane, 'silent').hasAttribute('aria-description'), false, 'nothing for a Member that has not posted')
    assert.match(tipOf(pane, 'silent'), language === 'en' ? /Run: \S+$/ : /Execução: .+$/)
    await cleanup()
  }
})

test('a long sentence is cut like the previews of the Overview', async () => {
  const text = `${'a long sentence without an end '.repeat(9)}stop.`
  const { pane } = await openOverview({ members: [member('code-1', { last_post_seq: 1, last_post_preview: text.slice(0, 120) })], posts: [{ author: 'code-1', text }] })
  const said = tile(pane, 'code-1').getAttribute('aria-description')
  assert.equal(said.endsWith('…') && said.length <= 121, true, said)
})

// -- the unread count ---------------------------------------------------------------------------

const QUIET = 'var(--portal-nav-ink, var(--ui-text-secondary))'
const LOUD = 'var(--ui-accent)'
const STATES = {
  working: { status: 'working' },
  waiting: { status: 'needs_attention', run_state: 'stopped', waiting_on: ['code-9'] },
  awaiting_verdict: { status: 'done', run_state: 'stopped' },
  accepted: { status: 'done', run_state: 'stopped' },
  done: { status: 'done', run_state: 'stopped' },
  must_act: { status: 'needs_attention', run_state: 'stopped', state_reason: 'stopped_without_done' },
  queued: { status: 'queued', run_state: 'planned' },
}

for (const [language, words] of [['en', '3 unread mentions'], ['pt-BR', '3 menções não lidas']]) {
  test(`${language}: an unread count is quiet in every Member state except Must act`, async () => {
    const members = [
      ...Object.entries(STATES).map(([state, over]) => member(state, { ...over, state, unread_mentions: 3 })),
      member('stuck', { ...STATES.must_act, run_state: 'running', state: 'must_act', state_reason: 'silent_run', unread_mentions: 3 }),
    ]
    const { env, pane } = await openOverview({ members, language })
    const inks = () => Object.fromEntries(members.map(({ name }) => {
      const count = req(tile(pane, name), '[data-team-unread]')
      return [name, [count.style.color, count.style.fontWeight]]
    }))
    assert.equal(textOf(req(tile(pane, 'working'), '[data-team-unread]')), words)
    const calm = [QUIET, '400']
    const expected = { working: calm, waiting: calm, awaiting_verdict: calm, accepted: calm, done: calm, queued: calm, must_act: [LOUD, '600'], stuck: [LOUD, '600'] }
    assert.deepEqual(inks(), expected)
    env.backend.setState('sw1', 'closed')
    await env.tick()
    assert.deepEqual(inks(), Object.fromEntries(members.map(({ name }) => [name, calm])), 'a closed Swarm asks for nothing')
  })
}

test('no unread, no count', async () => {
  const { pane } = await openOverview({ members: [member('code-1')] })
  assert.equal(absent(tile(pane, 'code-1'), '[data-team-unread]'), true)
})

// -- who is shown when the strip is cut ---------------------------------------------------------

const works = (name) => member(name, { state: 'working', rule: 'run_active' })
const stops = (name) => member(name, { ...STATES.must_act, status: 'idle', rule: 'run_ended', state: 'must_act' })
const fails = (name) => ({ ...stops(name), failure_kind: 'auth' })
const rejected = (name) => member(name, { status: 'done', run_state: 'stopped', rule: 'latest_post_done', state: 'must_act', state_reason: 'rejected', verdict: { kind: 'rejected', seq: 1, by: null, pending: [] } })
const asks = (name) => member(name, { status: 'needs_attention', run_state: 'stopped', rule: 'unanswered_question', reason: 'unanswered_question', state: 'waiting' })
const waits = (name) => member(name, { status: 'queued', run_state: 'planned', state: 'queued', rule: 'awaiting_start' })
const many = (make, prefix, count) => Array.from({ length: count }, (_, i) => make(`${prefix}-${i + 1}`))
const moreName = (pane) => req(pane, '[data-team-more]').getAttribute('aria-label')
/** Twenty Members, the size of a full Swarm: ten work, and those that must act come after them in the roster. */
const twenty = () => [...many(works, 'work', 10), ...many(waits, 'wait', 5), asks('ask-1'), stops('stop-1'), fails('fail-1'), rejected('reject-1'), stops('stop-2')]

test('a cut strip shows who must act or failed first, then who works, then the rest, each in the order of today', async () => {
  const resize = stripObserver()
  const { pane } = await openOverview({ members: twenty() })
  await resize(stripIn(1300))
  const whole = names(pane)
  assert.equal(whole.length, 20)
  const today = (...prefixes) => whole.filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
  for (const [width, places] of [[360, 8], [525, 14], [600, 16]]) {
    await resize(stripIn(width))
    assert.deepEqual([names(pane), hidden(pane)], [[...today('stop', 'fail', 'reject'), ...today('work'), ...today('ask', 'wait')].slice(0, places), 20 - places], `${width} px`)
    assert.equal(moreName(pane), `+${20 - places} more Members`, 'nobody hidden must act')
  }
  await resize(stripIn(1300))
  assert.deepEqual(names(pane), whole)
})

test('when every tile fits, the order of today stays', async () => {
  const resize = stripObserver()
  const { pane } = await openOverview({ members: [works('work-1'), stops('stop-1'), waits('wait-1'), fails('fail-1'), works('work-2')] })
  await resize(stripIn(380))
  assert.deepEqual([names(pane), hidden(pane)], [['fail-1', 'work-1', 'work-2', 'stop-1', 'wait-1'], 0])
})

test('an engine without states puts who needs attention first', async () => {
  const resize = stripObserver()
  const { pane } = await openOverview({ members: [...crew(11), member('old', { status: 'needs_attention', run_state: 'stopped' })] })
  await resize(stripIn(380))
  assert.equal(names(pane)[0], 'old')
})

for (const [language, said] of [['en', ['+12 more Members, 2 must act', '+11 more Members, 1 must act']], ['pt-BR', ['+12 mais Membros, 2 precisam agir', '+11 mais Membros, 1 precisa agir']]]) {
  test(`${language}: +N says how many of the hidden ones must act, and a closed Swarm asks for nothing`, async () => {
    const resize = stripObserver()
    const crowd = [...many(fails, 'fail', 6), ...many(stops, 'stop', 4), ...many(works, 'work', 10)]
    const { env, pane } = await openOverview({ members: crowd, language })
    await resize(stripIn(380))
    assert.equal(names(pane).length, 8)
    assert.equal(moreName(pane), said[0])
    env.backend.setMembers('sw1', [lead, ...crowd.slice(1)])
    await env.tick()
    assert.equal(moreName(pane), said[1])
    env.backend.setState('sw1', 'closed')
    await env.tick()
    assert.equal(moreName(pane), said[1].split(',')[0])
  })
}

const focusOn = (pane, name) => act(async () => tile(pane, name).focus())
const focused = () => document.activeElement?.getAttribute('data-team-tile') ?? null

test('a poll that changes a state keeps the focus on its tile, also when the tile moves or would leave the strip', async () => {
  const resize = stripObserver()
  const crowd = many(works, 'work', 12)
  const { env, pane } = await openOverview({ members: crowd })
  await resize(stripIn(380))
  await focusOn(pane, 'work-8')
  const button = tile(pane, 'work-8')
  const change = async (...failed) => {
    env.backend.setMembers('sw1', [lead, ...crowd.map((m) => (failed.includes(m.name) ? fails(m.name) : m))])
    await env.tick()
    assert.deepEqual([focused(), document.activeElement === button], ['work-8', true], `after ${failed}`)
    assert.equal(names(pane).length + hidden(pane), 12)
  }
  await change('work-8')
  assert.equal(names(pane)[0], 'work-8', 'its own tile moved to the front')
  await change('work-10', 'work-11', 'work-12')
  assert.deepEqual(names(pane), ['work-10', 'work-11', 'work-12', 'work-1', 'work-2', 'work-3', 'work-4', 'work-8'], 'it keeps the last place while it has the focus')
  await act(async () => button.blur())
  await env.tick()
})

test('the chosen tile and the tile with the focus both stay when others must act', async () => {
  const resize = stripObserver()
  const crowd = many(works, 'work', 12)
  const { env, pane } = await openOverview({ members: crowd })
  await resize(stripIn(380))
  await click(tile(pane, 'work-7'))
  await focusOn(pane, 'work-8')
  const late = crowd.map((m, i) => (i >= 8 ? fails(m.name) : m))
  env.backend.setMembers('sw1', [lead, ...late])
  await env.tick()
  assert.deepEqual(names(pane), ['work-9', 'work-10', 'work-11', 'work-12', 'work-1', 'work-2', 'work-7', 'work-8'])
  assert.deepEqual([focused(), tile(pane, 'work-7').getAttribute('aria-pressed')], ['work-8', 'true'])
})
