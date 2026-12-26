import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  act,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  hasButton,
  member,
  memberRow,
  openMembers,
  openPane,
  scrollFeed,
  setDocumentHidden,
  setup,
  textOf,
  readMarkKey,
} from './harness.mjs'
import { clearScopeByChip, setScopeFrom, setScopeTo } from './board-scope.mjs'

afterEach(cleanup)

const openedEnvs = []
afterEach(() => {
  for (const env of openedEnvs.splice(0).reverse()) env.unload()
})

const members = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]

async function board(posts, extra = {}, options = {}) {
  const env = await setup({
    ...options,
    swarms: [{ id: 'sw1', title: 'Ship the parser', members, posts, ...extra }],
  })
  openedEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, /Ship the parser/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((el) => Number(el.getAttribute('data-seq')))
const message = (pane, seq) => pane.querySelector(`[data-seq="${seq}"]`)

test('the Board is a newest-first feed and new posts arrive at the top', async () => {
  const { env, pane } = await board([
    { author: 'coordinator', text: 'kick-off' },
    { author: 'impl-1', text: 'schema drafted' },
  ])
  assert.deepEqual(shownSeqs(pane), [2, 1])
  assert.match(textOf(message(pane, 1)), /coordinator/)
  assert.match(textOf(message(pane, 1)), /#1/)
  assert.match(textOf(message(pane, 2)), /schema drafted/)

  env.backend.addPost('sw1', { author: 'verifier', text: 'tests pass' })
  await env.tick()
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
  assert.match(textOf(message(pane, 3)), /tests pass/)
})

test('model-written post text is rendered as text, never as HTML', async () => {
  const { pane } = await board([{ author: 'impl-1', text: '<img src=x onerror="alert(1)"><b>bold</b> done' }])
  const post = message(pane, 1)
  assert.match(post.textContent, /<img src=x onerror="alert\(1\)"><b>bold<\/b> done/)
  assert.ok(absent(pane, 'img'))
  assert.ok(absent(pane, 'b'))
})

const postHead = (pane, seq) => message(pane, seq)?.querySelector('[data-post-head]') ?? null
const postBody = (pane, seq) => message(pane, seq)?.querySelector('[data-post-body]') ?? null
const mentionChips = (root) =>
  root
    ? [...root.querySelectorAll('[data-mention]')].map((el) => ({
        name: el.getAttribute('data-mention'),
        text: el.textContent,
        title: el.getAttribute('title'),
      }))
    : []

function horizontalPaddingPx(el) {
  const raw = el?.style?.paddingLeft || el?.style?.padding?.split(/\s+/)[1] || el?.style?.padding || ''
  const match = /^([0-9.]+)(px|rem)$/.exec(raw.trim())
  if (!match) return Number.NaN
  return match[2] === 'rem' ? Number(match[1]) * 16 : Number(match[1])
}

test('routed @mentions in a post render as Mention chips while leading routed names move to the header', async () => {
  const { pane } = await board([
    { author: 'coordinator', text: '@impl-1 please check with @verifier', mentions: ['impl-1', 'verifier'], mention_all: false },
  ])
  assert.match(textOf(message(pane, 1).querySelector('[data-post-routing]')), /→\s*@impl-1,\s*@verifier/)
  assert.equal(textOf(postBody(pane, 1)), 'please check with @verifier')
  const mentions = [...message(pane, 1).querySelectorAll('[data-mention]')].map((el) => el.getAttribute('data-mention'))
  assert.deepEqual(mentions, ['verifier'])
  assert.equal(textOf(message(pane, 1).querySelector('[data-mention="verifier"]')), '@verifier')
})

test('Unaddressed posts keep @name as plain text while identical routed posts render Mention chips, and filters match stored routing', async () => {
  const { env, pane } = await board([
    { author: 'coordinator', text: 'Ask @verifier about #1, please.', mentions: [], mention_all: false },
    { author: 'coordinator', text: 'Ask @verifier about #1, please.', mentions: ['verifier'], mention_all: false },
    { author: 'coordinator', text: 'Wait for @scout before merging.', mentions: [], mention_all: false },
  ])

  const head1 = postHead(pane, 1)
  const body1 = postBody(pane, 1)
  assert.equal(Boolean(head1), true)
  assert.equal(Boolean(body1), true)
  assert.equal(absent(head1, '[data-post-routing]'), true)
  assert.equal(absent(head1, '[data-mention]'), true)
  assert.equal(body1.textContent, 'Ask @verifier about #1, please.')
  assert.equal(absent(body1, '[data-mention]'), true, 'Unaddressed post must not render Mention chips')
  assert.equal(body1.querySelectorAll('[title]:not([data-seq-ref])').length, 0, 'Unaddressed post must not attach Mention hover titles')

  const head2 = postHead(pane, 2)
  const body2 = postBody(pane, 2)
  assert.equal(Boolean(head2), true)
  assert.equal(Boolean(body2), true)
  assert.equal(textOf(head2.querySelector('[data-post-routing]')), '→ @verifier')
  assert.equal(absent(head2, '[data-mention]'), true)
  assert.equal(body2.textContent, 'Ask @verifier about #1, please.')
  assert.deepEqual(mentionChips(body2), [{ name: 'verifier', text: '@verifier', title: '@verifier · now: Working' }])

  // Enlisting @scout later must not retroactively turn an old Unaddressed post into a Mention chip.
  env.backend.setMembers('sw1', [...members, member('scout', { role: 'scout', status: 'working' })])
  await env.tick()
  const head3 = postHead(pane, 3)
  const body3 = postBody(pane, 3)
  assert.equal(absent(head3, '[data-post-routing]'), true)
  assert.equal(body3.textContent, 'Wait for @scout before merging.')
  assert.equal(absent(body3, '[data-mention]'), true)
  assert.equal(body3.querySelectorAll('[title]').length, 0)

  // To vs Unaddressed filters still follow stored routing.
  await click(pane.querySelector('[data-board-filter-toggle]'))
  await setScopeTo(pane, 'verifier')
  assert.deepEqual(shownSeqs(pane), [2])
  await clearScopeByChip(pane, 'verifier')
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
  await click(pane.querySelector('[data-board-category="unaddressed"]'))
  assert.deepEqual(shownSeqs(pane), [3, 1])
  await click(pane.querySelector('[data-board-category="unaddressed"]'))
  assert.deepEqual(shownSeqs(pane), [3, 2, 1])
})

test('mixed routed and plain @names highlight only stored mentions case-insensitively while preserving spelling and whitespace', async () => {
  const roster = [...members, member('scout', { role: 'scout', status: 'working' })]
  const text1 = 'Check  @Verifier,  @VERIFIER!  Skip @impl-1, @scout, @ghost, and a@b.io.\n```\n@verifier\n```'
  const text2 = 'Pair @Impl-1 with @verifier; leave @scout and @unknown plain.'
  const { pane } = await board(
    [
      { author: 'coordinator', text: text1, mentions: ['verifier'], mention_all: false },
      { author: 'coordinator', text: text2, mentions: ['impl-1', 'verifier'], mention_all: false },
    ],
    { members: roster },
  )

  const head1 = postHead(pane, 1)
  const body1 = postBody(pane, 1)
  assert.equal(textOf(head1.querySelector('[data-post-routing]')), '→ @verifier')
  assert.equal(absent(head1, '[data-mention]'), true)
  assert.equal(body1.textContent, text1.replaceAll('```\n', '').replace('```', ''), 'all but the marks of the block')
  assert.equal(body1.querySelector('pre').textContent, '@verifier\n')
  assert.deepEqual(
    mentionChips(body1).map(({ name, text }) => ({ name, text })),
    [
      { name: 'verifier', text: '@Verifier' },
      { name: 'verifier', text: '@VERIFIER' },
    ],
    'only stored mentions render as Mention chips, preserving visible spelling',
  )
  assert.deepEqual(mentionChips(body1), [
    { name: 'verifier', text: '@Verifier', title: '@verifier · now: Working' },
    { name: 'verifier', text: '@VERIFIER', title: '@verifier · now: Working' },
  ])

  const head2 = postHead(pane, 2)
  const body2 = postBody(pane, 2)
  assert.equal(textOf(head2.querySelector('[data-post-routing]')), '→ @impl-1, @verifier')
  assert.equal(absent(head2, '[data-mention]'), true)
  assert.equal(body2.textContent, text2)
  assert.deepEqual(mentionChips(body2), [
    { name: 'impl-1', text: '@Impl-1', title: '@impl-1 · now: Working' },
    { name: 'verifier', text: '@verifier', title: '@verifier · now: Working' },
  ])
  assert.equal(absent(body2, '[data-mention="scout"]'), true)
  assert.equal(absent(body2, '[data-mention="unknown"]'), true)
})

test('@all renders as a Mention chip only when mention_all is set and does not license unrouted @names', async () => {
  const { pane } = await board([
    { author: 'coordinator', text: 'Do not wake @all, @ALL, or @verifier yet.', mentions: [], mention_all: false },
    { author: 'coordinator', text: 'Heads up @all and @ALL; ask @verifier later.', mentions: [], mention_all: true },
    { author: 'coordinator', text: 'Update @all: @verifier owns this, not @impl-1.', mentions: ['verifier'], mention_all: true },
  ])

  const head1 = postHead(pane, 1)
  const body1 = postBody(pane, 1)
  assert.equal(absent(head1, '[data-post-routing]'), true)
  assert.equal(body1.textContent, 'Do not wake @all, @ALL, or @verifier yet.')
  assert.equal(absent(body1, '[data-mention]'), true, '@all without mention_all must stay plain text')

  const head2 = postHead(pane, 2)
  const body2 = postBody(pane, 2)
  assert.equal(textOf(head2.querySelector('[data-post-routing]')), '→ @all')
  assert.equal(body2.textContent, 'Heads up @all and @ALL; ask @verifier later.')
  assert.deepEqual(mentionChips(body2), [
    { name: 'all', text: '@all', title: '@all' },
    { name: 'all', text: '@ALL', title: '@all' },
  ])
  assert.equal(absent(body2, '[data-mention="verifier"]'), true)

  const head3 = postHead(pane, 3)
  const body3 = postBody(pane, 3)
  assert.equal(textOf(head3.querySelector('[data-post-routing]')), '→ @verifier, @all')
  assert.equal(body3.textContent, 'Update @all: @verifier owns this, not @impl-1.')
  assert.deepEqual(mentionChips(body3), [
    { name: 'all', text: '@all', title: '@all' },
    { name: 'verifier', text: '@verifier', title: '@verifier · now: Working' },
  ])
  assert.equal(absent(body3, '[data-mention="impl-1"]'), true)
})

test('leading routed mentions strip only when text follows, and names-only posts show their original text with Board chips', async () => {
  const roster = [
    ...members,
    member('impl-2', { status: 'working' }),
    member('scout', { role: 'scout', status: 'working' }),
  ]
  const { pane } = await board(
    [
      {
        author: 'coordinator',
        text: '@impl, @verifier: review #2 with @scout',
        mentions: ['impl-1', 'impl-2', 'verifier', 'scout'],
        mention_all: false,
      },
      { author: 'coordinator', text: '@verifier @scout check logs', mentions: ['verifier'], mention_all: false },
      { author: 'coordinator', text: '@verifier', mentions: ['verifier'], mention_all: false },
      { author: 'coordinator', text: '@verifier  @scout', mentions: ['verifier', 'scout'], mention_all: false },
      { author: 'coordinator', text: '@all', mentions: [], mention_all: true },
      { author: 'coordinator', text: '@impl', mentions: ['impl-1', 'impl-2'], mention_all: false },
    ],
    { members: roster },
  )

  // #3: single routed name alone renders original text through the Board chip rule (never empty).
  assert.equal(textOf(postHead(pane, 3).querySelector('[data-post-routing]')), '→ @verifier')
  assert.equal(postBody(pane, 3).textContent, '@verifier', 'names-only post must render original text, not an empty body')
  assert.deepEqual(mentionChips(postBody(pane, 3)), [{ name: 'verifier', text: '@verifier', title: '@verifier · now: Working' }])

  // #4: multiple routed names alone keep original spacing and render both chips.
  assert.equal(textOf(postHead(pane, 4).querySelector('[data-post-routing]')), '→ @verifier, @scout')
  assert.equal(postBody(pane, 4).textContent, '@verifier  @scout', 'multi-name names-only post must keep original spacing')
  assert.deepEqual(mentionChips(postBody(pane, 4)), [
    { name: 'verifier', text: '@verifier', title: '@verifier · now: Working' },
    { name: 'scout', text: '@scout', title: '@scout · now: Working' },
  ])

  // #5: broadcast-only post keeps original @all text and broadcast chip.
  assert.equal(textOf(postHead(pane, 5).querySelector('[data-post-routing]')), '→ @all')
  assert.equal(postBody(pane, 5).textContent, '@all')
  assert.deepEqual(mentionChips(postBody(pane, 5)), [{ name: 'all', text: '@all', title: '@all' }])

  // #6: a group prefix that reached Members keeps its text and is marked, like any other name that calls.
  assert.equal(textOf(postHead(pane, 6).querySelector('[data-post-routing]')), '→ @impl-1, @impl-2')
  assert.equal(postBody(pane, 6).textContent, '@impl')
  assert.deepEqual(mentionChips(postBody(pane, 6)), [{ name: 'impl', text: '@impl', title: '@impl' }])

  // #1: legitimate leading run (including group prefix @impl) strips cleanly before tail text.
  assert.equal(textOf(postHead(pane, 1).querySelector('[data-post-routing]')), '→ @impl-1, @impl-2, @verifier, @scout')
  assert.equal(postBody(pane, 1).textContent, 'review #2 with @scout')
  assert.deepEqual(mentionChips(postBody(pane, 1)), [{ name: 'scout', text: '@scout', title: '@scout · now: Working' }])

  // #2: leading run stops at unrouted @scout, which stays plain text.
  assert.equal(textOf(postHead(pane, 2).querySelector('[data-post-routing]')), '→ @verifier')
  assert.equal(postBody(pane, 2).textContent, '@scout check logs')
  assert.equal(absent(postBody(pane, 2), '[data-mention]'), true)
})

test('Mention chip hover titles show handle and current Member status in en and pt-BR, or handle alone when absent', async () => {
  const roster = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'working' }),
    member('verifier', { role: 'verifier', status: 'review' }),
    member('idle-1', { status: 'idle', run_state: 'stopped' }),
    member('done-1', { status: 'done', run_state: 'stopped' }),
    member('attn-1', { status: 'needs_attention', run_state: 'stopped' }),
    member('wait-1', { status: 'needs_attention', run_state: 'stopped', waiting_on: ['verifier'] }),
    member('queued-1', { status: 'queued', run_state: 'planned' }),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_200 }),
    member('nostate-1', { status: null, run_state: 'stopped' }),
  ]
  const posts = [
    {
      author: 'impl-1',
      text: 'Status check: @all @impl-1 @verifier @idle-1 @done-1 @attn-1 @wait-1 @queued-1 @old-1 @nostate-1 @missing-1',
      mentions: ['impl-1', 'verifier', 'idle-1', 'done-1', 'attn-1', 'wait-1', 'queued-1', 'old-1', 'nostate-1', 'missing-1'],
      mention_all: true,
    },
  ]

  const expectedByLang = [
    [
      'en',
      [
        ['all', '@all'],
        ['impl-1', '@impl-1 · now: Working'],
        ['verifier', '@verifier · now: In review'],
        ['idle-1', '@idle-1 · now: Standing by after a Run'],
        ['done-1', '@done-1 · now: Done'],
        ['attn-1', '@attn-1 · now: Needs attention'],
        ['wait-1', '@wait-1 · now: Waiting on @verifier'],
        ['queued-1', '@queued-1 · now: Not started'],
        ['old-1', '@old-1 · now: Retired'],
        ['nostate-1', '@nostate-1'],
        ['missing-1', '@missing-1'],
      ],
    ],
    [
      'pt-BR',
      [
        ['all', '@all'],
        ['impl-1', '@impl-1 · agora: Trabalhando'],
        ['verifier', '@verifier · agora: Em revisão'],
        ['idle-1', '@idle-1 · agora: Em espera após um Run'],
        ['done-1', '@done-1 · agora: Concluído'],
        ['attn-1', '@attn-1 · agora: Precisa de atenção'],
        ['wait-1', '@wait-1 · agora: Aguardando @verifier'],
        ['queued-1', '@queued-1 · agora: Não iniciado'],
        ['old-1', '@old-1 · agora: Encerrado'],
        ['nostate-1', '@nostate-1'],
        ['missing-1', '@missing-1'],
      ],
    ],
  ]

  for (const [language, expected] of expectedByLang) {
    const { pane } = await board(posts, { members: roster }, { language })
    const chips = mentionChips(postBody(pane, 1))
    assert.deepEqual(
      chips.map((c) => [c.name, c.title]),
      expected,
      `hover titles in ${language}`,
    )
    for (const chip of chips) {
      assert.doesNotMatch(chip.title ?? '', /\b(?:read|woke|wake|lido|acord)\b/i, `${language} title for ${chip.name}`)
    }
    await cleanup()
    for (const env of openedEnvs.splice(0).reverse()) env.unload()
  }
})

