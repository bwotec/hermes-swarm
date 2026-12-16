// The Members tab: one row per Member (role, option, Run state, Run count, unread flag, last post)
// and the Lead row that opens the Lead session.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, memberRow, openMembers, run, textOf } from './harness.mjs'

afterEach(cleanup)

const roster = [
  member('impl-1', { option_hint: 'code', subagent_id: 'sa-1', child_session_id: 'child-1' }),
  member('verifier', { role: 'verifier', option_hint: 'review', run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  member('coordinator', { role: 'coordinator', status: 'queued', rule: 'awaiting_start' }),
]
const runs = [
  run('impl-1', { subagent_id: 'sa-1', child_session_id: 'child-1', ended_at: 1_800_000_100, end_status: 'completed' }),
  run('impl-1', { subagent_id: 'sa-1', child_session_id: 'child-1' }),
]

/** The Members tab of a Swarm `Ship` holding `members` and `runs`. */
const membersTab = ({ members = roster, runsOf = runs, language, posts } = {}) =>
  openMembers({ language, swarm: { members, runs: runsOf, posts } })

const rowOf = memberRow

test('the Members tab lists every Member with state word, option, Run count and rule tooltip, the Lead first', async () => {
  const { pane } = await membersTab()
  assert.ok(absent(pane, '[data-members-stub]'), 'no stub any more')
  const names = [...pane.querySelectorAll('[data-member-row]')].map((row) => row.getAttribute('data-member-row'))
  assert.deepEqual(names, ['coordinator', 'impl-1', 'verifier'])
  const impl = textOf(rowOf(pane, 'impl-1'))
  for (const part of ['@impl-1', 'Working', 'Route: not recorded yet', '2 Runs']) {
    assert.ok(impl.includes(part), `${part} in: ${impl}`)
  }
  assert.equal(
    rowOf(pane, 'impl-1').querySelector('[data-tip]')?.getAttribute('data-tip'),
    'Rule: run_state == running · Run: running',
  )
  const verifier = textOf(rowOf(pane, 'verifier'))
  for (const part of ['@verifier', 'Not started', 'Planned route: default', '0 Runs']) {
    assert.ok(verifier.includes(part), `${part} in: ${verifier}`)
  }
  assert.equal(
    rowOf(pane, 'verifier').querySelector('[data-tip]')?.getAttribute('data-tip'),
    'Rule: Waiting for the Member to start · Run: planned',
  )
  assert.match(textOf(rowOf(pane, 'coordinator')), /Lead · Not started/)
})

test('the Lead row opens the Lead session through host.openSession and nothing else', async () => {
  const { env, pane } = await membersTab()
  env.clearCalls()
  await click(button(rowOf(pane, 'coordinator'), 'Lead session'))
  assert.deepEqual(env.fake.openedSessions.map((o) => o.sessionId), ['lead-session'])
  assert.equal(env.fake.requests.length, 0, 'no gateway request')
  assert.ok(env.calls.every((c) => !c.opts?.method), 'no write')
})

test('a Lead session the host cannot open leaves a notice, not an unhandled rejection', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const openSession = host.openSession
  host.openSession = async () => {
    throw new Error('hydration timed out')
  }
  try {
    const { pane } = await membersTab()
    await click(button(rowOf(pane, 'coordinator'), 'Lead session'))
    assert.match(textOf(pane.querySelector('[role="status"]')), /Could not open the Lead session/)
  } finally {
    host.openSession = openSession
  }
})

test('without host.openSession the Lead row has no dead button', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const openSession = host.openSession
  host.openSession = undefined
  try {
    const { pane } = await membersTab()
    assert.equal(textOf(rowOf(pane, 'coordinator')).includes('Lead session'), false)
  } finally {
    host.openSession = openSession
  }
})

