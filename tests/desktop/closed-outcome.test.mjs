// A closed Swarm shows its accepted result, not the Lead's last instruction.
// Covers acceptedCloseOf, closedLeadLabel, Overview Outcome (variants, preview cleaning, raw hover,
// off-window loading, foreign history, zero extra requests), independent #7/#2 jumps + Resume controls,
// Closed/Encerrado vs Stopped/Parado across Overview/Members (incl. search)/Colony live/Replay,
// Members Lead row (no Run tally in any state, Lead · Closed with #2 · #7 on its stamp line, wrapping,
// worker preservation),
// Team muted unread history, Board Outcome sibling label, and Replay captions + Swarm switch.
// Never pass a DOM node, document, or window to any assert.* call.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  member,
  memberRow,
  openMembers,
  openPane,
  run,
  settle,
  setup,
  textOf,
  type,
  readMarkKey,
} from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { READ_MARK_DELAY_MS, cleanPreview, preview, translate } = plugin

const T = 1_800_000_000
const QUIET_INK = 'var(--portal-nav-ink, var(--ui-text-secondary))'
const ACCENT_INK = 'var(--ui-accent)'

const openedEnvs = []
const restorers = []

afterEach(async () => {
  for (const fn of restorers.splice(0).reverse()) await fn()
  await cleanup()
  for (const env of openedEnvs.splice(0).reverse()) env.unload()
})

function req(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const writeCalls = (env) => env.calls.filter((c) => Boolean(c.opts?.method))

function setMemberCreatedAt(env, map) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.members) res.members = res.members.map((m) => (m.name in map ? { ...m, created_at: map[m.name] } : m))
    return res
  }
}

async function openSwarm(spec, { language = 'en', tab = null, title = /Release/, swarms = null, layout = null } = {}) {
  if (layout) fakeFeedLayout(layout)
  const list = swarms ?? [{ id: 'sw1', title: 'Release checklist', ...spec }]
  const env = await setup({ language, swarms: list })
  openedEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, title))
  await env.tick()
  if (tab) await click(req(pane, `[data-tab="${tab}"]`))
  return { env, pane }
}

function findLeafWithExactText(root, want) {
  return [...root.querySelectorAll('div, span')].find((el) => el.children.length === 0 && textOf(el) === want) ?? null
}

function assertBoardLanded(pane, seq, expectedAuthor, label, authorText = `@${expectedAuthor}`) {
  const tabSelected = pane.querySelector('[data-tab="board"]')?.getAttribute('aria-selected') ?? null
  const article = pane.querySelector(`[data-board-feed] article[data-seq="${seq}"]`)
  const active = document.activeElement
  const feed = pane.querySelector('[data-board-feed]')
  assert.deepEqual(
    {
      tabSelected,
      mounted: article !== null,
      focused: article?.getAttribute('data-focused') ?? null,
      activeTag: active?.tagName ?? null,
      activeSeq: active?.getAttribute?.('data-seq') ?? null,
      inFeed: Boolean(active && feed?.contains(active)),
      author: article ? textOf(article.querySelector('[data-post-author]')) : null,
    },
    {
      tabSelected: 'true',
      mounted: true,
      focused: 'true',
      activeTag: 'ARTICLE',
      activeSeq: String(seq),
      inFeed: true,
      author: authorText,
    },
    `${label}: expected Board focused on #${seq} by @${expectedAuthor}`,
  )
}

function closedFixture({
  state = 'closed',
  closeText = '[done] Swarm closed: all checks verified.',
  leadLastPostSeq = 2,
  leadLastPostPreview = 'Please verify @worker-1 output carefully.',
  leadUnread = 0,
  worker1Unread = 0,
  worker2Unread = 0,
  extraPosts = [],
  includeClose = true,
} = {}) {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      status: 'idle',
      run_state: 'running',
      rule: 'swarm_closed',
      unread_mentions: leadUnread,
      last_post_seq: leadLastPostSeq,
      last_post_preview: leadLastPostPreview,
    }),
    member('worker-1', {
      role: 'worker',
      status: 'done',
      run_state: 'stopped',
      rule: 'latest_post_done',
      unread_mentions: worker1Unread,
      last_post_seq: 4,
      last_post_preview: '@coordinator [done] implementation ready',
    }),
    member('worker-2', {
      role: 'verifier',
      status: 'done',
      run_state: 'stopped',
      rule: 'latest_post_done',
      unread_mentions: worker2Unread,
      last_post_seq: 6,
      last_post_preview: '@coordinator [done] checks green',
    }),
  ]
  const runs = [
    run('worker-1', {
      requested_option: 'fast',
      model: 'example/model-fast-1',
      started_at: T + 5,
      ended_at: T + 30,
      end_status: 'completed',
    }),
    run('worker-2', {
      requested_option: 'review',
      model: 'example/model-review-1',
      started_at: T + 35,
      ended_at: T + 55,
      end_status: 'completed',
    }),
  ]
  const plan = {
    goal: 'Finish release checklist',
    threads: [
      {
        title: 'Verification',
        tasks: [
          { title: 'Build patch', owner: 'worker-1' },
          { title: 'Verify patch', owner: 'worker-2' },
        ],
      },
    ],
  }
  const posts = [
    { author: 'system', kind: 'system', text: 'Swarm opened.' }, // #1
    { author: 'coordinator', kind: 'brief', text: leadLastPostPreview ?? 'Please verify @worker-1 output carefully.' }, // #2
    { author: 'worker-1', kind: 'post', text: 'Working through build steps.' }, // #3
    { author: 'worker-1', kind: 'post', text: '@coordinator [done] implementation ready' }, // #4
    { author: 'worker-2', kind: 'post', text: 'Running verification pass.' }, // #5
    { author: 'worker-2', kind: 'post', text: '@coordinator [done] checks green' }, // #6
    ...(includeClose ? [{ author: 'system', kind: 'system', text: closeText }] : []), // #7
    ...extraPosts,
  ]
  return { state, members, runs, plan, posts }
}

// -- 1. Pure helpers: acceptedCloseOf and closedLeadLabel ----------------------------------------