test('Mention chip hover title updates on live Member status and language changes without altering stored routing', async () => {
  const { env, pane } = await board(
    [
      { author: 'coordinator', text: 'Note about @verifier before enlistment', mentions: [], mention_all: false },
      { author: 'coordinator', text: 'Check @verifier on #1', mentions: ['verifier'], mention_all: false },
    ],
    {},
    { language: 'auto' },
  )

  const titleOf = (seq, name) => postBody(pane, seq)?.querySelector(`[data-mention="${name}"]`)?.getAttribute('title') ?? null

  assert.equal(textOf(postHead(pane, 2).querySelector('[data-post-routing]')), '→ @verifier')
  assert.equal(titleOf(2, 'verifier'), '@verifier · now: Working', 'initial routed chip hover shows live English status')
  assert.equal(absent(postHead(pane, 1), '[data-post-routing]'), true)
  assert.equal(absent(postBody(pane, 1), '[data-mention]'), true)

  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'working' }),
    member('verifier', { role: 'verifier', status: 'review' }),
  ])
  await env.tick()
  assert.equal(titleOf(2, 'verifier'), '@verifier · now: In review')
  assert.equal(textOf(postHead(pane, 2).querySelector('[data-post-routing]')), '→ @verifier')
  assert.equal(absent(postBody(pane, 1), '[data-mention]'), true)

  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'working' }),
    member('verifier', { role: 'verifier', status: 'done', run_state: 'stopped' }),
  ])
  await env.tick()
  assert.equal(titleOf(2, 'verifier'), '@verifier · now: Done')

  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'working' }),
    member('verifier', { role: 'verifier', status: 'done', run_state: 'killed', killed_at: 1_800_000_200 }),
  ])
  await env.tick()
  assert.equal(titleOf(2, 'verifier'), '@verifier · now: Retired')

  await act(async () => {
    env.fake.locale = 'pt-BR'
  })
  assert.equal(titleOf(2, 'verifier'), '@verifier · agora: Encerrado')

  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { status: 'working' }),
    member('verifier', { role: 'verifier', status: 'review', run_state: 'running' }),
  ])
  await env.tick()
  assert.equal(titleOf(2, 'verifier'), '@verifier · agora: Em revisão')
  assert.equal(textOf(postHead(pane, 2).querySelector('[data-post-routing]')), '→ @verifier')
  assert.equal(absent(postHead(pane, 1), '[data-post-routing]'), true)
  assert.equal(absent(postBody(pane, 1), '[data-mention]'), true)

  await act(async () => {
    env.fake.locale = 'en'
  })
  assert.equal(titleOf(2, 'verifier'), '@verifier · now: In review')
})