test('the row controls are quiet native text buttons with theme ink and accessible names', async () => {
  const { pane } = await membersTab()
  for (const [name, label] of [
    ['coordinator', 'Lead session'],
    ['impl-1', 'Transcript'],
  ]) {
    const control = button(rowOf(pane, name), label)
    assert.equal(control.getAttribute('type'), 'button')
    assert.equal(control.style.background, 'transparent', `${label}: quiet transparent surface`)
    assert.match(control.style.color, /^var\(--[\w-]+\b/, `${label}: host theme ink`)
  }
  assert.equal(button(rowOf(pane, 'impl-1'), 'Transcript').getAttribute('aria-label'), 'Transcript for @impl-1')
})

test('at 360 px nothing is clipped: headers wrap and long words break', async () => {
  const name = 'implementer-with-a-very'
  const members = [member(name, { option_hint: 'a-very-long-route-name-without-spaces', last_post_seq: 1 })]
  const { pane } = await membersTab({ members, posts: [{ author: name, text: 'x'.repeat(400) }] })
  const row = rowOf(pane, name)
  const head = row.querySelector('[data-member-head]')
  assert.equal(head !== null, true, 'Line 1 header')
  assert.equal(head.style.flexWrap, 'wrap', 'the header wraps')
  assert.notEqual(row.querySelector('[data-status]')?.style.overflow, 'hidden', 'state word is never clipped')
  assert.equal(row.querySelector('[data-last-post]') !== null, true, 'post preview is present')
  assert.equal(row.style.overflow === 'hidden', false, 'the row never hides overflow')
})

for (const [language, one, many, words, lastPostLabel, runTip] of [
  [
    'en',
    '1 Run',
    '2 Runs',
    ['Route: not recorded yet', 'Planned route: default', 'Transcript', 'Run started · no post yet', 'Working'],
    'Last post #1',
    /Run: running/,
  ],
  [
    'pt-BR',
    '1 Run',
    '2 Runs',
    ['Rota: ainda não registrada', 'Rota prevista: padrão', 'Transcrição', 'Run iniciado · ainda sem post', 'Trabalhando'],
    'Último post #1',
    /Execução: em execução/,
  ],
]) {
  test(`${language}: the Run count is singular for 1 and plural for 0 and 2, and the row is translated`, async () => {
    const members = [
      member('impl-1', { option_hint: 'code', last_post_seq: 1 }),
      member('impl-2', { option_hint: 'code' }),
      member('impl-3', { option_hint: 'code' }),
    ]
    const runsOf = [run('impl-1'), run('impl-2'), run('impl-2')]
    const { pane } = await membersTab({ language, members, runsOf, posts: [{ author: 'impl-1', text: 'hi' }] })
    const phrase = (n, text) => new RegExp(`(^|[^\\d])${n} ${text.split(' ')[1]}(?![\\p{L}])`, 'u')
    // The mono stamp on Line 1: [option · ]Run count[ · #seq].
    const stamp = (name) => textOf(rowOf(pane, name).querySelector('[data-member-stamp]'))
    assert.match(stamp('impl-1'), phrase(1, one))
    assert.match(stamp('impl-2'), phrase(2, many))
    assert.match(stamp('impl-3'), phrase(0, many))
    assert.equal(button(rowOf(pane, 'impl-1'), '#1').getAttribute('aria-label'), lastPostLabel)
    assert.match(rowOf(pane, 'impl-1').querySelector('[data-tip]')?.getAttribute('data-tip') ?? '', runTip)
    for (const word of words) assert.ok(textOf(pane).includes(word), `${word} in the ${language} pane`)
  })
}

test('a Member whose latest finished Run ended with unread posts carries the unread badge', async () => {
  const { pane } = await membersTab({
    runsOf: [
      ...runs,
      run('verifier', { subagent_id: 'sa-2', ended_at: 1_800_000_050, end_status: 'completed', ended_with_unread: false }),
      run('verifier', { subagent_id: 'sa-2', ended_at: 1_800_000_200, end_status: 'completed', ended_with_unread: true }),
    ],
  })
  const badge = rowOf(pane, 'verifier').querySelector('[data-ended-unread]')
  assert.ok(badge !== null, 'the verifier row has the badge')
  assert.equal(textOf(badge), 'Had unread Mentions when its last Run ended')
  assert.ok(absent(rowOf(pane, 'impl-1'), '[data-ended-unread]'), 'impl-1 ended its Run with nothing unread')
})

test('a Member row previews its latest Board post; its #seq opens and focuses that post on the Board', async () => {
  const long = `Ready for review @verifier ${'x'.repeat(300)}`
  const members = [member('impl-1', { option_hint: 'code', subagent_id: 'sa-1', last_post_seq: 2 }), roster[1], roster[2]]
  const posts = [{ author: 'impl-1', text: 'first' }, { author: 'impl-1', text: long }, { author: 'coordinator', text: 'ok' }]
  const { pane } = await membersTab({ members, posts })
  const preview = rowOf(pane, 'impl-1').querySelector('[data-last-post]')
  assert.equal(preview !== null, true, 'a preview line')
  assert.match(textOf(preview), /^Ready for review @verifier x+…$/)
  assert.ok(textOf(preview).length < 130, 'cut short')
  assert.ok(absent(rowOf(pane, 'verifier'), '[data-last-post]'), 'no preview without a post')
  assert.match(textOf(rowOf(pane, 'verifier')), /No posts yet/)
  assert.doesNotMatch(textOf(rowOf(pane, 'verifier')), /Run started/)
  const seqBtn = button(rowOf(pane, 'impl-1'), '#2')
  assert.equal(seqBtn.getAttribute('aria-label'), 'Last post #2')
  await click(seqBtn)
  assert.equal(pane.querySelector('[role="tab"][aria-selected="true"] [data-tab-label]').textContent, 'Board')
  assert.equal(pane.querySelector('[data-seq="2"]').getAttribute('data-focused'), 'true')
  assert.equal(document.activeElement?.getAttribute('data-seq'), '2')
})

test('Member row shows cleaned preview, keeps raw preview in hover title, and handles interleaved markers, #seq refs, handles, and long paths without dropping #seq', async () => {
  const cleanedRaw = '@coordinator [done] **Updated** `src/a/b/c.ts` retry logic (#12)'
  const truncatedHandles = '[done] #4 @coordinator @p…'
  const withLongPath = '[done] #4 @coordinator @verifier /root/projects/hermes/src/core/parser.py Fixed null token crash'
  const stallRaw = '@all [stall] Blocked on lock'

  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { last_post_seq: 1, last_post_preview: cleanedRaw }),
    member('impl-2', { last_post_seq: 2, last_post_preview: truncatedHandles }),
    member('impl-3', { last_post_seq: 3, last_post_preview: withLongPath }),
    member('verifier', { role: 'verifier', status: 'needs_attention', run_state: 'stopped', last_post_seq: 4, last_post_preview: stallRaw }),
  ]
  const posts = [
    { author: 'impl-1', text: cleanedRaw },
    { author: 'impl-2', text: truncatedHandles },
    { author: 'impl-3', text: withLongPath },
    { author: 'verifier', text: stallRaw },
  ]
  const { pane } = await membersTab({ members, posts })

  for (const [name, expectedText, expectedTitle] of [
    ['impl-1', '**Updated** src/a/b/c.ts retry logic (#12)', cleanedRaw],
    ['impl-2', '#4', truncatedHandles],
    ['impl-3', '#4 /root/projects/hermes/src/core/parser.py Fixed null token crash', withLongPath],
    ['verifier', '[stall] Blocked on lock', stallRaw],
  ]) {
    const previewEl = rowOf(pane, name)?.querySelector('[data-last-post]') ?? null
    assert.equal(previewEl !== null, true, `${name}: preview span present`)
    assert.equal(textOf(previewEl), expectedText, `${name}: cleaned preview text`)
    assert.equal(previewEl.getAttribute('title'), expectedTitle, `${name}: hover title keeps raw preview`)
  }
})

