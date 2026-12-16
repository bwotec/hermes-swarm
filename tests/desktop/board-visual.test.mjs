// Board visual rows: ants, routing, leading-mention dedup, chips, folding, filter panel, Follow, and floating Jump to latest.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  absent,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  hasButton,
  member,
  openPane,
  scrollFeed,
  setup,
  textOf,
  type,
} from './harness.mjs'
import { clearScopeByChip, setScopeFrom, setScopeTo } from './board-scope.mjs'

afterEach(cleanup)

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const roster = [
  member('coordinator', { role: 'coordinator', status: 'working' }),
  member('impl-1', { status: 'working' }),
  member('verifier', { role: 'verifier', status: 'review' }),
  member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_200 }),
]

const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
const postOf = (pane, seq) => pane.querySelector(`[data-seq="${seq}"]`)
const walkers = (env) => env.liveIntervals().filter((timer) => timer.ms === 250).length

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

async function openBoard(posts, { members = roster, language = 'en', beforeBoard } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  if (beforeBoard) beforeBoard(env)
  await click(button(pane, 'Board'))
  return { env, pane }
}

// -- pure helpers -----------------------------------------------------------------------------

test('postRecipients reads only stored mention_all and mentions, never parses text', () => {
  const { postRecipients } = plugin
  assert.equal(typeof postRecipients, 'function')
  assert.deepEqual(postRecipients(null), [])
  assert.deepEqual(postRecipients({ text: 'check `@ghost` and @nobody', mentions: [], mention_all: false }), [])
  assert.deepEqual(postRecipients({ text: '@impl-1 @verifier hi', mentions: ['impl-1', 'verifier'], mention_all: false }), [
    'impl-1',
    'verifier',
  ])
  assert.deepEqual(postRecipients({ text: 'dup', mentions: ['impl-1', 'impl-1'], mention_all: false }), ['impl-1'])
  assert.deepEqual(postRecipients({ text: '@all stand-up', mentions: [], mention_all: true }), ['all'])
})

test('stripLeadingMentions strips leading routed mentions without mutating message.text or mid-body/unrouted mentions', () => {
  const { stripLeadingMentions } = plugin
  assert.equal(typeof stripLeadingMentions, 'function')

  const routed = { text: '@impl-1, @verifier: please check with @scout', mentions: ['impl-1', 'verifier', 'scout'], mention_all: false }
  assert.equal(stripLeadingMentions(routed.text, routed), 'please check with @scout')
  assert.equal(routed.text, '@impl-1, @verifier: please check with @scout', 'stored message.text stays intact')

  assert.equal(
    stripLeadingMentions('@all; stand-up in 5m', { text: '@all; stand-up in 5m', mentions: [], mention_all: true }),
    'stand-up in 5m',
  )
  assert.equal(
    stripLeadingMentions('@ghost hello', { text: '@ghost hello', mentions: [], mention_all: false }),
    '@ghost hello',
    'unrouted leading @ghost is kept',
  )
  assert.equal(
    stripLeadingMentions('@impl-1 @ghost hello', { text: '@impl-1 @ghost hello', mentions: ['impl-1'], mention_all: false }),
    '@ghost hello',
  )
  assert.equal(
    stripLeadingMentions('@IMPL-1: done', { text: '@IMPL-1: done', mentions: ['impl-1'], mention_all: false }),
    'done',
  )
})

test('formatClock formats Unix seconds as a time-only string and returns empty on non-numbers', () => {
  const { formatClock } = plugin
  assert.equal(typeof formatClock, 'function')
  assert.equal(formatClock(null, 'en'), '')
  assert.equal(formatClock(undefined, 'en'), '')
  assert.equal(formatClock(Number.NaN, 'en'), '')
  assert.equal(formatClock('1800000000', 'en'), '')
  const en = formatClock(1_800_000_000, 'en')
  const pt = formatClock(1_800_000_000, 'pt-BR')
  assert.match(en, /\d{1,2}:\d{2}/)
  assert.doesNotMatch(en, /\b(19|20)\d{2}\b/, 'time-only, no year')
  assert.match(pt, /\d{1,2}:\d{2}/)
  assert.doesNotMatch(pt, /\b(19|20)\d{2}\b/, 'time-only, no year')
})

// -- borderless rows, focus mark, avatars, routing, dedup, kind, stamp, chips -----------------