test('Mention chips are non-focusable and visually quieter than #seq citations while #seq buttons remain in tab order', async () => {
  const { pane } = await board([
    { author: 'coordinator', text: 'initial plan', mentions: [], mention_all: false },
    { author: 'impl-1', text: 'Check @verifier and @all on #1 before shipping.', mentions: ['verifier'], mention_all: true },
  ])

  const body = postBody(pane, 2)
  assert.equal(Boolean(body), true)
  const verifierChip = body.querySelector('[data-mention="verifier"]')
  const allChip = body.querySelector('[data-mention="all"]')
  const seqRef = body.querySelector('[data-seq-ref="1"]')
  assert.equal(Boolean(verifierChip), true)
  assert.equal(Boolean(allChip), true)
  assert.equal(Boolean(seqRef), true)

  const seqBg = seqRef.style.background
  const seqPadX = horizontalPaddingPx(seqRef)
  assert.equal(seqRef.tagName, 'BUTTON')
  assert.equal(seqRef.getAttribute('type'), 'button')
  assert.equal(seqRef.tabIndex, 0)
  assert.equal(seqRef.style.cursor, 'pointer')
  assert.match(seqRef.style.border, /solid/)
  assert.match(seqRef.style.fontFamily, /mono/i)
  assert.equal(Number.isFinite(seqPadX) && seqPadX > 0, true)

  for (const [label, chip] of [
    ['verifier', verifierChip],
    ['all', allChip],
  ]) {
    assert.equal(chip.tagName, 'SPAN', `${label} is a span`)
    assert.equal(chip.getAttribute('tabindex'), null, `${label} has no tabindex`)
    assert.equal(chip.tabIndex < 0, true, `${label} is not focusable`)
    assert.equal(chip.getAttribute('role'), null, `${label} has no ARIA role`)
    assert.equal(chip.children.length, 0, `${label} has no inner dot or custom tooltip node`)
    assert.equal(chip.closest('button, a[href], [tabindex]:not([tabindex="-1"])') === null, true, `${label} has no interactive ancestor`)
    assert.equal(
      chip.style.border === '' || chip.style.border === 'none' || chip.style.borderStyle === 'none',
      true,
      `${label} has no border`,
    )
    assert.notEqual(chip.style.cursor, 'pointer', `${label} has no pointer cursor`)
    assert.notEqual(chip.style.textDecoration, 'underline', `${label} is not underlined`)
    assert.doesNotMatch(chip.style.fontFamily, /mono/i, `${label} does not use citation monospace font`)
    assert.equal(chip.style.background.includes('var(--'), true, `${label} uses a host theme variable background`)
    assert.notEqual(chip.style.background, seqBg, `${label} uses a quieter background fill than #seq`)
    const chipPadX = horizontalPaddingPx(chip)
    assert.equal(Number.isFinite(chipPadX) && chipPadX > 0 && chipPadX < seqPadX, true, `${label} padding (${chipPadX}px) is tighter than #seq (${seqPadX}px)`)
  }

  const tabbable = [...body.querySelectorAll('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].map((el) => ({
    tag: el.tagName,
    seqRef: el.getAttribute('data-seq-ref'),
    mention: el.getAttribute('data-mention'),
    text: textOf(el),
  }))
  assert.deepEqual(tabbable, [{ tag: 'BUTTON', seqRef: '1', mention: null, text: '#1' }])

  await click(verifierChip)
  assert.equal(message(pane, 1).getAttribute('data-focused'), null)
  assert.equal(message(pane, 2).getAttribute('data-focused'), null)

  await click(seqRef)
  assert.equal(message(pane, 1).getAttribute('data-focused'), 'true')
  assert.equal(message(pane, 2).getAttribute('data-focused'), null)
})

