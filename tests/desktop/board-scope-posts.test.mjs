// Members row Posts button opens Board scoped From @name without advancing readMark.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { PLUGIN_PATH, cleanup, click, member, memberRow, openMembers, readMarkKey, textOf } from './harness.mjs'

afterEach(cleanup)

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const roster = [
  member('coordinator', { role: 'coordinator', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  member('impl-1', { role: 'worker', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  member('verifier', { role: 'verifier', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
]

const posts = [
  { author: 'coordinator', text: '@impl-1 start', mentions: ['impl-1'], mention_all: false },
  { author: 'impl-1', text: 'working on it', mentions: [], mention_all: false },
  { author: 'verifier', text: '@impl-1 ping', mentions: ['impl-1'], mention_all: false },
  { author: 'impl-1', text: 'draft ready', mentions: [], mention_all: false },
  { author: 'coordinator', text: '@all status update', mentions: [], mention_all: true },
]

const el = (root, sel) => {
  const node = root.querySelector(sel)
  if (!node) throw new Error(`missing ${sel}`)
  return node
}
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const selectedTab = (pane) => textOf(el(pane, '[role="tab"][aria-selected="true"] [data-tab-label]'))

for (const [language, label, implAria, leadAria] of [
  ['en', 'Posts', 'Posts by @impl-1', 'Posts by @coordinator'],
  ['pt-BR', 'Posts', 'Posts de @impl-1', 'Posts de @coordinator'],
]) {
  test(`${language}: Posts button has text and accessible name on a Member with no Run`, async () => {
    const { pane } = await openMembers({ language, swarm: { members: roster, runs: [], posts } })
    const implRow = memberRow(pane, 'impl-1')
    assert.equal(implRow !== null, true)
    assert.match(textOf(implRow), /\b0 Runs\b/, 'Member has no Run and no transcript')

    const implBtn = el(implRow, '[data-member-control="posts"]')
    assert.equal(implBtn.getAttribute('type'), 'button')
    assert.equal(textOf(implBtn), label)
    assert.equal(implBtn.getAttribute('aria-label'), implAria)

    const leadBtn = el(memberRow(pane, 'coordinator'), '[data-member-control="posts"]')
    assert.equal(textOf(leadBtn), label)
    assert.equal(leadBtn.getAttribute('aria-label'), leadAria)
  })
}

for (const [language, scopeLabel, countText] of [
  ['en', 'From @impl-1', '2 posts by @impl-1'],
  ['pt-BR', 'De @impl-1', '2 posts de @impl-1'],
]) {
  test(`${language}: pressing Posts opens Board with "${scopeLabel}", focuses scope bar, and keeps readMark`, async () => {
    const { env, pane } = await openMembers({ language, swarm: { members: roster, runs: [], posts } })
    env.ctx.storage.set(readMarkKey(), 1)

    const btn = el(memberRow(pane, 'impl-1'), '[data-member-control="posts"]')
    btn.focus()
    await click(btn)

    assert.equal(selectedTab(pane), 'Board')
    const bar = el(pane, '[data-board-scope-bar]')
    assert.equal(textOf(el(bar, '[data-board-scope-label]')), scopeLabel)
    assert.equal(textOf(el(bar, '[data-board-scope-count]')), countText)
    assert.equal(bar.getAttribute('aria-label'), scopeLabel)
    assert.equal(document.activeElement === bar, true, 'scope bar receives focus')
    assert.deepEqual(shownSeqs(pane), [4, 2], 'only posts authored by @impl-1 are shown')

    assert.equal(env.ctx.storage.get(readMarkKey(), null), 1)
    await env.advance(plugin.READ_MARK_DELAY_MS + 250)
    assert.equal(env.ctx.storage.get(readMarkKey(), null), 1, 'visit mark stays unchanged')
  })
}