test('Board rows are borderless and focused jump targets are marked without restoring card borders', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: 'plan' },
    { author: 'impl-1', text: 'draft' },
    { author: 'verifier', text: 'see #1 for plan' },
  ])
  const row1 = requireEl(pane, '[data-seq="1"]')
  const row3 = requireEl(pane, '[data-seq="3"]')
  assert.doesNotMatch(row1.style.border, /solid/)
  assert.equal(row1.style.border === '' || row1.style.border === 'none' || row1.style.borderStyle === 'none', true)
  assert.equal(row1.style.outline === '' || row1.style.outline === 'none', true)

  await click(button(row3, '#1'))
  const focused = requireEl(pane, '[data-seq="1"]')
  assert.equal(focused.getAttribute('data-focused'), 'true')
  assert.equal(requireEl(pane, '[data-seq="3"]').getAttribute('data-focused'), null)
  assert.doesNotMatch(focused.style.border, /solid/, 'focused row stays borderless')
  assert.match(focused.style.outline, /2px solid var\(--portal-text-brand, var\(--ui-accent\)\)/)
})

test('Board avatars draw still/retired ants (32x28), a neutral tile for system, and 0 ant-ticker intervals', async () => {
  const { env, pane } = await openBoard([
    { author: 'coordinator', text: 'kick-off' },
    { author: 'impl-1', text: 'in progress' },
    { author: 'old-1', text: 'final handoff' },
    { author: 'system', kind: 'system', text: 'old-1 retired' },
  ])

  const queenAnt = requireEl(postOf(pane, 1), '[data-ant]')
  assert.equal(queenAnt.getAttribute('data-ant'), 'queen')
  assert.equal(queenAnt.getAttribute('data-ant-pose'), 'still')
  assert.deepEqual([queenAnt.style.width, queenAnt.style.height], ['32px', '28px'])

  const workerAnt = requireEl(postOf(pane, 2), '[data-ant]')
  assert.notEqual(workerAnt.getAttribute('data-ant'), 'queen')
  assert.equal(workerAnt.getAttribute('data-ant-pose'), 'still')
  assert.deepEqual([workerAnt.style.width, workerAnt.style.height], ['32px', '28px'])

  const retiredAnt = requireEl(postOf(pane, 3), '[data-ant]')
  assert.equal(retiredAnt.getAttribute('data-ant-pose'), 'retired')

  const sysPost = requireEl(pane, '[data-seq="4"]')
  assert.equal(absent(sysPost, '[data-ant]'), true, 'system post does not draw an ant')
  const sysAvatar = requireEl(sysPost, '[data-system-avatar]')
  assert.equal(absent(sysAvatar, 'svg'), false, 'system avatar draws an SVG glyph')
  assert.deepEqual([sysAvatar.style.width, sysAvatar.style.height], ['32px', '28px'])

  assert.equal(walkers(env), 0, 'Board starts 0 ant-ticker intervals')
})

test('routing line uses only stored mentions and mention_all; broadcasts show @all; no mentions shows no arrow', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: '@impl-1 @verifier please review', mentions: ['impl-1', 'verifier'], mention_all: false },
    { author: 'impl-1', text: 'check `@ghost` and @phantom in prose', mentions: [], mention_all: false },
    { author: 'coordinator', text: '@all stand-up', mentions: [], mention_all: true },
    { author: 'verifier', text: 'looks good', mentions: [], mention_all: false },
  ])

  assert.match(textOf(requireEl(postOf(pane, 1), '[data-post-routing]')), /→\s*@impl-1,\s*@verifier/)
  assert.equal(absent(postOf(pane, 2), '[data-post-routing]'), true, 'unrouted @mentions in prose produce no routing line')
  assert.doesNotMatch(textOf(postOf(pane, 2)), /→/)
  assert.match(textOf(requireEl(postOf(pane, 3), '[data-post-routing]')), /→\s*@all/)
  assert.equal(absent(postOf(pane, 4), '[data-post-routing]'), true)
  assert.doesNotMatch(textOf(postOf(pane, 4)), /→/)
})

test('leading routed mentions are deduplicated from the rendered body while stored message.text stays searchable', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: '@impl-1, @verifier: please check with @scout', mentions: ['impl-1', 'verifier', 'scout'] },
    { author: 'impl-1', text: 'other post', mentions: [] },
  ])
  const bodyText = textOf(requireEl(postOf(pane, 1), '[data-post-body]'))
  assert.equal(bodyText, 'please check with @scout')

  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'verifier')
  assert.deepEqual(shownSeqs(pane), [1], 'stripped leading mention remains searchable in stored text')
})

