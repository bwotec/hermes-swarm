// How much of a 2,000-post Board one keystroke and one poll read, for each filter and with the panel closed or open.
// Only the oldest posts are counted: they never stand in the mounted window, so drawing rows adds nothing.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const FIELDS = ['text', 'author', 'mentions', 'mention_all']
const COUNTED = 700
const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const AUTHORS = ['impl-1', 'verifier', 'coordinator']
const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}

/** 2,000 loaded posts whose fields count their own reads. */
async function openCounted() {
  const posts = Array.from({ length: 2000 }, (_, i) => ({
    author: AUTHORS[i % 3],
    text: `step ${i + 1}`,
    mentions: i % 2 ? [AUTHORS[(i + 1) % 3]] : [],
    mention_all: false,
  }))
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const reads = Object.fromEntries(FIELDS.map((field) => [field, 0]))
  const rest = env.ctx.rest
  env.ctx.rest = async (...args) => {
    const res = await rest(...args)
    for (const post of res?.messages ?? []) {
      if (post.seq > COUNTED) continue
      for (const field of FIELDS) {
        const value = post[field]
        Object.defineProperty(post, field, { enumerable: true, get: () => ((reads[field] += 1), value) })
      }
    }
    return res
  }
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  assert.match(textOf(el(pane, '[data-tab="board"]')), /2,?000/, 'the whole history is counted')
  /** Reads of each field per counted post while `act` runs. */
  const during = async (act) => {
    for (const field of FIELDS) reads[field] = 0
    await act()
    return FIELDS.map((field) => reads[field] / COUNTED)
  }
  return { env, pane, during }
}

const list = (pane, name) => click(el(pane, `[data-board-list="${name}"]`))
const pressChip = (pane, name) => click(el(pane, `[data-member-chip="${name}"]`))
const togglePanel = (pane) => click(el(pane, '[data-board-filter-toggle]'))

// Reads per post of [text, author, mentions, mention_all], for one search text and for one poll with a new post. The
// limits are what the pane read before two choices and mutes existed, rounded up: with the panel open the larger of
// "From or to" and From, with the panel closed From and To each on its own.
const LIMITS = {
  open: { key: [2, 10, 6.7, 3], poll: [0, 5, 3.4, 1.5] },
  closedFrom: { key: [2, 2, 0, 0], poll: [0, 1, 0, 0] },
  closedTo: { key: [2, 0, 4, 1.7], poll: [0, 0, 2, 0.9] },
  closed: { key: [2, 0, 0, 0], poll: [0, 0, 0, 0] },
}
// Both choices together may read what each of them did.
const both = (a, b) => ({ key: a.key.map((v, i) => Math.max(v, b.key[i])), poll: a.poll.map((v, i) => Math.max(v, b.poll[i])) })
const within = (reads, limits, where) =>
  assert.deepEqual(reads.map((value, i) => (value <= limits[i] ? 'within' : `${FIELDS[i]} ${value} > ${limits[i]}`)), FIELDS.map(() => 'within'), where)

test('one keystroke and one poll read 2,000 posts no more often than a single direction did', async () => {
  const { env, pane, during } = await openCounted()
  const search = el(pane, '[data-board-search]')
  const measure = async (limits, where) => {
    within(await during(() => type(search, 'step')), limits.key, `${where}, keystroke`)
    await type(search, '')
    const poll = await during(async () => {
      env.backend.addPost('sw1', { author: 'impl-1', text: 'live', mentions: [], mention_all: false })
      await env.tick()
    })
    within(poll, limits.poll, `${where}, poll`)
  }
  await measure(LIMITS.open, 'panel open, no filter')
  await list(pane, 'from')
  await pressChip(pane, 'impl-1')
  await measure(LIMITS.open, 'panel open, From')
  await list(pane, 'to')
  await pressChip(pane, 'verifier')
  await measure(LIMITS.open, 'panel open, From and To')
  await list(pane, 'muted')
  await pressChip(pane, 'verifier')
  await pressChip(pane, 'coordinator')
  await measure(LIMITS.open, 'panel open, From, To and two mutes')
  await togglePanel(pane)
  await measure(both(LIMITS.closedFrom, LIMITS.closedTo), 'panel closed, From, To and two mutes')
  await togglePanel(pane)
  await list(pane, 'to')
  await click(el(pane, '[data-board-anyone]'))
  await togglePanel(pane)
  await measure(LIMITS.closedFrom, 'panel closed, From and two mutes')
  await click(el(pane, '[data-board-scope-clear]'))
  await measure(LIMITS.closed, 'panel closed, no filter')
  await togglePanel(pane)
  await list(pane, 'to')
  await pressChip(pane, 'verifier')
  await togglePanel(pane)
  await measure(LIMITS.closedTo, 'panel closed, To')
})