test('acceptedCloseOf selects valid standard and CLI close events, picks greatest numeric seq, keeps colons, and rejects every negative', () => {
  assert.equal(typeof plugin.acceptedCloseOf, 'function', 'acceptedCloseOf helper is exported')
  const { acceptedCloseOf } = plugin

  // Normal close with Lead #2 and system #7
  const normal = [
    { seq: 2, author: 'coordinator', kind: 'brief', text: 'Check @worker-1 output.' },
    { seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed: all checks verified.' },
  ]
  assert.deepEqual(acceptedCloseOf('closed', normal), {
    seq: 7,
    raw: '[done] Swarm closed: all checks verified.',
    summary: 'all checks verified.',
  })

  // Two matches (unsorted, numeric comparison: 12 > 4 even though "12" < "4")
  const twoMatches = [
    { seq: 12, author: 'system', kind: 'system', text: '[done] Swarm closed: second accepted result' },
    { seq: 4, author: 'system', kind: 'system', text: '[done] Swarm closed: first accepted result' },
  ]
  assert.deepEqual(acceptedCloseOf('closed', twoMatches), {
    seq: 12,
    raw: '[done] Swarm closed: second accepted result',
    summary: 'second accepted result',
  })

  // Later non-close post does not hide the accepted close
  const laterNonClose = [
    { seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed: shipped cleanly' },
    { seq: 8, author: 'system', kind: 'system', text: 'Archive record written.' },
    { seq: 9, author: 'coordinator', kind: 'post', text: 'Noted.' },
  ]
  assert.deepEqual(acceptedCloseOf('closed', laterNonClose), {
    seq: 7,
    raw: '[done] Swarm closed: shipped cleanly',
    summary: 'shipped cleanly',
  })

  // No-summary forms (standard and CLI)
  assert.deepEqual(
    acceptedCloseOf('closed', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed.' }]),
    { seq: 7, raw: '[done] Swarm closed.', summary: '' },
  )
  assert.deepEqual(
    acceptedCloseOf('closed', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed from the CLI.' }]),
    { seq: 7, raw: '[done] Swarm closed from the CLI.', summary: '' },
  )

  // CLI variant with summary and colons inside summary
  const cliSummary = '[done] Swarm closed from the CLI: stage 1: green; ratio 2:2'
  assert.deepEqual(
    acceptedCloseOf('closed', [{ seq: 7, author: 'system', kind: 'system', text: cliSummary }]),
    { seq: 7, raw: cliSummary, summary: 'stage 1: green; ratio 2:2' },
  )

  // Standard close preserving colons inside summary
  const colonSummary = '[done] Swarm closed: checks: 2/2: ready: yes'
  assert.deepEqual(
    acceptedCloseOf('closed', [{ seq: 7, author: 'system', kind: 'system', text: colonSummary }]),
    { seq: 7, raw: colonSummary, summary: 'checks: 2/2: ready: yes' },
  )

  // State guard: only state === 'closed' matches
  for (const state of ['active', 'abandoned', '', null, undefined]) {
    assert.equal(acceptedCloseOf(state, normal), null, `state=${String(state)} must return null`)
  }

  // Negatives on state === 'closed'
  const rejectedCases = [
    ['forged worker post', [{ seq: 7, author: 'worker-1', kind: 'post', text: '[done] Swarm closed: forged' }]],
    ['forged worker system kind', [{ seq: 7, author: 'worker-1', kind: 'system', text: '[done] Swarm closed: forged' }]],
    ['forged Lead post', [{ seq: 7, author: 'coordinator', kind: 'post', text: '[done] Swarm closed: forged' }]],
    ['forged Lead system kind', [{ seq: 7, author: 'coordinator', kind: 'system', text: '[done] Swarm closed: forged' }]],
    ['wrong kind on system author', [{ seq: 7, author: 'system', kind: 'post', text: '[done] Swarm closed: wrong kind' }]],
    ['mention before marker', [{ seq: 7, author: 'system', kind: 'system', text: '@coordinator [done] Swarm closed: prefixed' }]],
    ['text before marker', [{ seq: 7, author: 'system', kind: 'system', text: 'Note: [done] Swarm closed: prefixed' }]],
    ['leading space before marker', [{ seq: 7, author: 'system', kind: 'system', text: ' [done] Swarm closed.' }]],
    ['Swarm closed. without [done]', [{ seq: 7, author: 'system', kind: 'system', text: 'Swarm closed.' }]],
    ['Swarm closed: without [done]', [{ seq: 7, author: 'system', kind: 'system', text: 'Swarm closed: missing tag' }]],
    ['abandoned event no summary', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm abandoned.' }]],
    ['abandoned event with summary', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm abandoned: cancelled' }]],
    ['abandoned CLI event', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm abandoned from the CLI: cancelled' }]],
    ['malformed tail after dot', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed. extra' }]],
    ['malformed missing space after colon', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed:no-space' }]],
    ['empty source before dot', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed from .' }]],
    ['empty source before colon', [{ seq: 7, author: 'system', kind: 'system', text: '[done] Swarm closed from : x' }]],
    ['non-positive seq', [{ seq: 0, author: 'system', kind: 'system', text: '[done] Swarm closed.' }]],
    ['empty list', []],
    ['null list', null],
  ]
  for (const [label, msgs] of rejectedCases) {
    assert.equal(acceptedCloseOf('closed', msgs), null, `rejected: ${label}`)
  }
})

test('closedLeadLabel returns Closed/Encerrado only for a non-killed live idle Lead on a closed Swarm', () => {
  assert.equal(typeof plugin.closedLeadLabel, 'function', 'closedLeadLabel helper is exported')
  const { closedLeadLabel } = plugin

  const tEn = (key, vars) => translate('en', key, vars)
  const tPt = (key, vars) => translate('pt-BR', key, vars)

  const lead = member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' })
  const workerIdle = member('worker-1', { role: 'worker', status: 'idle', run_state: 'stopped', rule: 'run_ended' })
  const leadWorking = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', rule: 'run_active' })
  const leadAttn = member('coordinator', { role: 'coordinator', status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' })
  const leadDone = member('coordinator', { role: 'coordinator', status: 'done', run_state: 'running', rule: 'latest_post_done' })
  const leadKilled = member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'killed', killed_at: T + 10, rule: 'member_killed' })
  const leadReplay = { ...lead, replay_state: 'resting' }

  assert.equal(closedLeadLabel(lead, lead, 'closed', tEn), 'Closed')
  assert.equal(closedLeadLabel(lead, lead, 'closed', tPt), 'Encerrado')

  // Must return null for abandoned, active, workers, non-idle, killed, and Replay rows
  assert.equal(closedLeadLabel(lead, lead, 'abandoned', tEn), null)
  assert.equal(closedLeadLabel(lead, lead, 'abandoned', tPt), null)
  assert.equal(closedLeadLabel(lead, lead, 'active', tEn), null)
  assert.equal(closedLeadLabel(workerIdle, workerIdle, 'closed', tEn), null)
  assert.equal(closedLeadLabel(leadWorking, leadWorking, 'closed', tEn), null)
  assert.equal(closedLeadLabel(leadAttn, leadAttn, 'closed', tEn), null)
  assert.equal(closedLeadLabel(leadDone, leadDone, 'closed', tEn), null)
  assert.equal(closedLeadLabel(leadKilled, leadKilled, 'closed', tEn), null)
  assert.equal(closedLeadLabel(lead, leadReplay, 'closed', tEn), null)
})

// -- 2. Overview Outcome: cleaned summary, raw hover, variants, negatives, off-window, foreign ----

for (const [language, copy] of [
  [
    'en',
    {
      heading: 'Outcome',
      attribution: 'Swarm closed by the system',
      openPost7: 'Open post #7 on the Board',
      openPost2: 'Open post #2 on the Board',
      closed: 'Coordinator · Closed',
      leadRuleTip: 'Rule: The Swarm is no longer active · Run: running',
    },
  ],
  [
    'pt-BR',
    {
      heading: 'Resultado',
      attribution: 'Swarm encerrado pelo sistema',
      openPost7: 'Abrir o post #7 no Board',
      openPost2: 'Abrir o post #2 no Board',
      closed: 'Coordenador · Encerrado',
      leadRuleTip: 'Regra: O Swarm não está mais ativo · Execução: em execução',
    },
  ],
]) {
  test(`Overview Outcome renders above Team with cleaned long summary (colons kept), verbatim raw title, separate Lead #2, and zero extra requests (${language})`, async () => {
    const noisySummary =
      `@coordinator [done] \`src/billing/retry.ts\` Verified 2:2 checks: retries: guarded ${'a'.repeat(55)} PAST_120_TAIL`
    const rawClose = `[done] Swarm closed: ${noisySummary}`
    const expectedClean = preview(cleanPreview(noisySummary))
    assert.equal(expectedClean.includes('2:2 checks: retries: guarded'), true, 'precondition: colons kept')
    assert.equal(expectedClean.includes('`'), false, 'precondition: backticks stripped')
    assert.equal(expectedClean.endsWith('…'), true, 'precondition: long summary clipped with ellipsis')
    assert.equal(expectedClean.includes('PAST_120_TAIL'), false, 'precondition: clipped at 120 chars')

    const fx = closedFixture({ closeText: rawClose })
    const { env, pane } = await openSwarm(fx, { language })

    assert.equal(messagesCalls(env).length, 0, `${language}: Overview adds zero /messages requests`)
    assert.equal(writeCalls(env).length, 0, `${language}: Overview makes zero write calls`)

    const outcomeSec = req(pane, '[data-overview-section="outcome"]')
    const teamSec = req(pane, '[data-overview-section="team"]')
    const leadCard = req(teamSec, '[data-team-lead]')

    // Placement: Outcome sits outside [data-team-lead] and before TeamSection in DOM order
    assert.equal(leadCard.contains(outcomeSec), false, `${language}: Outcome is outside Lead card`)
    assert.equal(outcomeSec.contains(leadCard), false, `${language}: Outcome does not wrap Lead card`)
    assert.equal(Boolean(outcomeSec.compareDocumentPosition(teamSec) & 4), true, `${language}: Outcome sits above Team`)

    // Heading, attribution, cleaned summary, verbatim raw hover title
    const outcomeText = textOf(outcomeSec)
    assert.equal(outcomeText.includes(copy.heading), true, `${language}: heading ${copy.heading}`)
    assert.equal(outcomeText.includes(copy.attribution), true, `${language}: attribution ${copy.attribution}`)

    const summaryEl = req(outcomeSec, '[data-outcome-summary]')
    assert.equal(textOf(summaryEl), expectedClean, `${language}: summary uses preview(cleanPreview(summary))`)
    assert.equal(summaryEl.getAttribute('title'), rawClose, `${language}: title holds verbatim raw close text`)

    // Outcome #7 link uses data-outcome-seq, leaving [data-preview-seq] untouched
    const outcomeBtn = req(outcomeSec, '[data-outcome-seq="7"]')
    assert.deepEqual(
      {
        tag: outcomeBtn.tagName,
        type: outcomeBtn.getAttribute('type'),
        text: textOf(outcomeBtn),
        aria: outcomeBtn.getAttribute('aria-label'),
        hasPreviewSeq: outcomeBtn.hasAttribute('data-preview-seq'),
      },
      {
        tag: 'BUTTON',
        type: 'button',
        text: '#7',
        aria: copy.openPost7,
        hasPreviewSeq: false,
      },
      `${language}: Outcome #7 link contract`,
    )
    assert.equal(absent(outcomeSec, '[data-preview-seq]'), true, `${language}: Outcome never uses data-preview-seq`)

    // Lead card keeps its own #2 authored preview, raw hover, [data-status="idle"] reading Closed, and rule tip
    const leadStatus = req(leadCard, '[data-status]')
    assert.equal(leadStatus.getAttribute('data-status'), 'idle', `${language}: Lead data-status stays idle`)
    assert.equal(textOf(leadStatus), copy.closed, `${language}: Overview Lead state reads ${copy.closed}`)
    assert.equal(leadCard.querySelector('[data-tip]')?.getAttribute('data-tip') ?? null, copy.leadRuleTip)
    assert.equal(textOf(leadCard).includes('Please verify @worker-1 output carefully.'), true)
    assert.equal(textOf(leadCard).includes(expectedClean), false, `${language}: Outcome is never copied into Lead card`)
    const leadSeqBtn = req(leadCard, '[data-preview-seq="2"]')
    assert.equal(textOf(leadSeqBtn), '#2')
    assert.equal(leadSeqBtn.getAttribute('aria-label'), copy.openPost2)

    // Board body still holds the whole raw close text, with the path drawn as code
    await click(req(pane, '[data-tab="board"]'))
    assert.equal(textOf(req(pane, '[data-seq="7"] [data-post-body]')), rawClose.replaceAll('`', ''))
    assert.equal(textOf(req(pane, '[data-seq="7"] [data-post-body] code')), 'src/billing/retry.ts')
  })
}

test('Overview Outcome handles no-summary forms (no invented prose), CLI variants, two closes + later non-close, and Lead without posts', async () => {
  // 1) Standard no-summary close + Lead with no authored post
  {
    const fx = closedFixture({
      closeText: '[done] Swarm closed.',
      leadLastPostSeq: null,
      leadLastPostPreview: null,
    })
    const { pane } = await openSwarm(fx)
    const outcomeSec = req(pane, '[data-overview-section="outcome"]')
    assert.equal(textOf(outcomeSec), 'Outcome Swarm closed by the system · #7', 'no-summary form has no invented prose')
    assert.equal(absent(outcomeSec, '[data-outcome-summary]'), true, 'no-summary form renders no summary element')
    assert.equal(outcomeSec.querySelector('[title]')?.getAttribute('title') ?? null, '[done] Swarm closed.', 'raw close text kept in attribution title')
    const leadCard = req(pane, '[data-team-lead]')
    assert.equal(absent(leadCard, '[data-preview-seq]'), true, 'Lead with no post keeps no #seq link')
    assert.equal(textOf(leadCard).includes('Swarm closed'), false, 'Outcome does not leak into postless Lead card')
    await cleanup()
  }

  // 2) CLI no-summary close
  {
    const fx = closedFixture({ closeText: '[done] Swarm closed from the CLI.' })
    const { pane } = await openSwarm(fx)
    const outcomeSec = req(pane, '[data-overview-section="outcome"]')
    assert.equal(textOf(outcomeSec), 'Outcome Swarm closed by the system · #7', 'CLI no-summary has no invented prose')
    assert.equal(absent(outcomeSec, '[data-outcome-summary]'), true)
    assert.equal(outcomeSec.querySelector('[title]')?.getAttribute('title') ?? null, '[done] Swarm closed from the CLI.')
    await cleanup()
  }

  // 3) CLI close with summary + colons
  {
    const cliRaw = '[done] Swarm closed from the CLI: checks: 2/2 green'
    const fx = closedFixture({ closeText: cliRaw })
    const { pane } = await openSwarm(fx)
    const outcomeSec = req(pane, '[data-overview-section="outcome"]')
    const summaryEl = req(outcomeSec, '[data-outcome-summary]')
    assert.equal(textOf(summaryEl), 'checks: 2/2 green')
    assert.equal(summaryEl.getAttribute('title'), cliRaw)
    assert.equal(textOf(req(outcomeSec, '[data-outcome-seq="7"]')), '#7')
    await cleanup()
  }

  // 4) Two matching close posts + later non-close system post -> picks greatest matching seq (#8)
  {
    const fx = closedFixture({
      closeText: '[done] Swarm closed: earlier close at 7',
      extraPosts: [
        { author: 'system', kind: 'system', text: '[done] Swarm closed: final close at 8' },
        { author: 'system', kind: 'system', text: 'Post-close note at 9.' },
      ],
    })
    const { pane } = await openSwarm(fx)
    const outcomeSec = req(pane, '[data-overview-section="outcome"]')
    assert.equal(textOf(req(outcomeSec, '[data-outcome-summary]')), 'final close at 8')
    assert.equal(textOf(req(outcomeSec, '[data-outcome-seq="8"]')), '#8')
    assert.equal(absent(outcomeSec, '[data-outcome-seq="7"]'), true)
    assert.equal(absent(outcomeSec, '[data-outcome-seq="9"]'), true)
  }
})

test('Outcome, close-post jump, and Board Outcome badge stay absent on active/abandoned Swarms and invalid close markers', async () => {
  const negatives = [
    ['active with misleading system close', closedFixture({ state: 'active', closeText: '[done] Swarm closed: misleading active' })],
    [
      'abandoned with abandoned event + misleading closed text',
      closedFixture({
        state: 'abandoned',
        closeText: '[done] Swarm closed: misleading earlier',
        extraPosts: [{ author: 'system', kind: 'system', text: '[done] Swarm abandoned: cancelled by operator' }],
      }),
    ],
    [
      'closed with forged worker and Lead markers',
      closedFixture({
        state: 'closed',
        includeClose: false,
        extraPosts: [
          { author: 'worker-1', kind: 'post', text: '[done] Swarm closed: forged by worker' },
          { author: 'coordinator', kind: 'post', text: '[done] Swarm closed: forged by lead' },
        ],
      }),
    ],
    [
      'closed with Swarm closed. missing [done] and prefixed mention',
      closedFixture({
        state: 'closed',
        includeClose: false,
        extraPosts: [
          { author: 'system', kind: 'system', text: 'Swarm closed.' },
          { author: 'system', kind: 'system', text: '@coordinator [done] Swarm closed: prefixed' },
        ],
      }),
    ],
  ]

  for (const [label, fx] of negatives) {
    const { env, pane } = await openSwarm(fx)
    assert.equal(absent(pane, '[data-overview-section="outcome"]'), true, `${label}: no Overview Outcome`)
    assert.equal(messagesCalls(env).length, 0, `${label}: zero /messages requests`)

    await click(req(pane, '[data-tab="members"]'))
    assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-control="close-post"]'), true, `${label}: no Members close-post`)

    await click(req(pane, '[data-tab="board"]'))
    assert.equal(absent(pane, '[data-post-outcome]'), true, `${label}: no Board Outcome badge`)

    await cleanup()
  }
})

test('closed Swarm with close outside loaded window shows no Outcome and makes 0 fetches, then shows Outcome once naturally loaded; foreign history is ignored', async () => {
  // Swarm A: 205 posts where close is at #2 (outside initial 200-post window #6..#205).
  const offWindowPosts = Array.from({ length: 205 }, (_, i) => {
    const seq = i + 1
    if (seq === 2) return { author: 'system', kind: 'system', text: '[done] Swarm closed: loaded from earlier page' }
    if (seq === 204) return { author: 'coordinator', kind: 'post', text: 'Earlier instruction from Lead' }
    return { author: 'worker-1', kind: 'post', text: `note ${seq}` }
  })
  // Swarm B: closed Swarm with NO close post at all (must never inherit Swarm A's loaded history).
  const swarmB = {
    id: 'sw-other',
    title: 'Billing retries',
    ...closedFixture({ state: 'closed', includeClose: false }),
  }
  const swarmA = {
    id: 'sw-offwin',
    title: 'Release checklist',
    ...closedFixture({
      state: 'closed',
      leadLastPostSeq: 204,
      leadLastPostPreview: 'Earlier instruction from Lead',
      includeClose: false,
    }),
    posts: offWindowPosts,
  }

  const { env, pane } = await openSwarm({}, { swarms: [swarmA, swarmB], title: /Release checklist/ })

  // Before loading earlier pages: zero /messages requests, no Outcome, no close-post, no Board Outcome badge
  assert.equal(messagesCalls(env).length, 0, 'off-window closed Swarm triggers zero /messages requests on Overview')
  assert.equal(absent(pane, '[data-overview-section="outcome"]'), true, 'off-window close: no Outcome yet')

  await click(req(pane, '[data-tab="members"]'))
  const leadBefore = memberRow(pane, 'coordinator')
  assert.equal(absent(leadBefore, '[data-member-control="close-post"]'), true, 'off-window close: no close-post button yet')
  assert.equal(textOf(req(leadBefore, '[data-status]')), 'Lead · Closed', 'off-window close: Lead state still Closed')
  assert.equal(messagesCalls(env).length, 0, 'off-window closed Swarm triggers zero /messages requests on Members')

  await click(req(pane, '[data-tab="board"]'))
  assert.equal(absent(pane, '[data-post-outcome]'), true, 'off-window close: no Outcome badge on loaded window')
  assert.equal(messagesCalls(env).length, 0, 'off-window closed Swarm triggers zero /messages requests on Board')

  // Naturally load earlier posts via Board's Load earlier button -> #2 enters state.history
  await click(req(pane, '[data-board-earlier] button'))
  assert.equal(messagesCalls(env).length > 0, true, 'Load earlier naturally fetched older page')
  assert.equal(textOf(req(pane, '[data-seq="2"] [data-post-outcome]')), 'Outcome', 'loaded close #2 gets Board Outcome badge')

  // Return to Overview & Members: Outcome and close-post now appear with zero extra /messages calls
  env.clearCalls()
  await click(req(pane, '[data-tab="overview"]'))
  assert.equal(messagesCalls(env).length, 0, 'switching to Overview after natural load makes zero /messages requests')
  const outcomeSec = req(pane, '[data-overview-section="outcome"]')
  assert.equal(textOf(req(outcomeSec, '[data-outcome-summary]')), 'loaded from earlier page')
  assert.equal(textOf(req(outcomeSec, '[data-outcome-seq="2"]')), '#2')

  await click(req(pane, '[data-tab="members"]'))
  assert.equal(messagesCalls(env).length, 0, 'switching to Members after natural load makes zero /messages requests')
  assert.equal(textOf(req(memberRow(pane, 'coordinator'), '[data-member-control="close-post"]')), '#2')

  // Switch to Swarm B (foreign history guard): Swarm A's loaded history must NEVER leak into Swarm B
  await click(button(pane, 'Swarms'))
  env.clearCalls()
  await click(button(pane, /Billing retries/))
  await env.tick()
  assert.equal(messagesCalls(env).length, 0, 'switching to Swarm B makes zero /messages requests')
  assert.equal(absent(pane, '[data-overview-section="outcome"]'), true, 'foreign history ignored on Overview')
  await click(req(pane, '[data-tab="members"]'))
  assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-control="close-post"]'), true, 'foreign history ignored on Members')
  await click(req(pane, '[data-tab="board"]'))
  assert.equal(absent(pane, '[data-post-outcome]'), true, 'foreign history ignored on Board')
})

// -- 3. Independent jumps (#7 close vs #2 Lead) & jump controls unchanged -------------------------

test('Overview and Members jumps reach close #7 (author system) and Lead #2 (author coordinator) independently while preserving Resume controls', async () => {
  const fx = closedFixture({
    closeText: '[done] Swarm closed: release checklist signed off.',
    leadLastPostSeq: 2,
    leadLastPostPreview: 'Please verify @worker-1 output carefully.',
  })
  const { env, pane } = await openSwarm(fx, { layout: { clientHeight: 300, postHeight: 100 } })
  env.ctx.storage.set(readMarkKey(), 1)

  // 1) Overview Outcome #7 -> Board article #7 by @system, 0 /messages requests
  env.clearCalls()
  await click(req(pane, '[data-overview-section="outcome"] [data-outcome-seq="7"]'))
  assertBoardLanded(pane, 7, 'system', 'Overview Outcome #7')
  assert.equal(textOf(req(pane, '[data-seq="7"] [data-post-outcome]')), 'Outcome')
  assert.equal(messagesCalls(env).length, 0, 'Overview Outcome #7 makes 0 /messages requests')

  // 2) Overview Lead #2 -> Board article #2 by @coordinator, 0 /messages requests, Resume bar intact
  await click(req(pane, '[data-tab="overview"]'))
  env.clearCalls()
  await click(req(pane, '[data-team-lead] [data-preview-seq="2"]'))
  assertBoardLanded(pane, 2, 'coordinator', 'Overview Lead #2', 'Coordinator @coordinator')
  assert.equal(absent(pane, '[data-seq="2"] [data-post-outcome]'), true, 'Lead #2 carries no Outcome badge')
  assert.equal(messagesCalls(env).length, 0, 'Overview Lead #2 makes 0 /messages requests')

  // Exercise hold & Resume path without altering its controls
  const resumeBtn = req(pane, '[data-board-resume]')
  assert.equal(textOf(resumeBtn), 'Resume')
  await env.advance(READ_MARK_DELAY_MS + 100)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 1, 'readMark stays held during backward jump')
  await click(resumeBtn)
  assert.equal(absent(pane, '[data-board-resume-bar]'), true, 'Resume releases hold cleanly')

  // 3) Members Lead close-post #7 -> Board article #7 by @system, 0 /messages requests
  await click(req(pane, '[data-tab="members"]'))
  env.clearCalls()
  await click(req(memberRow(pane, 'coordinator'), '[data-member-control="close-post"]'))
  assertBoardLanded(pane, 7, 'system', 'Members close-post #7')
  assert.equal(messagesCalls(env).length, 0, 'Members close-post #7 makes 0 /messages requests')

  // 4) Members Lead last-post #2 -> Board article #2 by @coordinator, 0 /messages requests
  await click(req(pane, '[data-tab="members"]'))
  env.clearCalls()
  await click(req(memberRow(pane, 'coordinator'), '[data-member-control="last-post"]'))
  assertBoardLanded(pane, 2, 'coordinator', 'Members last-post #2', 'Coordinator @coordinator')
  assert.equal(messagesCalls(env).length, 0, 'Members last-post #2 makes 0 /messages requests')
})

// -- 4. Closed vs Stopped across Overview, Members (+ search), Colony live, and Replay -----------

for (const [language, words] of [
  [
    'en',
    {
      closed: 'Closed',
      stopped: 'Stopped',
      leadClosed: 'Lead · Closed',
      lead: 'Coordinator',
      leadStopped: 'Lead · Stopped',
      leadWorking: 'Lead · Working',
      leadAttn: 'Lead · Needs attention',
      working: 'Working',
      colonyNeedsYou: 'needs you',
      replayResting: 'Resting',
      replayWorking: 'Working',
    },
  ],
  [
    'pt-BR',
    {
      closed: 'Encerrado',
      stopped: 'Parado',
      leadClosed: 'Lead · Encerrado',
      lead: 'Coordenador',
      leadStopped: 'Lead · Parado',
      leadWorking: 'Lead · Trabalhando',
      leadAttn: 'Lead · Precisa de atenção',
      working: 'Trabalhando',
      colonyNeedsYou: 'precisa de você',
      replayResting: 'Descansando',
      replayWorking: 'Trabalhando',
    },
  ],
]) {
  test(`Closed/Encerrado replaces Stopped/Parado on Overview, Members (+ search), and Colony live hover only for closed idle Lead; abandoned, Replay, working, and needs_attention stay unchanged (${language})`, async () => {
    // A. Closed idle Lead across Overview, Members (+ search), Colony live, and Replay closed frame
    {
      const fx = closedFixture({ state: 'closed' })
      const { env, pane } = await openSwarm(fx, { language })
      setMemberCreatedAt(env, { coordinator: T, 'worker-1': T, 'worker-2': T })
      const sw = env.backend.swarm('sw1')
      sw.closed_at = T + 70
      sw.posts.forEach((p, i) => {
        p.created_at = T + (i + 1) * 10
      })

      // Overview Lead state
      const ovLeadStatus = req(pane, '[data-team-lead] [data-status]')
      assert.equal(textOf(ovLeadStatus), `${words.lead} · ${words.closed}`, `${language}: Overview closed Lead reads ${words.closed}`)
      assert.equal(ovLeadStatus.getAttribute('data-status'), 'idle', `${language}: Overview data-status stays idle`)

      // Members Lead state + search
      await click(req(pane, '[data-tab="members"]'))
      const memLeadStatus = req(memberRow(pane, 'coordinator'), '[data-status]')
      assert.equal(textOf(memLeadStatus), words.leadClosed, `${language}: Members closed Lead reads ${words.leadClosed}`)
      assert.equal(memLeadStatus.getAttribute('data-status'), 'idle', `${language}: Members data-status stays idle`)

      const search = req(pane, '[data-members-search] input')
      await type(search, words.closed)
      assert.equal(memberRow(pane, 'coordinator') !== null, true, `${language}: searching ${words.closed} matches closed Lead`)
      await type(search, words.stopped)
      assert.equal(memberRow(pane, 'coordinator') === null, true, `${language}: searching ${words.stopped} does not match closed Lead`)
      await type(search, '')

      // Colony live hover
      await click(req(pane, '[data-tab="graph"]'))
      const queenLive = req(pane, '[data-colony-ant="coordinator"]')
      assert.equal(queenLive.getAttribute('title'), `${words.lead} · @coordinator · ${words.closed}`, `${language}: Colony live title`)
      assert.equal(queenLive.getAttribute('aria-label'), `${words.lead} · @coordinator · ${words.closed}`, `${language}: Colony live aria-label`)
      assert.equal(req(queenLive, '[data-ant]').getAttribute('data-ant-pose'), 'still', `${language}: Colony closed pose stays still`)

      // Replay closed final frame keeps Replay precedence (never Closed/Encerrado)
      await click(req(pane, '[data-replay-control="start"]'))
      await type(req(pane, '[data-replay-slider]'), String(sw.posts.length))
      const queenReplay = req(pane, '[data-colony-ant="coordinator"]')
      const replayTip = queenReplay.getAttribute('title') ?? ''
      assert.equal(replayTip.includes(words.closed), false, `${language}: Replay closed frame keeps Replay precedence (got ${replayTip})`)
      assert.equal(
        replayTip === `${words.lead} · @coordinator · ${words.replayResting}` ||
          replayTip === `${words.lead} · @coordinator · ${words.replayWorking}`,
        true,
        `${language}: Replay frame uses Replay state word (got ${replayTip})`,
      )
      await cleanup()
    }

    // B. Abandoned idle Lead keeps Stopped / Parado on Overview, Members (+ search), and Colony live
    {
      const fx = closedFixture({ state: 'abandoned', closeText: '[done] Swarm abandoned: stopped early' })
      const { pane } = await openSwarm(fx, { language })

      assert.equal(textOf(req(pane, '[data-team-lead] [data-status]')), `${words.lead} · ${words.stopped}`)
      await click(req(pane, '[data-tab="members"]'))
      assert.equal(textOf(req(memberRow(pane, 'coordinator'), '[data-status]')), words.leadStopped)
      const search = req(pane, '[data-members-search] input')
      await type(search, words.stopped)
      assert.equal(memberRow(pane, 'coordinator') !== null, true, `${language}: searching ${words.stopped} matches abandoned Lead`)
      await type(search, '')

      await click(req(pane, '[data-tab="graph"]'))
      const queenAb = req(pane, '[data-colony-ant="coordinator"]')
      assert.equal(queenAb.getAttribute('title'), `${words.lead} · @coordinator · ${words.stopped}`)
      assert.equal(queenAb.getAttribute('aria-label'), `${words.lead} · @coordinator · ${words.stopped}`)
      await cleanup()
    }

    // C. Defensive non-idle Leads on a closed Swarm (working / needs_attention): the Overview card says only the role
    for (const [status, memWord, colonyWord] of [
      ['working', words.leadWorking, words.working],
      ['needs_attention', words.leadAttn, words.colonyNeedsYou],
    ]) {
      const fx = closedFixture({ state: 'closed' })
      fx.members[0] = member('coordinator', {
        role: 'coordinator',
        status,
        run_state: status === 'working' ? 'running' : 'stopped',
        rule: status === 'working' ? 'run_active' : 'ended_with_unread',
      })
      const { pane } = await openSwarm(fx, { language })
      assert.equal(textOf(req(pane, '[data-team-lead] [data-status]')), words.lead, `${language}: closed ${status} Overview Lead`)
      await click(req(pane, '[data-tab="members"]'))
      assert.equal(textOf(req(memberRow(pane, 'coordinator'), '[data-status]')), memWord, `${language}: closed ${status} Members Lead`)
      await click(req(pane, '[data-tab="graph"]'))
      const queen = req(pane, '[data-colony-ant="coordinator"]')
      assert.equal(queen.getAttribute('title'), `${words.lead} · @coordinator · ${colonyWord}`, `${language}: closed ${status} Colony Lead`)
      await cleanup()
    }
  })
}

// -- 5. Members Lead row & Worker controls across active, closed, and abandoned ------------------

for (const [language, copy] of [
  [
    'en',
    {
      leadClosed: 'Lead · Closed',
      closedWord: 'Closed',
      closeAria7: 'Swarm closed by the system, post #7',
      lastPostAria2: 'Last post #2',
      routeFast: 'Route: fast',
      run1: '1 Run',
      runs0: '0 Runs',
      transcript: 'Transcript',
      posts: 'Posts',
    },
  ],
  [
    'pt-BR',
    {
      leadClosed: 'Lead · Encerrado',
      closedWord: 'Encerrado',
      closeAria7: 'Swarm encerrado pelo sistema, post #7',
      lastPostAria2: 'Último post #2',
      routeFast: 'Rota: fast',
      run1: '1 Run',
      runs0: '0 Runs',
      transcript: 'Transcrição',
      posts: 'Posts',
    },
  ],
]) {
  test(`Members Lead row omits Run tally in active, closed, and abandoned Swarms, shows Lead · Closed with distinct #2 and #7 on its stamp line on closed, and preserves worker rows (${language})`, async () => {
    for (const state of ['active', 'closed', 'abandoned']) {
      const fx = closedFixture({ state })
      // Add a 0-run planned worker to confirm workers still show 0 Runs while Lead never shows a Run tally
      fx.members.push(member('worker-3', { role: 'worker', status: 'queued', run_state: 'planned', rule: 'awaiting_start' }))
      if (state === 'active') {
        fx.members[0] = member('coordinator', {
          role: 'coordinator',
          status: 'working',
          run_state: 'running',
          rule: 'run_active',
          last_post_seq: 2,
          last_post_preview: 'Please verify @worker-1 output carefully.',
        })
      }

      const { env, pane } = await openMembers({ language, swarm: fx })
      openedEnvs.push(env)

      const leadEl = memberRow(pane, 'coordinator')
      assert.equal(leadEl !== null, true, `${language} ${state}: Lead row mounted`)
      const leadText = textOf(leadEl)
      const headText = textOf(req(leadEl, '[data-member-head]'))

      // Lead NEVER has a Run tally in any state
      assert.equal(/\b\d+\s+Runs?\b/i.test(leadText), false, `${language} ${state}: Lead has no Run tally (got: ${leadText})`)
      // No dangling separators in header or stamp
      assert.equal(/^[·]|[·]$|·\s*·/.test(headText), false, `${language} ${state}: no dangling separator in Lead head (${headText})`)
      const leadStamp = leadEl.querySelector('[data-member-stamp]')
      if (leadStamp) {
        const stampText = textOf(leadStamp)
        assert.equal(/^[·]|[·]$|·\s*·/.test(stampText), false, `${language} ${state}: no dangling separator in Lead stamp (${stampText})`)
      }

      // Workers preserve route, model, Runs (1 Run & 0 Runs), Transcript, and Posts
      const w1 = memberRow(pane, 'worker-1')
      const w1Text = textOf(w1)
      assert.equal(w1Text.includes(copy.routeFast), true, `${language} ${state}: worker-1 keeps route`)
      assert.equal(w1Text.includes('example/model-fast-1'), true, `${language} ${state}: worker-1 keeps model`)
      assert.equal(w1Text.includes(copy.run1), true, `${language} ${state}: worker-1 keeps 1 Run`)
      assert.equal(textOf(req(w1, '[data-member-control="transcript"]')).includes(copy.transcript), true)
      assert.equal(textOf(req(w1, '[data-member-control="posts"]')), copy.posts)
      assert.equal(textOf(req(memberRow(pane, 'worker-3'), '[data-member-stamp]')).includes(copy.runs0), true, `${language} ${state}: worker-3 keeps 0 Runs`)

      // Last post #2 stays present on Lead in every state
      const lastBtn = req(leadEl, '[data-member-control="last-post"]')
      assert.equal(textOf(lastBtn), '#2')
      assert.equal(lastBtn.getAttribute('aria-label'), copy.lastPostAria2)

      if (state === 'closed') {
        assert.equal(headText.includes(copy.leadClosed), true, `${language}: Lead header contains "${copy.leadClosed}" (got "${headText}")`)
        assert.equal(headText.includes('#'), false, `${language}: no post link in the Lead header (got "${headText}")`)
        assert.equal(textOf(leadStamp), '#2 · #7', `${language}: last post then close post on the Lead stamp line`)
        const closedMatches = headText.match(new RegExp(copy.closedWord, 'g')) ?? []
        assert.equal(closedMatches.length, 1, `${language}: no duplicate ${copy.closedWord} in Lead header (${headText})`)

        const closeBtn = req(leadEl, '[data-member-control="close-post"]')
        assert.deepEqual(
          {
            tag: closeBtn.tagName,
            type: closeBtn.getAttribute('type'),
            text: textOf(closeBtn),
            aria: closeBtn.getAttribute('aria-label'),
            distinctFromLastPost: closeBtn !== lastBtn,
          },
          {
            tag: 'BUTTON',
            type: 'button',
            text: '#7',
            aria: copy.closeAria7,
            distinctFromLastPost: true,
          },
          `${language}: Lead close-post button contract`,
        )

        // Lead preview allows multi-line wrapping at 380 px while worker preview keeps single-line nowrap
        const leadPreviewEl = req(leadEl, '[data-last-post]')
        const workerPreviewEl = req(w1, '[data-last-post]')
        assert.notEqual(leadPreviewEl.style.whiteSpace, 'nowrap', `${language}: Lead preview may wrap to two lines`)
        assert.equal(workerPreviewEl.style.whiteSpace, 'nowrap', `${language}: worker preview stays single-line nowrap`)
      } else {
        assert.equal(absent(leadEl, '[data-member-control="close-post"]'), true, `${language} ${state}: no close-post button`)
      }

      await cleanup()
    }

    // Closed Lead with NO authored last post still renders Lead · Closed and #7 on its stamp line with zero dangling separators and zero Run tally
    const noLeadPost = closedFixture({ state: 'closed', leadLastPostSeq: null, leadLastPostPreview: null })
    const { env, pane } = await openMembers({ language, swarm: noLeadPost })
    openedEnvs.push(env)
    const leadEl = memberRow(pane, 'coordinator')
    const headText = textOf(req(leadEl, '[data-member-head]'))
    assert.equal(headText.includes(copy.leadClosed), true)
    assert.equal(headText.includes('#'), false)
    assert.equal(textOf(req(leadEl, '[data-member-stamp]')), '#7')
    assert.equal(/^[·]|[·]$|·\s*·/.test(headText), false)
    assert.equal(absent(leadEl, '[data-member-control="last-post"]'), true)
    assert.equal(/\b\d+\s+Runs?\b/i.test(textOf(leadEl)), false)
  })
}

// -- 6. Team unread history on closed Swarms vs active/abandoned ---------------------------------

for (const [language, copy] of [
  [
    'en',
    {
      closedOne: '1 unread when closed',
      closedTwo: '2 unread when closed',
      closedThree: '3 unread when closed',
      liveOne: '1 unread mention',
      liveThree: '3 unread mentions',
      unreadNeedle: 'unread',
    },
  ],
  [
    'pt-BR',
    {
      closedOne: '1 não lida ao encerrar',
      closedTwo: '2 não lidas ao encerrar',
      closedThree: '3 não lidas ao encerrar',
      liveOne: '1 menção não lida',
      liveThree: '3 menções não lidas',
      unreadNeedle: 'não lida',
    },
  ],
]) {
  test(`Overview Team unread labels use muted QUIET_INK history wording on closed Swarms (0/1/many), live wording on active and abandoned with accent ink for the Lead only, and mark nothing read (${language})`, async () => {
    // 1) Closed Swarm: Lead=1, worker-1=0, worker-2=3 (+ extra worker-3=1)
    {
      const fx = closedFixture({ state: 'closed', leadUnread: 1, worker1Unread: 0, worker2Unread: 3 })
      fx.members.push(member('worker-3', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', unread_mentions: 1 }))
      const { env, pane } = await openSwarm(fx, { language })

      const leadCard = req(pane, '[data-team-lead]')
      const leadUnreadEl = findLeafWithExactText(leadCard, copy.closedOne)
      assert.equal(leadUnreadEl !== null, true, `${language}: closed Lead shows singular "${copy.closedOne}"`)
      assert.equal(leadUnreadEl.style.color, QUIET_INK, `${language}: closed Lead unread uses QUIET_INK`)

      // 0 unread -> no label and no unread clause in aria-label
      const wZeroTile = req(pane, '[data-team-tile="worker-1"]')
      assert.equal(textOf(wZeroTile).toLowerCase().includes(copy.unreadNeedle), false, `${language}: 0 unread renders no label`)
      assert.equal((wZeroTile.getAttribute('aria-label') ?? '').toLowerCase().includes(copy.unreadNeedle), false)

      // 1 unread (singular)
      const wOneTile = req(pane, '[data-team-tile="worker-3"]')
      const wOneUnread = findLeafWithExactText(wOneTile, copy.closedOne)
      assert.equal(wOneUnread !== null, true, `${language}: closed worker 1 unread shows "${copy.closedOne}"`)
      assert.equal(wOneUnread.style.color, QUIET_INK, `${language}: closed worker 1 unread uses QUIET_INK`)
      assert.equal((wOneTile.getAttribute('aria-label') ?? '').includes(copy.closedOne), true)

      // 3 unread (plural)
      const wManyTile = req(pane, '[data-team-tile="worker-2"]')
      const wManyUnread = findLeafWithExactText(wManyTile, copy.closedThree)
      assert.equal(wManyUnread !== null, true, `${language}: closed worker 3 unread shows "${copy.closedThree}"`)
      assert.equal(wManyUnread.style.color, QUIET_INK, `${language}: closed worker 3 unread uses QUIET_INK`)
      assert.equal((wManyTile.getAttribute('aria-label') ?? '').includes(copy.closedThree), true)

      // Marks nothing read and makes zero write calls
      assert.equal(env.ctx.storage.get(readMarkKey(), null), null, `${language}: closed unread history marks nothing read`)
      assert.equal(writeCalls(env).length, 0)
      await cleanup()
    }

    // 2) Closed Lead with 0 unread (absent) and 2 unread (plural)
    {
      const { pane } = await openSwarm(closedFixture({ state: 'closed', leadUnread: 0 }), { language })
      assert.equal(textOf(req(pane, '[data-team-lead]')).toLowerCase().includes(copy.unreadNeedle), false, `${language}: closed Lead 0 unread absent`)
      await cleanup()

      const { pane: pane2 } = await openSwarm(closedFixture({ state: 'closed', leadUnread: 2 }), { language })
      const leadUnread2 = findLeafWithExactText(req(pane2, '[data-team-lead]'), copy.closedTwo)
      assert.equal(leadUnread2 !== null, true, `${language}: closed Lead plural shows "${copy.closedTwo}"`)
      assert.equal(leadUnread2.style.color, QUIET_INK)
      await cleanup()
    }

    // 3) Active and Abandoned Swarms keep live wording; a worker's count is quiet unless it must act
    for (const state of ['active', 'abandoned']) {
      const fx = closedFixture({ state, leadUnread: 1, worker1Unread: 0, worker2Unread: 3 })
      const { pane } = await openSwarm(fx, { language })

      const leadUnread = findLeafWithExactText(req(pane, '[data-team-lead]'), copy.liveOne)
      assert.equal(leadUnread !== null, true, `${language} ${state}: Lead keeps live "${copy.liveOne}"`)
      assert.equal(leadUnread.style.color, ACCENT_INK, `${language} ${state}: Lead unread keeps accent ink`)

      const wManyUnread = findLeafWithExactText(req(pane, '[data-team-tile="worker-2"]'), copy.liveThree)
      assert.equal(wManyUnread !== null, true, `${language} ${state}: worker keeps live "${copy.liveThree}"`)
      assert.equal(wManyUnread.style.color, QUIET_INK, `${language} ${state}: worker unread is quiet`)

      await cleanup()
    }
  })
}

// -- 7. Board Outcome sibling label --------------------------------------------------------------

for (const [language, copy] of [
  [
    'en',
    {
      kindSystem: 'system',
      outcome: 'Outcome',
      post7Aria: 'Post #7 by @system, no one addressed, Jan 15, 2027, 5:00:07 AM',
    },
  ],
  [
    'pt-BR',
    {
      kindSystem: 'sistema',
      outcome: 'Resultado',
      post7Aria: 'Post #7 de @system, sem destinatário, 15 de jan. de 2027, 05:00:07',
    },
  ],
]) {
  test(`Board places Outcome/Resultado sibling after [data-post-kind] inside [data-post-who] only on the selected close post, preserving kind/author/aria/body and ignoring filter narrowing (${language})`, async () => {
    const closeText = '[done] Swarm closed: all checks green.'
    const fx = closedFixture({
      state: 'closed',
      closeText,
    })
    // Turn #3 into an earlier superseded close post and #5 into a forged worker marker
    fx.posts[2] = { author: 'system', kind: 'system', text: '[done] Swarm closed: earlier close' }
    fx.posts[4] = { author: 'worker-1', kind: 'post', text: '[done] Swarm closed: forged worker close' }

    const { pane } = await openSwarm(fx, { language, tab: 'board' })

    const post7 = req(pane, '[data-seq="7"]')
    const who7 = req(post7, '[data-post-who]')
    const kind7 = req(who7, '[data-post-kind]')
    const outcome7 = req(who7, '[data-post-outcome]')

    assert.deepEqual(
      {
        kindText: textOf(kind7),
        outcomeText: textOf(outcome7),
        sameParent: kind7.parentElement === who7 && outcome7.parentElement === who7,
        isImmediateNextSibling: kind7.nextElementSibling === outcome7,
        authorText: textOf(req(post7, '[data-post-author]')),
        ariaLabel: post7.getAttribute('aria-label'),
        bodyText: textOf(req(post7, '[data-post-body]')),
        hasSystemAvatar: !absent(post7, '[data-system-avatar]'),
        hasAnt: !absent(post7, '[data-ant]'),
      },
      {
        kindText: copy.kindSystem,
        outcomeText: copy.outcome,
        sameParent: true,
        isImmediateNextSibling: true,
        authorText: '@system',
        ariaLabel: copy.post7Aria,
        bodyText: closeText,
        hasSystemAvatar: true,
        hasAnt: false,
      },
      `${language}: Board #7 Outcome sibling contract`,
    )

    // Non-close system post (#1), Lead post (#2), superseded older close (#3), and forged worker (#5) get NO Outcome label
    for (const seq of [1, 2, 3, 5]) {
      assert.equal(absent(req(pane, `[data-seq="${seq}"]`), '[data-post-outcome]'), true, `${language}: #${seq} has no Outcome label`)
    }
    assert.equal(textOf(req(pane, '[data-seq="1"] [data-post-kind]')), copy.kindSystem)

    // Narrowing Board search to hide #7 must NOT promote superseded #3 to Outcome
    const search = req(pane, '[data-board-search]')
    await type(search, 'earlier close')
    assert.equal(absent(pane, '[data-seq="7"]'), true, `${language}: #7 filtered out`)
    assert.equal(absent(req(pane, '[data-seq="3"]'), '[data-post-outcome]'), true, `${language}: superseded #3 is never promoted when filtered`)
  })
}

// -- 8. Replay caption (Colony & Mentions), no system node, no stale close on Swarm switch -------

for (const [language, copy] of [
  [
    'en',
    {
      closedBySystem: 'Swarm closed by the system',
      systemEvent: 'System event',
      leadAuthor: 'Coordinator @coordinator',
    },
  ],
  [
    'pt-BR',
    {
      closedBySystem: 'Swarm encerrado pelo sistema',
      systemEvent: 'Evento do sistema',
      leadAuthor: 'Coordenador @coordinator',
    },
  ],
]) {
  test(`Replay caption names close step and other system steps in Colony and Mentions, keeps human steps, adds no system node, and clears close state on Swarm switch (${language})`, async () => {
    const closeText = '[done] Swarm closed: release checklist verified.'
    const fxA = closedFixture({ state: 'closed', closeText })
    // Swarm B: active Swarm with a misleading system close text at #1 to prove no stale close state leaks
    const fxB = {
      id: 'sw2',
      title: 'Billing retries',
      state: 'active',
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
        member('worker-1', { status: 'working', run_state: 'running' }),
      ],
      plan: { goal: 'Billing retries', threads: [{ title: 'Retries', tasks: [{ title: 'Guard', owner: 'worker-1' }] }] },
      posts: [
        { author: 'system', kind: 'system', text: '[done] Swarm closed: misleading active text' },
        { author: 'coordinator', kind: 'post', text: '@worker-1 keep going' },
      ],
    }

    const { env, pane } = await openSwarm(
      {},
      {
        language,
        swarms: [{ id: 'sw1', title: 'Release checklist', ...fxA }, fxB],
        title: /Release checklist/,
      },
    )
    setMemberCreatedAt(env, { coordinator: T, 'worker-1': T, 'worker-2': T })
    const sw1 = env.backend.swarm('sw1')
    sw1.closed_at = T + 70
    sw1.posts.forEach((p, i) => {
      p.created_at = T + (i + 1) * 10
    })

    await click(req(pane, '[data-tab="graph"]'))

    for (const view of ['colony', 'mentions']) {
      await click(req(pane, `[data-graph-view="${view}"]`))
      await click(req(pane, '[data-replay-control="start"]'))

      // Step k=7: accepted close step
      await type(req(pane, '[data-replay-slider]'), '7')
      const cap7 = req(pane, '[data-replay-caption]')
      const head7 = cap7.firstElementChild
      assert.deepEqual(
        {
          seq: cap7.getAttribute('data-seq'),
          identity: textOf(head7.firstElementChild),
          hasAtSystem: textOf(head7).includes('@system'),
          seqBtnText: textOf(req(cap7, '[data-replay-caption-seq]')),
          bodyText: textOf(cap7.lastElementChild),
        },
        {
          seq: '7',
          identity: copy.closedBySystem,
          hasAtSystem: false,
          seqBtnText: '#7',
          bodyText: closeText,
        },
        `${language} ${view}: close step caption`,
      )
      // No `system` node in graph topology
      assert.equal(absent(pane, '[data-colony-ant="system"]'), true, `${language} ${view}: no system Colony ant`)
      assert.equal(absent(pane, '[data-mentions-node="system"]'), true, `${language} ${view}: no system Mentions node`)

      // Step k=1: other author === 'system' step ("Swarm opened.")
      await type(req(pane, '[data-replay-slider]'), '1')
      const cap1 = req(pane, '[data-replay-caption]')
      const head1 = cap1.firstElementChild
      assert.deepEqual(
        {
          seq: cap1.getAttribute('data-seq'),
          identity: textOf(head1.firstElementChild),
          hasAtSystem: textOf(head1).includes('@system'),
          seqBtnText: textOf(req(cap1, '[data-replay-caption-seq]')),
          bodyText: textOf(cap1.lastElementChild),
        },
        {
          seq: '1',
          identity: copy.systemEvent,
          hasAtSystem: false,
          seqBtnText: '#1',
          bodyText: 'Swarm opened.',
        },
        `${language} ${view}: non-close system step caption`,
      )

      // Step k=2: human Lead step stays @coordinator
      await type(req(pane, '[data-replay-slider]'), '2')
      const cap2 = req(pane, '[data-replay-caption]')
      assert.equal(cap2.getAttribute('data-seq'), '2')
      assert.equal(textOf(req(cap2, '[data-post-author]')), copy.leadAuthor, `${language} ${view}: human step keeps @coordinator`)
    }

    // Caption #7 button still jumps cleanly to Board #7
    await type(req(pane, '[data-replay-slider]'), '7')
    await click(req(pane, '[data-replay-caption] [data-replay-caption-seq]'))
    assertBoardLanded(pane, 7, 'system', `${language}: Replay caption #7 jump`)

    // Switch Swarm from closed Swarm A to active Swarm B: no stale close state in Replay or Overview
    await click(req(pane, '[data-tab="graph"]'))
    await click(req(pane, '[data-replay-control="start"]'))
    await type(req(pane, '[data-replay-slider]'), '7')
    assert.equal(textOf(req(pane, '[data-replay-caption]').firstElementChild.firstElementChild), copy.closedBySystem)

    await click(button(pane, 'Swarms'))
    await click(button(pane, /Billing retries/))
    await env.tick()
    assert.equal(absent(pane, '[data-overview-section="outcome"]'), true, `${language}: switched active Swarm has no Outcome`)

    await click(req(pane, '[data-tab="graph"]'))
    await click(req(pane, '[data-replay-control="start"]'))
    await type(req(pane, '[data-replay-slider]'), '1')
    const capB1 = req(pane, '[data-replay-caption]')
    assert.equal(
      textOf(capB1.firstElementChild.firstElementChild),
      copy.systemEvent,
      `${language}: switched Swarm B system post reads ${copy.systemEvent}, never stale ${copy.closedBySystem}`,
    )

    // Abandoned Swarm system step reads System event (never Swarm closed by the system or @system)
    await cleanup()
    const abFx = closedFixture({
      state: 'abandoned',
      closeText: '[done] Swarm abandoned: cancelled by operator',
    })
    const { pane: paneAb } = await openSwarm(abFx, { language, tab: 'graph' })
    await click(req(paneAb, '[data-replay-control="start"]'))
    await type(req(paneAb, '[data-replay-slider]'), '7')
    const capAb = req(paneAb, '[data-replay-caption]')
    assert.equal(textOf(capAb.firstElementChild.firstElementChild), copy.systemEvent, `${language}: abandoned Replay system step reads ${copy.systemEvent}`)
    assert.equal(textOf(capAb.firstElementChild).includes('@system'), false)
  })
}

// -- 9. Already-green controls (separated cleanly from RED behavior tests) -----------------------

test('control: active and abandoned Swarms preserve baseline Overview, Members workers, Board system kind, human Replay, and clean teardown', async () => {
  const activeFx = closedFixture({
    state: 'active',
    includeClose: false,
    leadUnread: 1,
    worker2Unread: 2,
  })
  activeFx.members[0] = member('coordinator', {
    role: 'coordinator',
    status: 'working',
    run_state: 'running',
    rule: 'run_active',
    unread_mentions: 1,
    last_post_seq: 2,
    last_post_preview: 'Please verify @worker-1 output carefully.',
  })

  const { env, pane } = await openSwarm(activeFx)

  // Overview baseline
  assert.equal(absent(pane, '[data-overview-section="outcome"]'), true)
  assert.equal(textOf(req(pane, '[data-team-lead] [data-status]')), 'Coordinator')
  assert.equal(findLeafWithExactText(req(pane, '[data-team-lead]'), '1 unread mention')?.style.color ?? null, ACCENT_INK)
  assert.equal(findLeafWithExactText(req(pane, '[data-team-tile="worker-2"]'), '2 unread mentions')?.style.color ?? null, QUIET_INK)

  // Members worker baseline
  await click(req(pane, '[data-tab="members"]'))
  assert.equal(textOf(req(memberRow(pane, 'worker-1'), '[data-member-stamp]')).includes('1 Run'), true)
  assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-control="close-post"]'), true)

  // Board baseline: non-close system post has kind=system and no Outcome label
  await click(req(pane, '[data-tab="board"]'))
  assert.equal(textOf(req(pane, '[data-seq="1"] [data-post-kind]')), 'system')
  assert.equal(absent(pane, '[data-post-outcome]'), true)

  // Replay human step baseline + zero system node
  await click(req(pane, '[data-tab="graph"]'))
  await click(req(pane, '[data-replay-control="start"]'))
  await type(req(pane, '[data-replay-slider]'), '2')
  assert.equal(textOf(req(req(pane, '[data-replay-caption]'), '[data-post-author]')), 'Coordinator @coordinator')
  assert.equal(absent(pane, '[data-colony-ant="system"]'), true)

  // Clean unload clears all live ctx timers and listeners by target
  await cleanup()
  env.unload()
  const idx = openedEnvs.indexOf(env)
  if (idx >= 0) openedEnvs.splice(idx, 1)
  assert.deepEqual(
    {
      intervals: env.liveIntervals().length,
      timeouts: env.liveTimeouts().length,
      listeners: env.liveListeners().length,
    },
    { intervals: 0, timeouts: 0, listeners: 0 },
    'unload leaves zero live intervals, timeouts, or listeners',
  )
})