test('non-plain post kinds show [data-post-kind] and plain posts do not', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', kind: 'brief', text: 'mission brief' },
    { author: 'coordinator', kind: 'control', text: 'status update' },
    { author: 'system', kind: 'system', text: 'swarm opened' },
    { author: 'impl-1', kind: 'post', text: 'normal update' },
  ])
  assert.equal(textOf(requireEl(postOf(pane, 1), '[data-post-kind]')), 'brief')
  assert.equal(textOf(requireEl(postOf(pane, 2), '[data-post-kind]')), 'control')
  assert.equal(textOf(requireEl(postOf(pane, 3), '[data-post-kind]')), 'system')
  assert.equal(absent(postOf(pane, 4), '[data-post-kind]'), true)
})

test('monospace [data-post-stamp] shows #seq · time-only with full date and time in title', async () => {
  const { pane } = await openBoard([{ author: 'impl-1', text: 'hello' }])
  const stamp = requireEl(postOf(pane, 1), '[data-post-stamp]')
  const text = textOf(stamp)
  assert.match(text, /^#1\s*·\s*.*\d{1,2}:\d{2}/)
  assert.doesNotMatch(text, /\b(19|20)\d{2}\b/, 'stamp is time-only')
  assert.match(stamp.style.fontFamily, /mono/)
  const title = stamp.getAttribute('title') ?? ''
  assert.ok(title.length > 0 && title !== text, `expected full timestamp in title, got "${title}"`)
})

test('body @mentions and #seq references are non-underlined chips and #seq still jumps', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: 'initial plan' },
    { author: 'impl-1', text: 'check with @verifier about #1', mentions: ['verifier'] },
  ])
  const post2 = requireEl(pane, '[data-seq="2"]')
  const mentionChip = requireEl(post2, '[data-mention="verifier"]')
  assert.equal(textOf(mentionChip), '@verifier')
  assert.notEqual(mentionChip.style.textDecoration, 'underline')

  const seqRef = requireEl(post2, '[data-seq-ref]')
  assert.equal(seqRef.tagName, 'BUTTON')
  assert.equal(seqRef.getAttribute('type'), 'button')
  assert.equal(textOf(seqRef), '#1')
  assert.equal(seqRef.style.textDecoration, 'none')

  await click(seqRef)
  assert.equal(requireEl(pane, '[data-seq="1"]').getAttribute('data-focused'), 'true')
})

// -- unread divider & unread row tint ---------------------------------------------------------

test('unread divider uses accent ink with a hairline and tints only rows after it', async () => {
  const { pane } = await openBoard(
    [{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'four' }],
    { beforeBoard: (env) => env.ctx.storage.set('readMark.sw1', 2) },
  )
  const divider = requireEl(pane, '[data-unread-divider]')
  assert.equal(divider.nextElementSibling?.getAttribute('data-seq'), '3')
  assert.match(textOf(divider), /New since your last visit/)
  assert.equal(divider.style.color, 'var(--portal-text-brand, var(--ui-accent))')
  assert.doesNotMatch(divider.getAttribute('style') ?? '', /--ui-red/)
  const hasHairline =
    Boolean(divider.style.borderTop || divider.style.borderBottom) ||
    [...divider.children].some((el) => el.style.height === '1px' || Boolean(el.style.borderTop || el.style.borderBottom))
  assert.equal(hasHairline, true, 'unread divider includes a hairline')

  for (const seq of [1, 2]) {
    const row = requireEl(pane, `[data-seq="${seq}"]`)
    assert.equal(row.getAttribute('data-unread'), null)
    assert.notEqual(row.style.background, 'var(--portal-nav-collapse-tint, var(--ui-sash-hover-background))')
  }
  for (const seq of [3, 4]) {
    const row = requireEl(pane, `[data-seq="${seq}"]`)
    assert.equal(row.getAttribute('data-unread'), 'true')
    assert.equal(row.style.background, 'var(--portal-nav-collapse-tint, var(--ui-sash-hover-background))')
  }
})

// -- long-post folding ------------------------------------------------------------------------

