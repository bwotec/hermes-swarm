// What the pane must make visible: active Swarms before closed ones, urgency as the loudest status,
// a human Stall sentence, visible boundaries, a selected-tab indicator and fixed navigation.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, mount, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const stalled = { stalled: true, reason: 'no_activity', next_actor: 'coordinator', needs_you: true, idle_seconds: 1560, threshold_seconds: 600, last_activity_at: 1 }

const swarms = [
  { id: 'sw-old', title: 'Catalog migration', state: 'closed', members: [member('impl-1')] },
  { id: 'sw-a', title: 'Checkout refactor', members: [member('impl-1')] },
  { id: 'sw-gone', title: 'Old spike', state: 'abandoned', members: [member('impl-1')] },
  { id: 'sw-b', title: 'Search indexing', members: [member('impl-1')], stall: stalled },
]

const rowOf = (pane, title) => button(pane, new RegExp(title))

test('active Swarms come first; closed ones follow under their own heading, visibly quieter', async () => {
  const env = await setup({ swarms })
  const pane = await openPane(env)
  const titles = [...pane.querySelectorAll('[data-swarm-row]')].map((row) => row.getAttribute('data-swarm-row'))
  assert.deepEqual(titles.slice(0, 2).sort(), ['sw-a', 'sw-b'])
  assert.deepEqual(titles.slice(2).sort(), ['sw-gone', 'sw-old'])
  const heading = pane.querySelector('[data-closed-heading]')
  assert.ok(heading, 'a heading for the closed group')
  assert.equal(textOf(heading), 'Closed 2')
  assert.ok(
    heading.compareDocumentPosition(rowOf(pane, 'Catalog migration')) & 4,
    'the closed rows sit after the heading',
  )
  assert.ok(rowOf(pane, 'Search indexing').compareDocumentPosition(heading) & 4, 'the active rows sit before it')
  const active = rowOf(pane, 'Checkout refactor').style
  const closed = rowOf(pane, 'Catalog migration').style
  assert.notEqual(closed.color, active.color, 'closed rows use a quieter ink')
  assert.equal(closed.color, 'var(--ui-text-secondary)')
  assert.equal(closed.background, 'transparent', 'and no card fill')
})

test('with only active Swarms there is no closed heading', async () => {
  const env = await setup({ swarms: [swarms[1]] })
  const pane = await openPane(env)
  assert.ok(absent(pane, '[data-closed-heading]'))
})

test('the Stall banner reads as a warning and says what is wrong in a human sentence', async () => {
  const env = await setup({ swarms: [swarms[3]] })
  const pane = await openPane(env)
  await click(rowOf(pane, 'Search indexing'))
  await env.tick()
  const banner = pane.querySelector('[data-stall-banner]')
  assert.match(textOf(banner), /The remaining work is still queued: no Member has started it\./)
  assert.doesNotMatch(textOf(banner), /no_activity/)
  assert.equal(absent(banner, '[title="no_activity"]'), true, 'no raw code as title')
  assert.equal(banner.getAttribute('role'), 'alert')
  const tint = banner.querySelector('[data-stall-tint]')
  assert.equal(tint.style.background, ATTENTION, 'a warning surface from the attention token')
  assert.ok(Number(tint.style.opacity) > 0 && Number(tint.style.opacity) < 0.3, 'thinned behind the text')
  assert.match(banner.style.border, /var\(--portal-status-attention, var\(--ui-status-warning\)\)/)
})

test('the Stall sentence is translated, and an unknown code falls back to the unknown sentence', async () => {
  const env = await setup({ language: 'pt-BR', swarms: [{ ...swarms[3], stall: { ...stalled, reason: 'brand_new_code' } }] })
  const pane = await openPane(env)
  await click(rowOf(pane, 'Search indexing'))
  await env.tick()
  assert.doesNotMatch(textOf(pane.querySelector('[data-stall-banner]')), /brand_new_code/)
  assert.match(textOf(pane.querySelector('[data-stall-banner]')), /A causa é desconhecida\./)
  env.backend.setStall('sw-b', { reason: 'no_activity' })
  await env.tick()
  assert.match(textOf(pane.querySelector('[data-stall-banner]')), /O trabalho restante continua na fila: nenhum Membro o começou\./)
})

/** A solid attention fill with surface-coloured ink: the loudest status style in the pane. */
function assertLoud(el, what) {
  assert.equal(el.style.background, ATTENTION, `${what}: attention fill`)
  assert.equal(el.style.color, 'var(--ui-bg-chrome)', `${what}: surface ink on the fill`)
  assert.equal(el.style.fontWeight, '600', `${what}: bold`)
}