test('Member row cleans loaded full post before clipping, adds ellipsis to unloaded 120-char cut prefix, and does not mark exact 120-char loaded post as cut', async () => {
  // Case A: loaded full post (> 120 raw chars) is cleaned before clipping so text past raw char 120 appears.
  const fullPost = `@coordinator @verifier [done] \`src/deep/folder/parser.ts\` Fixed retry loop ${'a'.repeat(46)} PAST_120_MEMBER`
  const rawPrefix = Array.from(fullPost).slice(0, 120).join('')
  assert.equal(Array.from(rawPrefix).length, 120)
  assert.equal(rawPrefix.includes('PAST_120_MEMBER'), false)

  // Case B: unloaded 120-char cut prefix (#1 outside initial 200-post window) with interleaved markers/path shows ellipsis.
  const rawCut = `[done] #4 @coordinator @verifier /root/a/b/c.py Unloaded finding ${'b'.repeat(55)}`
  assert.equal(Array.from(rawCut).length, 120)

  // Case C: exact 120-char loaded post (#201 inside window) is NOT marked as cut.
  const exact120 = `Exact member post ${'c'.repeat(102)}`
  assert.equal(Array.from(exact120).length, 120)

  const posts = Array.from({ length: 201 }, (_, i) => {
    if (i === 0) return { author: 'w-unloaded', text: `${rawCut} UNLOADED_TAIL` }
    if (i === 199) return { author: 'w-loaded', text: fullPost }
    if (i === 200) return { author: 'w-exact', text: exact120 }
    return { author: 'coordinator', text: `post ${i + 1}` }
  })

  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('w-loaded', { last_post_seq: 200, last_post_preview: rawPrefix }),
    member('w-unloaded', { last_post_seq: 1, last_post_preview: rawCut }),
    member('w-exact', { last_post_seq: 201, last_post_preview: exact120 }),
  ]

  const { pane } = await membersTab({ members, posts })

  const loadedEl = rowOf(pane, 'w-loaded')?.querySelector('[data-last-post]') ?? null
  assert.equal(loadedEl !== null, true)
  assert.equal(textOf(loadedEl), `src/deep/folder/parser.ts Fixed retry loop ${'a'.repeat(46)} PAST_120_MEMBER`)
  assert.equal(textOf(loadedEl).endsWith('…'), false)
  assert.equal(loadedEl.getAttribute('title'), fullPost)

  const unloadedEl = rowOf(pane, 'w-unloaded')?.querySelector('[data-last-post]') ?? null
  assert.equal(unloadedEl !== null, true)
  assert.equal(textOf(unloadedEl), `#4 /root/a/b/c.py Unloaded finding ${'b'.repeat(55)}…`)
  assert.equal(unloadedEl.getAttribute('title'), rawCut)

  const exactEl = rowOf(pane, 'w-exact')?.querySelector('[data-last-post]') ?? null
  assert.equal(exactEl !== null, true)
  assert.equal(textOf(exactEl), exact120)
  assert.equal(textOf(exactEl).endsWith('…'), false)
  assert.equal(exactEl.getAttribute('title'), exact120)
})