test('long posts fold with a fade mask and toggle Show more / Show less; short posts do not fold', async () => {
  fakeFeedLayout({
    clientHeight: 300,
    postHeight: 100,
    lineHeight: 20,
    bodyHeight: (_el, { text }) => text.split('\n').length * 20,
  })
  const longText = Array.from({ length: 8 }, (_, i) => `detail line ${i + 1}`).join('\n')
  const { pane } = await openBoard([
    { author: 'impl-1', text: 'short post' },
    { author: 'verifier', text: longText },
  ])

  const shortPost = requireEl(pane, '[data-seq="1"]')
  assert.equal(absent(shortPost, '[data-post-fold]'), true)
  assert.notEqual(requireEl(shortPost, '[data-post-body]').getAttribute('data-folded'), 'true')

  const longPost = requireEl(pane, '[data-seq="2"]')
  const body = requireEl(longPost, '[data-post-body]')
  assert.equal(body.getAttribute('data-folded'), 'true')
  assert.equal(body.style.overflow, 'hidden')
  assert.ok(body.style.maxHeight.length > 0, 'folded body caps maxHeight')
  const mask = body.style.maskImage || body.style.webkitMaskImage || body.getAttribute('style') || ''
  assert.match(mask, /linear-gradient/i, 'folded body fades out')

  const more = requireEl(longPost, '[data-post-fold="more"]')
  assert.equal(more.tagName, 'BUTTON')
  assert.equal(more.getAttribute('type'), 'button')
  assert.equal(textOf(more), 'Show more')

  await click(more)
  assert.notEqual(requireEl(longPost, '[data-post-body]').getAttribute('data-folded'), 'true')
  assert.equal(absent(longPost, '[data-post-fold="more"]'), true)
  const less = requireEl(longPost, '[data-post-fold="less"]')
  assert.equal(textOf(less), 'Show less')

  await click(less)
  assert.equal(requireEl(longPost, '[data-post-body]').getAttribute('data-folded'), 'true')
  assert.equal(textOf(requireEl(longPost, '[data-post-fold="more"]')), 'Show more')
})

// -- filter dot, Member chips, Follow switch, floating Jump to latest -------------------------