test('#seq links in a post and its refs jump to that post', async () => {
  const { pane } = await board([
    { author: 'coordinator', text: 'plan' },
    { author: 'impl-1', text: 'draft' },
    { author: 'verifier', text: 'see #2 for the draft', refs: [1] },
  ])
  const post = message(pane, 3)
  const ref2 = button(post, '#2')
  const ref1 = button(post, '#1')
  assert.equal(ref2.tagName, 'BUTTON')
  assert.equal(ref2.tabIndex, 0)
  assert.equal(ref1.tagName, 'BUTTON')
  assert.equal(ref1.tabIndex, 0)
  await click(ref2)
  assert.equal(message(pane, 2).getAttribute('data-focused'), 'true')
  assert.equal(message(pane, 3).getAttribute('data-focused'), null)
  await click(ref1)
  assert.equal(message(pane, 1).getAttribute('data-focused'), 'true')
})

test('clicking the same #seq link again scrolls to that post again', async () => {
  const scrolled = []
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {
    scrolled.push(this.getAttribute('data-seq'))
  }
  try {
    const { pane } = await board([{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'see #2' }])
    scrolled.length = 0
    await click(button(message(pane, 4), '#2'))
    assert.deepEqual(scrolled, ['2'])
    await click(button(message(pane, 4), '#2'))
    assert.deepEqual(scrolled, ['2', '2'])
  } finally {
    delete window.HTMLElement.prototype.scrollIntoView
  }
})