test('Member rows keep long Windows, backticked local paths, and bracketed dynamic routes literal up to the 120-char cut, and contrast unloaded vs loaded exact 120-char path posts', async () => {
  const winFull =
    '@coordinator [checkpoint] C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts fixed double billing #12'
  const winPrefix = Array.from(winFull).slice(0, 120).join('')
  assert.equal(Array.from(winPrefix).length, 120)
  assert.equal(winPrefix.includes('invoice.ts'), false)

  const backtickFull =
    '@coordinator [checkpoint] `/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications/channels/email/preferences/page.tsx` fixed blank settings page #12'
  const backtickPrefix = Array.from(backtickFull).slice(0, 120).join('')
  assert.equal(Array.from(backtickPrefix).length, 120)
  assert.equal(backtickPrefix.includes('page.tsx'), false)

  const routeFull =
    '@coordinator [checkpoint] apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12'
  const routePrefix = Array.from(routeFull).slice(0, 120).join('')
  assert.equal(Array.from(routePrefix).length, 120)
  assert.equal(routePrefix.includes('page.tsx'), false)

  const exact120Path = `@coordinator [checkpoint] /home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors`
  assert.equal(Array.from(exact120Path).length, 120)

  const posts = Array.from({ length: 204 }, (_, i) => {
    if (i === 0) return { author: 'w-unloaded-exact', text: exact120Path }
    if (i === 200) return { author: 'w-loaded-exact', text: exact120Path }
    if (i === 201) return { author: 'w-win', text: winFull }
    if (i === 202) return { author: 'w-route', text: routeFull }
    if (i === 203) return { author: 'w-backtick', text: backtickFull }
    return { author: 'coordinator', text: `post ${i + 1}` }
  })

  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('w-win', { last_post_seq: 202, last_post_preview: winPrefix }),
    member('w-route', { last_post_seq: 203, last_post_preview: routePrefix }),
    member('w-backtick', { last_post_seq: 204, last_post_preview: backtickPrefix }),
    member('w-unloaded-exact', { last_post_seq: 1, last_post_preview: exact120Path }),
    member('w-loaded-exact', { last_post_seq: 201, last_post_preview: exact120Path }),
  ]

  const { pane } = await membersTab({ members, posts })

  const winEl = rowOf(pane, 'w-win')?.querySelector('[data-last-post]') ?? null
  assert.equal(winEl !== null, true, 'w-win preview span')
  assert.equal(
    textOf(winEl),
    'C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billin…',
  )
  assert.equal(winEl.getAttribute('title'), winFull)

  const backtickEl = rowOf(pane, 'w-backtick')?.querySelector('[data-last-post]') ?? null
  assert.equal(backtickEl !== null, true, 'w-backtick preview span')
  assert.equal(
    textOf(backtickEl),
    '/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications…',
  )
  assert.equal(backtickEl.getAttribute('title'), backtickFull)

  const routeEl = rowOf(pane, 'w-route')?.querySelector('[data-last-post]') ?? null
  assert.equal(routeEl !== null, true, 'w-route preview span')
  assert.equal(
    textOf(routeEl),
    'apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/p…',
  )
  assert.equal(routeEl.getAttribute('title'), routeFull)

  const unloadedExactEl = rowOf(pane, 'w-unloaded-exact')?.querySelector('[data-last-post]') ?? null
  assert.equal(unloadedExactEl !== null, true, 'w-unloaded-exact preview span')
  assert.equal(textOf(unloadedExactEl), `/home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors…`)
  assert.equal(unloadedExactEl.getAttribute('title'), exact120Path)

  const loadedExactEl = rowOf(pane, 'w-loaded-exact')?.querySelector('[data-last-post]') ?? null
  assert.equal(loadedExactEl !== null, true, 'w-loaded-exact preview span')
  assert.equal(textOf(loadedExactEl), `/home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors`)
  assert.equal(textOf(loadedExactEl).endsWith('…'), false)
  assert.equal(loadedExactEl.getAttribute('title'), exact120Path)
})