test('filter dot reflects only panel filters (not search text) and clears on Clear filters', async () => {
  const { pane } = await openBoard([
    { author: 'coordinator', text: '@impl-1 start', mentions: ['impl-1'] },
    { author: 'impl-1', text: 'done', mentions: [] },
  ])
  assert.equal(absent(pane, '[data-filter-dot]'), true)

  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'start')
  assert.equal(absent(pane, '[data-filter-dot]'), true, 'search text alone does not light the filter dot')
  await type(search, '')

  await click(requireEl(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  assert.equal(absent(pane, '[data-filter-dot]'), false)
  await clearScopeByChip(pane, 'impl-1')
  assert.equal(absent(pane, '[data-filter-dot]'), true)

  await setScopeTo(pane, 'impl-1')
  assert.equal(absent(pane, '[data-filter-dot]'), false)
  await clearScopeByChip(pane, 'impl-1')
  assert.equal(absent(pane, '[data-filter-dot]'), true)

  await click(requireEl(pane, '[data-member-chip="impl-1"]'))
  assert.equal(absent(pane, '[data-filter-dot]'), false)

  await type(search, 'does-not-match')
  await click(button(pane, 'Clear filters'))
  assert.equal(absent(pane, '[data-filter-dot]'), true)
})

test('Member chip filters to posts authored by or mentioning that Member, plus @all broadcasts', async () => {
  const { pane } = await openBoard([
    { author: 'impl-1', text: 'my work', mentions: [] },
    { author: 'coordinator', text: '@impl-1 please check', mentions: ['impl-1'] },
    { author: 'coordinator', text: '@all stand-up', mentions: [], mention_all: true },
    { author: 'verifier', text: 'unrelated note', mentions: [] },
  ])
  await click(requireEl(pane, '[data-board-filter-toggle]'))
  const chip = requireEl(pane, '[data-member-chip="impl-1"]')
  await click(chip)
  assert.equal(chip.getAttribute('aria-pressed'), 'true')
  assert.deepEqual(shownSeqs(pane), [1, 2, 3])

  await click(chip)
  assert.equal(chip.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(shownSeqs(pane), [1, 2, 3, 4])
})

test('Follow switch stays on across scroll and #seq jump, scrolls to latest when switched back on, and pill returns after jump', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const posts = Array.from({ length: 10 }, (_, i) => ({
    author: 'impl-1',
    text: i === 9 ? 'see #1 for origin' : `post ${i + 1}`,
  }))
  const { pane } = await openBoard(posts)
  await click(requireEl(pane, '[data-board-filter-toggle]'))

  const follow = requireEl(pane, '[data-board-follow]')
  assert.equal(follow.getAttribute('role'), 'switch')
  assert.equal(follow.getAttribute('aria-checked'), 'true')

  await scrollFeed(pane, 100)
  assert.equal(follow.getAttribute('aria-checked'), 'true')

  await click(follow)
  assert.equal(follow.getAttribute('aria-checked'), 'false')

  await click(follow)
  const feed = requireEl(pane, '[data-board-feed]')
  assert.equal(follow.getAttribute('aria-checked'), 'true')
  assert.equal(feed.scrollTop, feed.scrollHeight - feed.clientHeight)

  await click(button(postOf(pane, 10), '#1'))
  assert.equal(follow.getAttribute('aria-checked'), 'true')
  assert.equal(feed.scrollTop < feed.scrollHeight - feed.clientHeight, true)

  await click(requireEl(pane, '[data-jump-latest]'))
  assert.equal(follow.getAttribute('aria-checked'), 'true')
  assert.equal(feed.scrollTop, feed.scrollHeight - feed.clientHeight)
})

test('floating Jump to latest pill is hidden at bottom, floats over the feed when scrolled up, and jumps to bottom', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const posts = Array.from({ length: 10 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  const { pane } = await openBoard(posts)
  assert.equal(absent(pane, '[data-jump-latest]'), true)

  await scrollFeed(pane, 100)
  const pill = requireEl(pane, '[data-jump-latest]')
  const feed = requireEl(pane, '[data-board-feed]')
  assert.equal(pill.tagName, 'BUTTON')
  assert.equal(pill.getAttribute('type'), 'button')
  assert.equal(textOf(pill), 'Latest')
  assert.equal(pill.style.position, 'absolute')
  assert.match(pill.style.borderRadius, /999|portal-radius-round/)
  assert.equal(feed.contains(pill), false, 'pill floats outside the scrolling feed element')
  assert.equal(pill.parentElement?.style.position, 'relative')

  await click(pill)
  assert.equal(feed.scrollTop, feed.scrollHeight - feed.clientHeight)
  assert.equal(absent(pane, '[data-jump-latest]'), true)
})

// -- pt-BR localization -----------------------------------------------------------------------

test('pt-BR uses the approved Board labels for search, Follow, folding, unread divider, no-match, and Jump to latest', async () => {
  fakeFeedLayout({
    clientHeight: 300,
    postHeight: 100,
    lineHeight: 20,
    bodyHeight: (_el, { text }) => text.split('\n').length * 20,
  })
  const longText = Array.from({ length: 7 }, (_, i) => `linha ${i + 1}`).join('\n')
  const posts = Array.from({ length: 10 }, (_, i) => ({
    author: 'impl-1',
    text: i === 8 ? longText : `post ${i + 1}`,
  }))
  const { pane } = await openBoard(posts, {
    language: 'pt-BR',
    beforeBoard: (env) => env.ctx.storage.set('readMark.sw1', 8),
  })

  const search = requireEl(pane, '[data-board-search]')
  assert.equal(search.getAttribute('placeholder'), 'Buscar posts')
  assert.match(textOf(requireEl(pane, '[data-unread-divider]')), /Novos desde a sua última visita/)

  const fold = requireEl(postOf(pane, 9), '[data-post-fold="more"]')
  assert.equal(textOf(fold), 'Mostrar mais')
  await click(fold)
  assert.equal(textOf(requireEl(postOf(pane, 9), '[data-post-fold="less"]')), 'Mostrar menos')

  await click(requireEl(pane, '[data-board-filter-toggle]'))
  assert.match(textOf(requireEl(pane, '[data-board-follow]')), /Seguir/)

  await scrollFeed(pane, 100)
  assert.equal(textOf(requireEl(pane, '[data-jump-latest]')), 'Mais recentes')

  await type(search, 'sem-resultados-xyz')
  assert.equal(absent(pane, '[data-board-no-match]'), false)
  assert.equal(hasButton(pane, 'Limpar filtros'), true)
})