test('a jump to a post older than the loaded window loads earlier posts first', async () => {
  const posts = Array.from({ length: 230 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  posts.push({ author: 'verifier', text: 'regression came from #3' })
  const { env, pane } = await board(posts)
  assert.ok(message(pane, 3) === null)
  await click(button(message(pane, 231), '#3'))
  await env.tick()
  assert.ok(message(pane, 3), 'post #3 loaded')
  assert.equal(message(pane, 3).getAttribute('data-focused'), 'true')
})

test('author and mention filters narrow the feed', async () => {
  const { pane } = await board([
    { author: 'coordinator', text: '@impl-1 start' },
    { author: 'impl-1', text: 'on it' },
    { author: 'coordinator', text: '@verifier review please' },
    { author: 'coordinator', text: '@all stand-up' },
  ])
  await click(pane.querySelector('[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  assert.deepEqual(shownSeqs(pane), [2])
  await clearScopeByChip(pane, 'impl-1')
  await setScopeTo(pane, 'verifier')
  assert.deepEqual(shownSeqs(pane), [4, 3])
  await clearScopeByChip(pane, 'verifier')
  assert.deepEqual(shownSeqs(pane), [4, 3, 2, 1])
})

test('Load earlier pages backwards with before_seq until the start of the Board', async () => {
  const posts = Array.from({ length: 250 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  const { env, pane } = await board(posts)
  assert.equal(shownSeqs(pane)[0], 250)
  assert.equal(shownSeqs(pane).length, 200)
  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  assert.ok(env.paths().includes('/swarms/sw1/messages?before_seq=51&limit=100'), env.paths().join(', '))
  assert.equal(shownSeqs(pane)[0], 200)
  assert.equal(shownSeqs(pane).length, 200)
  assert.equal(shownSeqs(pane).at(-1), 1)
  assert.equal(hasButton(pane, 'Load earlier'), false)
})

const firstNew = (pane) => pane.querySelector('[data-unread-divider]')?.previousElementSibling?.getAttribute('data-seq') ?? null

test('posts that arrive while the Board is filtered stay unread for the next unfiltered visit', async () => {
  const { env, pane } = await board([
    { author: 'impl-1', text: 'one' },
    { author: 'coordinator', text: 'two' },
  ])
  await env.advance(750)
  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  await click(pane.querySelector('[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  env.backend.addPost('sw1', { author: 'coordinator', text: 'three' })
  env.backend.addPost('sw1', { author: 'coordinator', text: 'four' })
  await env.tick()
  assert.deepEqual(shownSeqs(pane), [1], 'the new posts were filtered out')
  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  assert.deepEqual(shownSeqs(pane), [1], 'the scope came back with the tab')
  await clearScopeByChip(pane, 'impl-1')
  assert.equal(firstNew(pane), '3')
})

test('posts that arrive while the window is hidden stay unread for the next visible visit', async () => {
  const { env, pane } = await board([{ text: 'one' }, { text: 'two' }])
  await env.advance(750)
  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  await setDocumentHidden(true)
  env.backend.addPost('sw1', { text: 'three' })
  env.backend.addPost('sw1', { text: 'four' })
  await env.tick()
  await click(button(pane, 'Overview'))
  await setDocumentHidden(false)
  await click(button(pane, 'Board'))
  assert.equal(firstNew(pane), '3')
})

/** A Board of ten posts with a laid-out feed (300 px viewport, 100 px per post), scrolled up. */
async function scrolledUp() {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const { env, pane } = await board(Array.from({ length: 10 }, (_, i) => ({ text: `post ${i + 1}` })))
  await env.advance(750)
  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  await scrollFeed(pane, 200)
  env.backend.addPost('sw1', { text: 'eleven' })
  env.backend.addPost('sw1', { text: 'twelve' })
  await env.tick()
  return { env, pane }
}

const revisit = async (pane) => {
  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
}

test('posts that arrive while the Board is scrolled up stay unread for the next visit', async () => {
  const { pane } = await scrolledUp()
  await revisit(pane)
  assert.equal(firstNew(pane), '11')
})

test('scrolling back to the latest post marks the arrivals read', async () => {
  const { env, pane } = await scrolledUp()
  await scrollFeed(pane, 0)
  await env.advance(750)
  await revisit(pane)
  assert.ok(absent(pane, '[data-unread-divider]'), 'read once the viewer reached them')
})

test('"Jump to latest" marks the arrivals read', async () => {
  const { env, pane } = await scrolledUp()
  await click(button(pane, /^Latest/))
  await env.advance(750)
  await revisit(pane)
  assert.ok(absent(pane, '[data-unread-divider]'))
})

test('a jump from a Member row to an older post does not mark the Board read', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const posts = Array.from({ length: 10 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  const swarm = { members: [member('impl-1', { last_post_seq: 1 })], posts }
  const { env, pane } = await openMembers({ swarm })
  env.ctx.storage.set(readMarkKey(), 1)
  await click(button(memberRow(pane, 'impl-1'), '#1'))
  assert.equal(pane.querySelector('[role="tab"][aria-selected="true"] [data-tab-label]').textContent, 'Board')
  const feed = pane.querySelector('[data-board-feed]')
  assert.equal(feed.scrollTop, feed.scrollHeight - feed.clientHeight, 'the feed is at the oldest post, on #1')
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 1, 'the mark did not move')
})

test('a tab switch after a jump keeps the Board at the target and marks nothing read', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const posts = Array.from({ length: 10 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  const { env, pane } = await openMembers({ swarm: { members: [member('impl-1', { last_post_seq: 1 })], posts } })
  await click(button(memberRow(pane, 'impl-1'), '#1'))
  await revisit(pane)
  await env.advance(750)
  const feed = pane.querySelector('[data-board-feed]')
  assert.equal(feed.scrollTop, 700)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), null, 'the mark waits for the reader')
})

test('an unread divider marks the posts that arrived since the Board was last viewed', async () => {
  const { env, pane } = await board([{ text: 'one' }, { text: 'two' }])
  assert.ok(absent(pane, '[data-unread-divider]'), 'nothing is unread on the first visit')
  await env.advance(750)

  await click(button(pane, 'Overview'))
  env.backend.addPost('sw1', { text: 'three' })
  env.backend.addPost('sw1', { text: 'four' })
  await env.tick()
  await click(button(pane, 'Board'))
  const divider = pane.querySelector('[data-unread-divider]')
  assert.ok(divider, 'divider after new posts')
  assert.equal(divider.previousElementSibling.getAttribute('data-seq'), '3')
  assert.match(textOf(divider), /New/)
  await env.advance(750)

  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  assert.ok(absent(pane, '[data-unread-divider]'), 'read once viewed')
})