test('"Needs you" in the list and in the status chip uses the attention token, filled', async () => {
  const env = await setup({ swarms })
  const chip = await mount(env.contribution('statusBar.right').render())
  const pane = await openPane(env)
  assertLoud(rowOf(pane, 'Search indexing').querySelector('[data-needs-you]'), 'list row')
  assertLoud(chip.querySelector('[data-needs-you]'), 'status chip')
})

test('the Needs attention badge is the most prominent status badge', async () => {
  const members = [
    member('impl-1', { status: 'working' }),
    member('impl-2', { status: 'review' }),
    member('verifier', { status: 'needs_attention', rule: 'stopped_with_unread_mentions' }),
    member('scout', { status: 'done' }),
    member('impl-3', { status: 'queued' }),
  ]
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members }] })
  const pane = await openPane(env)
  await click(rowOf(pane, 'Ship'))
  await env.tick()
  const progress = pane.querySelector('[data-overview-section="progress"]')
  await click(progress.querySelector('button[aria-expanded]'))
  assertLoud(pane.querySelector('[data-overview-counters] [data-needs-you]'), 'needs_attention counter')
  assertLoud(progress.querySelector('[data-status="needs_attention"]'), 'needs_attention')
  const reviewPill = pane.querySelector('[data-overview-section="running"] [data-status="review"]')
  assert.equal(reviewPill !== null, true, 'review pill present')
  assert.notEqual(reviewPill.style.background, ATTENTION, 'review is quieter')
  assert.notEqual(reviewPill.style.fontWeight, '600', 'review is not bold')
})

test('rows and cards have a visible boundary; Board posts are borderless and focused posts are marked', async () => {
  const env = await setup({
    swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1', { last_post_seq: 3 })], posts: [{ text: 'hi' }, { text: 'see #1' }, { author: 'impl-1', text: 'working' }] }],
  })
  const pane = await openPane(env)
  const row = rowOf(pane, 'Ship')
  assert.equal(row.style.background, 'transparent')
  assert.equal(row.style.borderStyle, 'none')
  await click(row)
  await env.tick()
  assert.equal(pane.querySelector('[data-overview-section="goal"]').style.background, 'var(--portal-surface-card, var(--ui-bg-card))')
  await click(button(pane, 'Board'))
  const post1 = pane.querySelector('[data-seq="1"]')
  assert.doesNotMatch(post1.style.border, /solid/)
  await click(button(pane.querySelector('[data-seq="2"]'), '#1'))
  assert.equal(post1.getAttribute('data-focused'), 'true')
  assert.match(post1.style.outline, /^2px solid var\(--portal-text-brand, var\(--ui-accent\)\)$/)
})

test('the selected tab is marked by its underline and its weight, not by a fill', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] })
  const pane = await openPane(env)
  await click(rowOf(pane, 'Ship'))
  const selected = pane.querySelector('[role="tab"][aria-selected="true"]')
  const other = pane.querySelector('[role="tab"][aria-selected="false"]')
  assert.equal(selected.style.borderBottom, '2px solid var(--portal-nav-ink-active, var(--ui-text-primary))')
  assert.equal(other.style.borderBottom, '2px solid transparent')
  assert.deepEqual([selected.style.fontWeight, other.style.fontWeight], ['600', '400'])
  assert.deepEqual([selected.style.background, other.style.background], ['transparent', 'transparent'])
})

test('the tab bar and the Board filters stay outside the scrolling feed', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], posts: [{ text: 'hi' }] }] })
  const pane = await openPane(env)
  await click(rowOf(pane, 'Ship'))
  await env.tick()
  await click(button(pane, 'Board'))
  const feed = pane.querySelector('[data-board-feed]')
  assert.equal(feed.style.overflowY, 'auto', 'the feed scrolls by itself')
  assert.equal(feed.contains(pane.querySelector('[role="tablist"]')), false)
  assert.equal(feed.contains(pane.querySelector('[data-board-search]')), false)
  await click(pane.querySelector('[data-board-filter-toggle]'))
  assert.equal(feed.contains(pane.querySelector('[data-board-filter-panel]')), false)
  const category = pane.querySelector('[data-board-category]')
  assert.equal(category !== null, true)
  assert.equal(feed.contains(category), false)
  assert.ok(feed.contains(pane.querySelector('[data-seq="1"]')))
  const root = pane.querySelector('[data-swarm-board-pane]')
  assert.equal(root.style.overflow, 'hidden', 'the pane itself does not scroll the tab bar away')
})