test('Member rows preserve verbatim leading indentation in hover title (H1/H2) and exact inline-code whitespace (C22)', async () => {
  const h1 = '    if approved:\n        publish()\n    log_result()  #12'
  const h2 =
    '    if approved:\n        publish()\n    log_result()  #12\n    # Operator evidence follows the guard. Rechecked the complete release candidate against the manifest.'
  assert.equal(h2.length, 162)
  const h2Prefix = Array.from(h2).slice(0, 120).join('')
  assert.equal(Array.from(h2Prefix).length, 120)
  const c22 = '@coordinator [done] Use `s.split(" ")` rather than `s.split("  ")` #12'

  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('w-h1', { last_post_seq: 1, last_post_preview: h1 }),
    member('w-h2', { last_post_seq: 2, last_post_preview: h2Prefix }),
    member('w-h2-nofact', { last_post_seq: 3, last_post_preview: null }),
    member('w-c22', { last_post_seq: 4, last_post_preview: c22 }),
  ]
  const posts = [
    { author: 'w-h1', text: h1 },
    { author: 'w-h2', text: h2 },
    { author: 'w-h2-nofact', text: h2 },
    { author: 'w-c22', text: c22 },
  ]

  const { pane } = await membersTab({ members, posts })

  const h1El = rowOf(pane, 'w-h1')?.querySelector('[data-last-post]') ?? null
  assert.equal(h1El !== null, true, 'w-h1 preview span')
  assert.equal(textOf(h1El), 'if approved: publish() log_result() #12')
  assert.equal(h1El.getAttribute('title'), h1)

  const h2El = rowOf(pane, 'w-h2')?.querySelector('[data-last-post]') ?? null
  assert.equal(h2El !== null, true, 'w-h2 preview span')
  assert.equal(
    textOf(h2El),
    'if approved: publish() log_result() #12 # Operator evidence follows the guard. Rechecked the complete release candidate…',
  )
  assert.equal(h2El.getAttribute('title'), h2)

  const h2NoFactEl = rowOf(pane, 'w-h2-nofact')?.querySelector('[data-last-post]') ?? null
  assert.equal(h2NoFactEl !== null, true, 'w-h2-nofact preview span')
  assert.equal(h2NoFactEl.getAttribute('title'), h2)

  const c22El = rowOf(pane, 'w-c22')?.querySelector('[data-last-post]') ?? null
  assert.equal(c22El !== null, true, 'w-c22 preview span')
  assert.equal(c22El.textContent, 'Use s.split(" ") rather than s.split("  ") #12')
  assert.equal(c22El.getAttribute('title'), c22)
})
