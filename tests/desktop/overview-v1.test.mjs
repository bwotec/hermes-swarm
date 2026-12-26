// Overview layout: Stall note, Goal, Running, Progress, Plan threads, and Team.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  absent,
  button,
  cleanup,
  click,
  fakeGateway,
  member,
  openPane,
  setup,
  textOf,
} from './harness.mjs'

afterEach(cleanup)

const { antHueIndex, planModel } = await import(pathToFileURL(PLUGIN_PATH).href)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'

async function openOverview(swarm = {}, options = {}) {
  const env = await setup({
    ...options,
    swarms: [{ id: 'sw1', title: 'Ship checkout', ...swarm }],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship checkout/))
  await env.tick()
  return { env, pane }
}

const section = (pane, name) => pane.querySelector(`[data-overview-section="${name}"]`)
const sectionOrder = (pane) => [...pane.querySelectorAll('[data-overview-section]')].map((el) => el.getAttribute('data-overview-section'))
const tipsIn = (root) => [...root.querySelectorAll('[data-tip]')].map((el) => el.getAttribute('data-tip'))
const accessibleName = (el) => el.getAttribute('aria-label')?.trim() || textOf(el)

const assertPhrase = (text, n, words) =>
  assert.match(text, new RegExp(`(^|[^\\d])${n} ${words}(?![\\p{L}])`, 'u'), `"${n} ${words}" in: ${text}`)

/** Smallest element under `root` whose text includes every string in `needles`. */
function boxWith(root, ...needles) {
  const matches = [...root.querySelectorAll('*')].filter((el) => {
    const text = textOf(el)
    return needles.every((needle) => text.includes(needle))
  })
  return matches.sort((a, b) => textOf(a).length - textOf(b).length)[0] ?? null
}

/** Smallest element under `root` whose text matches `pattern` (prefers deepest element). */
function exactBox(root, pattern) {
  const matches = [...root.querySelectorAll('*')].filter((el) => pattern.test(textOf(el)))
  return matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] ?? null
}

/** First element at or under `root` carrying the loud attention background, or null. */
function findLoud(root) {
  if (!root) return null
  return [root, ...root.querySelectorAll('*')].find((el) => el.style.background === ATTENTION) ?? null
}

function assertLoudStyle(el, label) {
  assert.equal(el !== null, true, `${label}: expected a loud attention element`)
  assert.equal(el.style.background, ATTENTION, `${label}: attention fill`)
  assert.equal(el.style.color, 'var(--ui-bg-chrome)', `${label}: surface ink`)
  assert.equal(el.style.fontWeight, '600', `${label}: bold weight 600`)
}

function isUppercase(el, stopAt) {
  if (!el) return false
  const text = textOf(el)
  if (!text) return false
  if (text === text.toUpperCase()) return true
  let cur = el
  while (cur) {
    if (cur.style.textTransform === 'uppercase') return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

function isBold(el) {
  if (!el) return false
  return Number(el.style.fontWeight) >= 600 || el.style.fontWeight === 'bold' || /^(STRONG|B|H[1-6])$/.test(el.tagName)
}

function hasMutedColor(el, stopAt) {
  let cur = el
  while (cur) {
    if (/--ui-text-secondary|--portal-nav-ink/.test(cur.style.color)) return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

function hasMiniAnt(root, owner) {
  const ant = root?.querySelector('[data-ant]') ?? null
  if (!ant) return false
  const expected = owner === 'coordinator' ? 'queen' : `hue-${antHueIndex(owner)}`
  return ant.getAttribute('data-ant') === expected && ant.style.width === '14px' && ant.style.height === '14px'
}

function assertRingEquals(pane, totals) {
  const ring = pane.querySelector('[data-progress-ring]')
  assert.equal(ring !== null, true, 'progress ring is present')
  assert.equal(ring.getAttribute('data-ring-done'), String(totals.done), 'data-ring-done')
  assert.equal(ring.getAttribute('data-ring-review'), String(totals.review), 'data-ring-review')
  assert.equal(ring.getAttribute('data-ring-working'), String(totals.working), 'data-ring-working')
  assert.equal(ring.getAttribute('data-ring-total'), String(totals.total), 'data-ring-total')
}

// -- 1. Stack order -------------------------------------------------------------------------------

test('stack order is Stall -> Goal -> Running -> Progress -> Plan threads -> Team; Stall and Running hide when not applicable', async () => {
  const { env, pane } = await openOverview({
    plan: {
      goal: { title: 'Make checkout reliable', summary: 'Keep every step deterministic.' },
      threads: [{ title: 'Checkout form', tasks: [{ title: 'Rewrite form', owner: 'impl-1' }] }],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'Working on form' }),
    ],
    posts: [{ author: 'impl-1', text: 'Working on form' }],
    stall: { stalled: true, reason: 'idle_unfinished_work', idle_seconds: 900, threshold_seconds: 600 },
  })

  assert.deepEqual(sectionOrder(pane), ['stall', 'goal', 'running', 'progress', 'threads', 'team'])

  env.backend.setStall('sw1', { stalled: false, reason: null, idle_seconds: 0 })
  await env.tick()
  assert.equal(absent(pane, '[data-overview-section="stall"]'), true)
  assert.equal(absent(pane, '[data-stall-banner]'), true)
  assert.deepEqual(sectionOrder(pane), ['goal', 'running', 'progress', 'threads', 'team'])

  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'stopped' }),
    member('impl-1', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 1, last_post_preview: 'Working on form' }),
  ])
  await env.tick()
  assert.equal(absent(pane, '[data-overview-section="running"]'), true)
  assert.deepEqual(sectionOrder(pane), ['goal', 'progress', 'threads', 'team'])

  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'stopped' }),
    member('impl-1', { status: 'review', run_state: 'stopped', rule: 'awaiting_review', last_post_seq: 1, last_post_preview: 'Working on form' }),
  ])
  await env.tick()
  assert.equal(section(pane, 'running') !== null, true)
  assert.deepEqual(sectionOrder(pane), ['goal', 'running', 'progress', 'threads', 'team'])
})

// -- 2. Goal card ---------------------------------------------------------------------------------

for (const [language, copy] of [
  ['en', { label: 'Goal', copyBtn: 'Copy to composer', noGoal: 'No goal recorded.' }],
  ['pt-BR', { label: 'Objetivo', copyBtn: 'Copiar para o composer', noGoal: 'Nenhum objetivo registrado.' }],
]) {
  test(`${language}: Goal card shows uppercase label, bold title, muted summary, Copy button inside card, revisions, and fallback`, async () => {
    const { env, pane } = await openOverview(
      {
        goal: 'Creation-time goal',
        plan: { goal: { title: 'Make checkout reliable', summary: 'One muted line under the title.' } },
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { last_post_seq: 1, last_post_preview: 'Working on checkout' })],
        posts: [{ author: 'impl-1', text: 'Working on checkout' }],
      },
      { language },
    )

    const goalSection = section(pane, 'goal')
    assert.equal(goalSection !== null, true)
    const labelEl = exactBox(goalSection, new RegExp(`^${copy.label}$`, 'i'))
    assert.equal(isUppercase(labelEl, goalSection), true, `${language}: uppercase Goal label`)

    const titleEl = goalSection.querySelector('[data-overview-goal]')
    assert.equal(titleEl !== null, true)
    assert.equal(textOf(titleEl), 'Make checkout reliable')
    assert.equal(isBold(titleEl), true, 'goal title is bold')

    const summaryEl = goalSection.querySelector('[data-overview-goal-summary]')
    assert.equal(summaryEl !== null, true)
    assert.equal(textOf(summaryEl), 'One muted line under the title.')
    assert.equal(hasMutedColor(summaryEl, goalSection), true, 'summary uses muted ink')

    const copyBtn = button(pane, copy.copyBtn)
    assert.equal(goalSection.contains(copyBtn), true, 'Copy to composer sits inside the Goal card')

    // Plain string goal hides the summary line.
    env.backend.setPlan('sw1', { goal: 'Plain string revised goal' })
    await env.tick()
    assert.equal(textOf(pane.querySelector('[data-overview-goal]')), 'Plain string revised goal')
    assert.equal(absent(pane, '[data-overview-goal-summary]'), true)

    // Structured revision updates both title and summary.
    env.backend.setPlan('sw1', { goal: { title: 'Updated goal', summary: 'Updated summary line.' } })
    await env.tick()
    assert.equal(textOf(pane.querySelector('[data-overview-goal]')), 'Updated goal')
    assert.equal(textOf(pane.querySelector('[data-overview-goal-summary]')), 'Updated summary line.')

    await cleanup()

    // Empty goal falls back cleanly.
    const empty = await openOverview(
      {
        goal: null,
        plan: {},
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { last_post_seq: 1 })],
        posts: [{ author: 'impl-1', text: 'Working on checkout' }],
      },
      { language },
    )
    assert.equal(textOf(empty.pane.querySelector('[data-overview-goal]')), copy.noGoal)
    assert.equal(absent(empty.pane, '[data-overview-goal-summary]'), true)
  })
}

test('Copy to composer inside Goal card targets the Lead composer, never sends, and falls back to clipboard', async () => {
  const { env, pane } = await openOverview({
    lead_session_id: 'lead-42',
    plan: { goal: { title: 'Ship safely' } },
    members: [
      member('coordinator', { role: 'coordinator' }),
      member('verifier', { role: 'verifier', status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
    ],
    stall: { stalled: true, reason: 'idle_unfinished_work', idle_seconds: 900, threshold_seconds: 600 },
  })

  const goalSection = section(pane, 'goal')
  const copyBtn = button(pane, 'Copy to composer')
  assert.equal(goalSection !== null && goalSection.contains(copyBtn), true)

  env.clearCalls()
  await click(copyBtn)
  assert.equal(env.fake.composerInserts.length, 1)
  assert.equal(env.fake.composerInserts[0].sessionId, 'lead-42')
  assert.match(env.fake.composerInserts[0].text, /Ship checkout/)
  assert.match(env.fake.composerInserts[0].text, /@verifier/)
  assert.equal(env.fake.submits.length, 0)
  assert.equal(env.calls.every((c) => !c.opts || !c.opts.method), true)
  assert.match(textOf(pane), /Nothing was sent/)

  env.fake.composerAccepts = false
  await click(copyBtn)
  assert.equal(env.fake.clipboard.length, 1)
  assert.match(env.fake.clipboard[0], /Ship checkout/)
  assert.match(textOf(pane), /Copied to the clipboard/)
})

// -- 3. Running card ------------------------------------------------------------------------------

for (const [language, copy] of [
  ['en', { heading: /\bRunning\s+3\b/, reviewPill: 'In review', reviewTip: 'Rule: latest_post_review · Run: stopped' }],
  ['pt-BR', { heading: /\bEm execução\s+3\b/, reviewPill: 'Em revisão', reviewTip: 'Regra: latest_post_review · Execução: parado' }],
]) {
  test(`${language}: Running lists only working and review tasks with mini ant chip, In review pill + tooltip, and muted last_post_preview never from transcript`, async () => {
    const gateway = fakeGateway({ sessionId: 'lead-session' }).child('sub-impl-1', {
      rows: [{ role: 'assistant', text: 'TRANSCRIPT_CANARY_MUST_NOT_APPEAR' }],
      running: true,
    })

    const { env, pane } = await openOverview(
      {
        plan: {
          goal: 'Checkout reliability',
          threads: [
            {
              title: 'Checkout',
              tasks: [
                { title: 'Rewrite checkout form', owner: 'impl-1' },
                { title: 'Wire validation errors', owner: 'impl-1' },
                { title: 'Audit checkout edge cases', owner: 'verifier' },
                { title: 'Migrate schema', owner: 'scout' },
                { title: 'Resolve lock failure', owner: 'blocker' },
                { title: 'Resume parser', owner: 'paused' },
                { title: 'Draft docs', owner: 'waiting' },
                { title: 'Unowned cleanup' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working', last_post_preview: 'Lead note' }),
          member('impl-1', {
            status: 'working',
            run_state: 'running',
            rule: 'run_state == running',
            subagent_id: 'sub-impl-1',
            last_post_seq: 4,
            last_post_preview: 'Form state reducer passes tests',
          }),
          member('verifier', {
            role: 'verifier',
            status: 'review',
            run_state: 'stopped',
            rule: 'latest_post_review',
            last_post_seq: 5,
            last_post_preview: 'Reviewing timeout handling',
          }),
          member('scout', { status: 'done', run_state: 'stopped', last_post_preview: 'Done post' }),
          member('blocker', { status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
          member('paused', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
          member('waiting', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
        ],
      },
      { language, gateway },
    )

    const runningSec = section(pane, 'running')
    assert.equal(runningSec !== null, true)
    assert.match(textOf(runningSec), copy.heading)

    const rows = [...runningSec.querySelectorAll('[data-running-row]')]
    assert.equal(rows.length, 3, 'exactly the 2 working tasks and 1 in-review task')
    const runningText = textOf(runningSec)
    for (const excluded of ['Migrate schema', 'Resolve lock failure', 'Resume parser', 'Draft docs', 'Unowned cleanup', 'Lead note']) {
      assert.equal(runningText.includes(excluded), false, `Running must exclude "${excluded}"`)
    }

    const row1 = rows.find((r) => textOf(r).includes('Rewrite checkout form')) ?? null
    const row2 = rows.find((r) => textOf(r).includes('Wire validation errors')) ?? null
    const row3 = rows.find((r) => textOf(r).includes('Audit checkout edge cases')) ?? null
    assert.equal(row1 !== null && row2 !== null && row3 !== null, true, 'exact working/review rows present')

    // Working row: mini ant + handle, no In review pill, muted last_post_preview.
    assert.equal(hasMiniAnt(row1, 'impl-1'), true)
    assert.match(textOf(row1), /@impl-1/)
    assert.equal(textOf(row1).includes(copy.reviewPill), false)
    const preview1 = boxWith(row1, 'Form state reducer passes tests')
    assert.equal(preview1 !== null, true)
    assert.equal(hasMutedColor(preview1, row1), true, 'Now line uses muted ink')

    // In-review row: mini ant + handle, In review pill with rule tooltip, muted last_post_preview.
    assert.equal(hasMiniAnt(row3, 'verifier'), true)
    assert.match(textOf(row3), /@verifier/)
    assert.equal(textOf(row3).includes(copy.reviewPill), true)
    assert.equal(tipsIn(row3).includes(copy.reviewTip), true, `expected tooltip "${copy.reviewTip}" in ${tipsIn(row3).join(' | ')}`)
    const preview3 = boxWith(row3, 'Reviewing timeout handling')
    assert.equal(preview3 !== null, true)
    assert.equal(hasMutedColor(preview3, row3), true)

    // Never reads from transcript.
    assert.equal(env.fake.requests.length, 0, 'Overview must not call session.transcript')
    assert.equal(textOf(pane).includes('TRANSCRIPT_CANARY_MUST_NOT_APPEAR'), false)
  })
}

// -- 4. Progress row & disclosure -----------------------------------------------------------------

for (const [language, copy] of [
  [
    'en',
    {
      summary: '2 of 7 tasks done',
      oneAttn: 'needs attention',
      manyAttn: 'need attention',
      review: 'in review',
      oneStopped: 'stopped',
      manyStopped: 'stopped',
    },
  ],
  [
    'pt-BR',
    {
      summary: '2 de 7 tarefas concluídas',
      oneAttn: 'precisa de atenção',
      manyAttn: 'precisam de atenção',
      review: 'em revisão',
      oneStopped: 'parado',
      manyStopped: 'parados',
    },
  ],
]) {
  test(`${language}: Progress ring, "N of M tasks done" and counters match planModel totals in singular and plural`, async () => {
    const plan = {
      goal: 'Ship v1',
      threads: [
        {
          title: 'Core',
          tasks: [
            { title: 'Done 1', owner: 'm-done-1' },
            { title: 'Done 2', owner: 'm-done-2' },
            { title: 'Working 1', owner: 'm-work' },
            { title: 'Review 1', owner: 'm-rev' },
            { title: 'Attention 1', owner: 'm-attn' },
            { title: 'Stopped 1', owner: 'm-idle' },
            { title: 'Queued 1', owner: 'm-queued' },
          ],
        },
      ],
    }
    const roster = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('m-done-1', { status: 'done', run_state: 'stopped' }),
      member('m-done-2', { status: 'done', run_state: 'stopped' }),
      member('m-work', { status: 'working', run_state: 'running' }),
      member('m-rev', { status: 'review', run_state: 'stopped', rule: 'review_requested' }),
      member('m-attn', { status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
      member('m-idle', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
      member('m-queued', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    ]
    const expected = planModel(plan, roster, roster)

    const { pane } = await openOverview({ plan, members: roster }, { language })
    assertRingEquals(pane, expected.totals)

    const progressSec = section(pane, 'progress')
    assert.equal(progressSec !== null, true)
    assert.equal(textOf(progressSec).includes(copy.summary), true, `expected "${copy.summary}" in "${textOf(progressSec)}"`)

    const counters = progressSec.querySelector('[data-overview-counters]')
    assert.equal(counters !== null, true)
    const counterText = textOf(counters)
    assertPhrase(counterText, 1, copy.oneAttn)
    assertPhrase(counterText, 1, copy.review)
    assertPhrase(counterText, 1, copy.oneStopped)

    const loudCounter = findLoud(counters)
    assertLoudStyle(loudCounter, `${language} singular needs_attention counter`)
    assertPhrase(textOf(loudCounter), 1, copy.oneAttn)

    await cleanup()

    // Plural counts: 2 needs_attention, 2 review, 2 stopped, 1 done.
    const pluralPlan = {
      goal: 'Ship v1',
      threads: [
        {
          title: 'Core',
          tasks: [
            { title: 'Done 1', owner: 'm-done-1' },
            { title: 'Review 1', owner: 'm-rev' },
            { title: 'Review 2', owner: 'm-rev' },
            { title: 'Attention 1', owner: 'm-attn' },
            { title: 'Attention 2', owner: 'm-attn' },
            { title: 'Stopped 1', owner: 'm-idle' },
            { title: 'Stopped 2', owner: 'm-idle' },
          ],
        },
      ],
    }
    const pluralExpected = planModel(pluralPlan, roster, roster)
    const plural = await openOverview({ plan: pluralPlan, members: roster }, { language })
    assertRingEquals(plural.pane, pluralExpected.totals)
    const pluralCounters = plural.pane.querySelector('[data-overview-counters]')
    assert.equal(pluralCounters !== null, true)
    assertPhrase(textOf(pluralCounters), 2, copy.manyAttn)
    assertPhrase(textOf(pluralCounters), 2, copy.review)
    assertPhrase(textOf(pluralCounters), 2, copy.manyStopped)
    assertLoudStyle(findLoud(pluralCounters), `${language} plural needs_attention counter`)
  })
}

for (const [language, copy] of [
  [
    'en',
    {
      attn: 'Needs attention',
      stopped: 'Stopped',
      queued: 'Queued',
      notStarted: 'Not started',
      upNext: /^UP NEXT\s*·\s*1$/i,
      noOwner: /^No owner\s*·\s*1$/i,
      attnTip: 'Rule: The last Run ended with unread mentions · Run: stopped',
      stoppedTip: 'Rule: The last Run stopped and the latest post is not a [done] report · Run: stopped',
    },
  ],
  [
    'pt-BR',
    {
      attn: 'Precisa de atenção',
      stopped: 'Parado',
      queued: 'Na fila',
      notStarted: 'Não iniciado',
      upNext: /^PRÓXIMAS\s*·\s*1$/i,
      noOwner: /^Sem dono\s*·\s*1$/i,
      attnTip: 'Regra: A última execução terminou com menções não lidas · Execução: parado',
      stoppedTip: 'Regra: A última execução parou e a publicação mais recente não é um relatório [done] · Execução: parado',
    },
  ],
]) {
  test(`${language}: Progress disclosure opens to list done, needs-attention, stopped (never Not started / Queued), and UP NEXT queued tasks`, async () => {
    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Ship v1',
          threads: [
            {
              title: 'Core',
              tasks: [
                { title: 'Active task', owner: 'm-work' },
                { title: 'Ship schema', owner: 'scout' },
                { title: 'Unblock lock', owner: 'verifier' },
                { title: 'Finish parser', owner: 'paused' },
                { title: 'Write docs', owner: 'waiting' },
                { title: 'Polish README' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('m-work', { status: 'working', last_post_preview: 'Running now' }),
          member('scout', { status: 'done', run_state: 'stopped', last_post_preview: 'Schema migration green' }),
          member('verifier', { role: 'verifier', status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
          member('paused', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
          member('waiting', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
        ],
      },
      { language },
    )

    const progressSec = section(pane, 'progress')
    assert.equal(progressSec !== null, true)
    const toggle = progressSec.querySelector('button[aria-expanded]')
    assert.equal(toggle !== null, true, 'Progress row has a disclosure toggle button')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(textOf(progressSec).includes('Ship schema'), false, 'closed before click')
    assert.equal(textOf(progressSec).includes('Polish README'), false, 'queued tasks hidden before click')

    await click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')

    // Done task: title, owner chip, muted owner last_post_preview.
    const doneItem = boxWith(progressSec, 'Ship schema', '@scout', 'Schema migration green')
    assert.equal(doneItem !== null, true, 'done task lists title, owner and last_post_preview')
    assert.equal(textOf(doneItem).includes('Unblock lock'), false)
    assert.equal(hasMiniAnt(doneItem, 'scout'), true)
    assert.equal(hasMutedColor(boxWith(doneItem, 'Schema migration green'), doneItem), true)

    // Needs-attention task: loud badge + rule tooltip.
    const attnItem = boxWith(progressSec, 'Unblock lock', '@verifier')
    assert.equal(attnItem !== null, true)
    assert.equal(textOf(attnItem).includes(copy.attn), true)
    assertLoudStyle(findLoud(attnItem), `${language} progress disclosure needs_attention`)
    assert.equal(tipsIn(attnItem).includes(copy.attnTip), true)

    // Stopped task: Stopped/Parado, NEVER Not started / Queued, + rule tooltip, NOT loud.
    const stoppedItem = boxWith(progressSec, 'Finish parser', '@paused')
    assert.equal(stoppedItem !== null, true)
    assert.equal(textOf(stoppedItem).includes(copy.stopped), true)
    assert.equal(textOf(stoppedItem).includes(copy.queued), false, 'stopped task must never read Queued')
    assert.equal(textOf(stoppedItem).includes(copy.notStarted), false, 'stopped task must never read Not started')
    assert.equal(tipsIn(stoppedItem).includes(copy.stoppedTip), true)
    assert.equal(findLoud(stoppedItem) === null, true)

    // UP NEXT · 1 / PRÓXIMAS · 1 (excludes the stopped task) with the owned queued task after it;
    // the ownerless task sits under its own No owner · 1 / Sem dono · 1 heading after that.
    const upNextHeading = exactBox(progressSec, copy.upNext)
    assert.equal(upNextHeading !== null, true, `${language}: UP NEXT · 1 heading present`)
    assert.equal(isUppercase(upNextHeading, progressSec), true, `${language}: UP NEXT heading is uppercase`)

    const docsItem = boxWith(progressSec, 'Write docs')
    const readmeItem = boxWith(progressSec, 'Polish README')
    assert.equal(docsItem !== null && readmeItem !== null, true)
    assert.equal(Boolean(upNextHeading.compareDocumentPosition(docsItem) & 4), true, 'Write docs sits under UP NEXT')
    const noOwnerHeading = exactBox(progressSec, copy.noOwner)
    assert.equal(noOwnerHeading !== null, true, `${language}: No owner · 1 heading present`)
    assert.equal(Boolean(upNextHeading.compareDocumentPosition(noOwnerHeading) & 4), true, 'No owner follows UP NEXT')
    assert.equal(Boolean(noOwnerHeading.compareDocumentPosition(docsItem) & 4), false, 'Write docs stays under UP NEXT')
    assert.equal(Boolean(noOwnerHeading.compareDocumentPosition(readmeItem) & 4), true, 'Polish README sits under No owner')
    assert.equal(Boolean(upNextHeading.compareDocumentPosition(stoppedItem) & 4), false, 'stopped task does not sit under UP NEXT')

    await click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  })
}

// -- 5. Lead vs worker tally (AC4 + reading (a)) --------------------------------------------------

test('Lead working + 1 worker working counts 1 running task, 1 row, Progress total 1; Lead appears only on [data-team-lead]', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', last_post_preview: 'Lead coordinating' }),
    member('impl-1', { role: 'worker', status: 'working', last_post_seq: 1, last_post_preview: 'Worker coding' }),
  ]
  const posts = [{ author: 'impl-1', text: 'Worker coding' }]
  for (const plan of [
    { goal: 'Ship', threads: [{ title: 'Core', tasks: [{ title: 'Build core', owner: 'impl-1' }] }] },
    {},
  ]) {
    const { pane } = await openOverview({ plan, members, posts })

    const runningSec = section(pane, 'running')
    assert.equal(runningSec !== null, true)
    assert.match(textOf(runningSec), /\bRunning\s+1\b/)
    const rows = [...runningSec.querySelectorAll('[data-running-row]')]
    assert.equal(rows.length, 1)
    assert.match(textOf(rows[0]), /@impl-1/)
    assert.equal(textOf(rows[0]).includes('@coordinator'), false)

    assertRingEquals(pane, { done: 0, review: 0, working: 1, total: 1 })
    assert.equal(pane.querySelector('[data-team-lead]') !== null, true)
    assert.equal(absent(pane, '[data-team-tile="coordinator"]'), true, 'Lead never appears as a worker tile')
    assert.equal(textOf(pane.querySelector('[data-tab="members"] [data-tab-count]')), '1')
    await cleanup()
  }
})

test('explicit coordinator-owned Plan task counts and renders per planModel while Lead as a Member stays only on [data-team-lead]', async () => {
  const plan = {
    goal: 'Release v1',
    threads: [
      {
        title: 'Release',
        tasks: [
          { title: 'Cut release tag', owner: 'coordinator' },
          { title: 'Write release notes', owner: 'impl-1' },
        ],
      },
    ],
  }
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', last_post_preview: 'Tagging release' }),
    member('impl-1', { role: 'worker', status: 'done', run_state: 'stopped', last_post_seq: 1, last_post_preview: 'Notes written' }),
  ]
  const expected = planModel(plan, members, members)
  assert.deepEqual(expected.totals, { done: 1, review: 0, working: 1, needs_attention: 0, idle: 0, queued: 0, total: 2 })

  const { pane } = await openOverview({ plan, members, posts: [{ author: 'impl-1', text: 'Notes written' }] })

  assertRingEquals(pane, expected.totals)
  assert.match(textOf(section(pane, 'progress')), /1 of 2 tasks done/)

  const runningSec = section(pane, 'running')
  assert.equal(runningSec !== null, true)
  assert.match(textOf(runningSec), /\bRunning\s+1\b/)
  const rows = [...runningSec.querySelectorAll('[data-running-row]')]
  assert.equal(rows.length, 1)
  assert.match(textOf(rows[0]), /Cut release tag/)
  assert.match(textOf(rows[0]), /@coordinator/)

  assert.equal(pane.querySelector('[data-team-lead]') !== null, true)
  assert.equal(absent(pane, '[data-team-tile="coordinator"]'), true)
  assert.equal(textOf(pane.querySelector('[data-tab="members"] [data-tab-count]')), '1')
})

// -- 6. Plan threads (AC5 + reading (c)) ----------------------------------------------------------

for (const [language, copy] of [
  [
    'en',
    {
      heading: 'Plan threads',
      now: 'Now',
      states: { needs_attention: 'Needs attention', moving: 'Moving', done: 'Done', stopped: 'Stopped', queued: 'Not started' },
      stoppedTask: 'Stopped',
      queuedTask: 'Queued',
      notStartedTask: 'Not started',
      stoppedTip: 'Rule: The last Run stopped and the latest post is not a [done] report · Run: stopped',
      attnTip: 'Rule: The last Run ended with unread mentions · Run: stopped',
    },
  ],
  [
    'pt-BR',
    {
      heading: 'Frentes do Plano',
      now: 'Agora',
      states: { needs_attention: 'Precisa de atenção', moving: 'Em andamento', done: 'Concluída', stopped: 'Parada', queued: 'Não iniciado' },
      stoppedTask: 'Parado',
      queuedTask: 'Na fila',
      notStartedTask: 'Não iniciado',
      stoppedTip: 'Regra: A última execução parou e a publicação mais recente não é um relatório [done] · Execução: parado',
      attnTip: 'Regra: A última execução terminou com menções não lidas · Execução: parado',
    },
  ],
]) {
  test(`${language}: Plan threads show catalog state words, segmented bar, done/total, goal, newest Now/Agora preview, and expandable tasks`, async () => {
    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Ship checkout',
          threads: [
            {
              title: 'Auth',
              goal: 'Unblock sign-in',
              tasks: [
                { title: 'Fix token lock', owner: 'm-attn' },
                { title: 'Refresh cookie', owner: 'beta' },
                { title: 'Add unit spec', owner: 'alpha' },
              ],
            },
            {
              title: 'Checkout form',
              goal: 'Keep input predictable',
              tasks: [
                { title: 'Normalize fields', owner: 'alpha' },
                { title: 'Validate card', owner: 'beta' },
                { title: 'Review error copy', owner: 'gamma' },
              ],
            },
            {
              title: 'Migrations',
              goal: 'Zero-downtime DDL',
              tasks: [
                { title: 'Add column', owner: 'outsider' },
                { title: 'Backfill rows', owner: 'alpha' },
              ],
            },
            {
              title: 'Parser',
              tasks: [
                { title: 'Parse headers', owner: 'alpha' },
                { title: 'Resume body parser', owner: 'paused' },
              ],
            },
            {
              title: 'Polish',
              tasks: [{ title: 'Update changelog', owner: 'waiting' }, { title: 'Tag screenshot' }],
            },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('m-attn', { status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
          member('alpha', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: 'Older alpha update' }),
          member('beta', { status: 'working', run_state: 'running', last_post_seq: 12, last_post_preview: 'Newest beta update' }),
          member('gamma', { status: 'review', run_state: 'stopped', rule: 'ready_for_review', last_post_seq: 7, last_post_preview: 'Middle gamma update' }),
          member('outsider', { status: 'done', run_state: 'stopped', last_post_seq: 99, last_post_preview: 'Unrelated outsider post' }),
          member('paused', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
          member('waiting', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
        ],
      },
      { language },
    )

    const threadsSec = section(pane, 'threads')
    assert.equal(threadsSec !== null, true)
    assert.equal(textOf(threadsSec).includes(copy.heading), true)

    const expectations = [
      ['thread-0', 'needs_attention', '1/3', 3],
      ['thread-1', 'moving', '1/3', 3],
      ['thread-2', 'done', '2/2', 2],
      ['thread-3', 'stopped', '1/2', 2],
      ['thread-4', 'queued', '0/2', 2],
    ]
    for (const [id, stateKey, ratio, segments] of expectations) {
      const card = threadsSec.querySelector(`[data-thread-card="${id}"]`)
      assert.equal(card !== null, true, `${id} card rendered`)
      const stateEl = card.querySelector(`[data-thread-state="${stateKey}"]`)
      assert.equal(stateEl !== null, true, `${id} has [data-thread-state="${stateKey}"]`)
      assert.equal(textOf(stateEl), copy.states[stateKey], `${language} ${id} state word`)
      assert.equal(findLoud(stateEl) === null, true, `${language} ${id} state has no attention fill`)
      if (stateKey === 'needs_attention') {
        assert.equal(
          stateEl.style.border.includes(ATTENTION) || stateEl.style.borderColor === ATTENTION,
          true,
          `${language} needs_attention thread state has attention outline`,
        )
      }
      assert.equal(card.querySelectorAll('[data-thread-bar] [data-bar-segment]').length, segments, `${id} bar segments`)
      assert.equal(textOf(card).includes(ratio), true, `${id} shows ${ratio}`)
    }

    if (language === 'pt-BR') {
      const stateTexts = [...threadsSec.querySelectorAll('[data-thread-state]')].map(textOf)
      for (const rawEnglish of ['Needs attention', 'Needs you', 'Moving', 'Done', 'Stopped', 'Queued', 'Not started']) {
        assert.equal(stateTexts.includes(rawEnglish), false, `pt-BR must not render raw English state "${rawEnglish}"`)
      }
    }

    // Thread 1 goal line and Now/Agora line picking highest last_post_seq (beta=12 > gamma=7 > alpha=3, ignoring outsider=99).
    const card1 = threadsSec.querySelector('[data-thread-card="thread-1"]')
    const card1Text = textOf(card1)
    assert.equal(card1Text.includes('Keep input predictable'), true)
    assert.equal(card1Text.includes(copy.now), true)
    assert.equal(card1Text.includes('Newest beta update'), true)
    assert.equal(card1Text.includes('Older alpha update'), false)
    assert.equal(card1Text.includes('Middle gamma update'), false)
    assert.equal(card1Text.includes('Unrelated outsider post'), false)

    // Thread 4 has no owner previews -> no Now/Agora line.
    const card4 = threadsSec.querySelector('[data-thread-card="thread-4"]')
    assert.equal(textOf(card4).includes(copy.now), false)

    // Expanding thread-3 shows tasks with owner chip, rule tooltip, and Stopped (never Not started / Queued).
    const card3 = threadsSec.querySelector('[data-thread-card="thread-3"]')
    const toggle3 = card3.querySelector('button[aria-expanded]')
    assert.equal(toggle3 !== null, true)
    assert.equal(toggle3.getAttribute('aria-expanded'), 'false')
    assert.equal(textOf(card3).includes('Resume body parser'), false)

    await click(toggle3)
    assert.equal(toggle3.getAttribute('aria-expanded'), 'true')
    const stoppedRow = boxWith(card3, 'Resume body parser', '@paused')
    assert.equal(stoppedRow !== null, true)
    assert.equal(hasMiniAnt(stoppedRow, 'paused'), true)
    assert.equal(textOf(stoppedRow).includes(copy.stoppedTask), true)
    assert.equal(textOf(stoppedRow).includes(copy.queuedTask), false, 'stopped thread task never reads Queued')
    assert.equal(textOf(stoppedRow).includes(copy.notStartedTask), false, 'stopped thread task never reads Not started')
    assert.equal(tipsIn(stoppedRow).includes(copy.stoppedTip), true)

    // Expanding thread-0 shows loud needs_attention task with rule tooltip.
    const card0 = threadsSec.querySelector('[data-thread-card="thread-0"]')
    const toggle0 = card0.querySelector('button[aria-expanded]')
    assert.equal(toggle0.getAttribute('aria-expanded'), 'true')
    const attnRow = boxWith(card0, 'Fix token lock', '@m-attn')
    assert.equal(attnRow !== null, true)
    assertLoudStyle(findLoud(attnRow), `${language} thread needs_attention task`)
    assert.equal(tipsIn(attnRow).includes(copy.attnTip), true)
  })
}

for (const [language, pattern, forbidden] of [
  ['en', /(Thread\s*1|Untitled)/i, /Frente/i],
  ['pt-BR', /(Frente\s*1|Sem título)/i, /\bThread\b|Untitled/i],
]) {
  test(`${language}: a structured thread with an empty title receives a localized fallback label`, async () => {
    const { pane } = await openOverview(
      {
        plan: { threads: [{ title: '', tasks: [{ title: 'Nameless thread work', owner: 'impl-1' }] }] },
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'Working on task' })],
        posts: [{ author: 'impl-1', text: 'Working on task' }],
      },
      { language },
    )
    const card = pane.querySelector('[data-thread-card="thread-0"]')
    assert.equal(card !== null, true)
    assert.match(textOf(card), pattern)
    assert.doesNotMatch(textOf(card), forbidden)
  })
}

test('old-shape Plan renders threads as titles only (no bar, done/total, state word, or toggle) and shows per-Member tasks in Running and Progress', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Parse every config file',
      threads: ['storage', { title: 'redaction' }],
      tasks: { 'impl-1': 'schema + WAL', 'impl-2': 'redaction rules' },
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'WAL enabled' }),
      member('impl-2', { status: 'done', run_state: 'stopped', last_post_preview: 'Redaction ready' }),
    ],
    posts: [{ author: 'impl-1', text: 'WAL enabled' }],
  })

  for (const [id, title] of [
    ['thread-0', 'storage'],
    ['thread-1', 'redaction'],
  ]) {
    const card = pane.querySelector(`[data-thread-card="${id}"]`)
    assert.equal(card !== null, true, `${id} renders`)
    assert.equal(textOf(card).includes(title), true)
    assert.equal(absent(card, '[data-thread-bar]'), true, `${id} has no bar`)
    assert.equal(absent(card, '[data-thread-state]'), true, `${id} has no state word`)
    assert.equal(absent(card, 'button[aria-expanded]'), true, `${id} has no expand toggle`)
    assert.doesNotMatch(textOf(card), /\b0\/0\b|Queued|Na fila|Not started|Não iniciado/i)
  }

  const runningSec = section(pane, 'running')
  assert.equal(runningSec !== null, true)
  assert.match(textOf(runningSec), /\bRunning\s+1\b/)
  assert.equal(textOf(runningSec).includes('schema + WAL'), true)
  assert.equal(textOf(runningSec).includes('WAL enabled'), true)

  assertRingEquals(pane, { done: 1, review: 0, working: 1, total: 2 })
  await click(section(pane, 'progress').querySelector('button[aria-expanded]'))
  assert.equal(textOf(section(pane, 'progress')).includes('redaction rules'), true)
})

test('no-Plan Swarm still shows every non-Lead worker through fallback tasks in Running and Progress', async () => {
  const { pane } = await openOverview({
    goal: null,
    plan: {},
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'Working without plan' }),
      member('impl-2', { status: 'done', run_state: 'stopped', last_post_preview: 'Finished without plan' }),
    ],
    posts: [{ author: 'impl-1', text: 'Working without plan' }],
  })

  assert.equal(absent(pane, '[data-overview-section="threads"]'), true)
  const runningSec = section(pane, 'running')
  assert.equal(runningSec !== null, true)
  assert.match(textOf(runningSec), /\bRunning\s+1\b/)
  const rows = [...runningSec.querySelectorAll('[data-running-row]')]
  assert.equal(rows.length, 1)
  assert.match(textOf(rows[0]), /@impl-1/)
  assert.equal(textOf(rows[0]).includes('Working without plan'), true)

  assertRingEquals(pane, { done: 1, review: 0, working: 1, total: 2 })
  await click(section(pane, 'progress').querySelector('button[aria-expanded]'))
  assert.equal(textOf(section(pane, 'progress')).includes('@impl-2'), true)
  assert.equal(textOf(section(pane, 'progress')).includes('Finished without plan'), true)
})

// -- 7. Team section & filtering (AC6 + AC9 + AC10 + reading (b)) ---------------------------------

for (const [language, copy] of [
  [
    'en',
    {
      heading: 'Team',
      leadRole: 'Coordinator',
      all: 'All',
      oneUnread: 'unread mention',
      manyUnread: 'unread mentions',
    },
  ],
  [
    'pt-BR',
    {
      heading: 'Equipe',
      leadRole: 'Coordenador',
      all: 'Todos',
      oneUnread: 'menção não lida',
      manyUnread: 'menções não lidas',
    },
  ],
]) {
  test(`${language}: Team shows Lead card and worker tile buttons with poses, pressed state, and singular/plural unread Mentions`, async () => {
    const { pane } = await openOverview(
      {
        plan: { goal: 'Ship team view' },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working', last_post_preview: 'Dispatching wave 2' }),
          member('impl-1', { status: 'working', unread_mentions: 1 }),
          member('impl-2', { status: 'done', run_state: 'stopped', unread_mentions: 3 }),
          member('impl-3', { status: 'queued', run_state: 'planned', unread_mentions: 0 }),
          member('old-1', { status: 'done', run_state: 'killed', unread_mentions: 0 }),
        ],
      },
      { language },
    )

    const teamSec = section(pane, 'team')
    assert.equal(teamSec !== null, true)
    assert.equal(textOf(teamSec).includes(copy.heading), true)

    // Lead card: queen tile, Coordinator/Coordenador, status dot, latest post preview.
    const leadCard = teamSec.querySelector('[data-team-lead]')
    assert.equal(leadCard !== null, true)
    const queenAnt = leadCard.querySelector('[data-ant="queen"]')
    assert.equal(queenAnt !== null, true)
    assert.equal(queenAnt.getAttribute('data-ant-pose'), 'working')
    assert.equal(textOf(leadCard).includes(copy.leadRole), true)
    assert.equal(textOf(leadCard).includes('Dispatching wave 2'), true)
    const hasStatusDot = [...leadCard.querySelectorAll('*')].some(
      (el) => !el.hasAttribute('data-ant') && el.style.borderRadius === '50%' && Boolean(el.style.background),
    )
    assert.equal(hasStatusDot, true, 'Lead card renders a status dot')
    assert.equal(absent(teamSec, '[data-team-tile="coordinator"]'), true)

    // Team row: All selected by default + 3 worker button tiles, no +N button.
    const row = teamSec.querySelector('[data-team-row]')
    assert.equal(row !== null, true)
    const allBtn = row.querySelector('[data-team-tile="all"]')
    assert.equal(allBtn !== null, true)
    assert.equal(allBtn.tagName, 'BUTTON')
    assert.equal(allBtn.getAttribute('aria-pressed'), 'true')
    assert.equal(accessibleName(allBtn).includes(copy.all), true)
    assert.equal(absent(row, '[data-team-more]'), true)
    assert.equal(absent(row, '[data-team-tile="old-1"]'), true)

    const expectedPoses = [
      ['impl-1', 'working', false, 'Worker 1'],
      ['impl-2', 'still', true, 'Worker 2'],
      ['impl-3', 'resting', false, 'Worker 3'],
    ]
    for (const [name, pose, doneMark, label] of expectedPoses) {
      const tile = row.querySelector(`[data-team-tile="${name}"]`)
      assert.equal(tile !== null, true, `tile for ${name}`)
      assert.equal(tile.tagName, 'BUTTON')
      assert.equal(tile.getAttribute('aria-pressed'), 'false')
      assert.equal(accessibleName(tile).includes(name), true, `${name} accessible name`)
      assert.equal(textOf(tile).includes(label), true, `${name} handle`)
      const ant = tile.querySelector('[data-ant]')
      assert.equal(ant !== null, true)
      assert.equal(ant.getAttribute('data-ant'), `hue-${antHueIndex(name)}`)
      assert.equal(ant.getAttribute('data-ant-pose'), pose, `${name} pose`)
      const mark = ant.querySelector('svg[data-ant-done-mark]')
      assert.equal(mark !== null, doneMark, `${name} done completion mark`)
      if (doneMark) {
        const hasSuccessCircle = [...mark.querySelectorAll('circle')].some(
          (c) => c.getAttribute('fill') === 'var(--ui-green)' || c.style?.fill === 'var(--ui-green)',
        )
        assert.equal(hasSuccessCircle, true, `${name} done mark uses success token`)
        assert.equal(Boolean(mark.querySelector('path')?.getAttribute('d')), true, `${name} done mark draws tick shape`)
        assert.equal(absent(ant, 'path[data-cells="z"]'), true, `${name} done ant has no sleep marks`)
      }
    }

    // Unread Mentions count visible on tile in singular and plural; hidden at 0.
    assertPhrase(textOf(row.querySelector('[data-team-tile="impl-1"]')), 1, copy.oneUnread)
    assertPhrase(textOf(row.querySelector('[data-team-tile="impl-2"]')), 3, copy.manyUnread)
    const zeroText = textOf(row.querySelector('[data-team-tile="impl-3"]'))
    assert.equal(zeroText.includes(copy.oneUnread) || zeroText.includes(copy.manyUnread), false)
  })
}

test('selecting a worker tile filters Running, Progress, and Plan threads across EVERY thread by owner; All restores them', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Multi-thread work',
      threads: [
        {
          title: 'Thread Alpha',
          tasks: [
            { title: 'Alpha impl-1 task', owner: 'impl-1' },
            { title: 'Alpha impl-3 task', owner: 'impl-3' },
            { title: 'Alpha unowned task' },
          ],
        },
        {
          title: 'Thread Beta',
          tasks: [
            { title: 'Beta impl-1 task', owner: 'impl-1' },
            { title: 'Beta impl-2 task', owner: 'impl-2' },
          ],
        },
        {
          title: 'Thread Gamma',
          tasks: [
            { title: 'Gamma impl-2 task', owner: 'impl-2' },
            { title: 'Gamma impl-3 task', owner: 'impl-3' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'impl-1 moving' }),
      member('impl-2', { status: 'review', run_state: 'stopped', rule: 'review_requested', last_post_preview: 'impl-2 review' }),
      member('impl-3', { status: 'done', run_state: 'stopped', last_post_preview: 'impl-3 done' }),
    ],
    posts: [{ author: 'impl-1', text: 'impl-1 moving' }],
  })

  // Baseline (All): 4 running/review rows, 7 tasks total, all 3 threads shown.
  assert.equal(pane.querySelectorAll('[data-running-row]').length, 4)
  assertRingEquals(pane, { done: 2, review: 2, working: 2, total: 7 })
  assert.equal(pane.querySelectorAll('[data-thread-card]').length, 3)

  // Select impl-1 (owns tasks in BOTH thread-0 and thread-1, none in thread-2).
  await click(pane.querySelector('[data-team-tile="impl-1"]'))
  assert.equal(pane.querySelector('[data-team-tile="impl-1"]').getAttribute('aria-pressed'), 'true')
  assert.equal(pane.querySelector('[data-team-tile="all"]').getAttribute('aria-pressed'), 'false')

  const runningRows = [...pane.querySelectorAll('[data-running-row]')]
  assert.equal(runningRows.length, 2)
  assert.equal(runningRows.some((r) => textOf(r).includes('Alpha impl-1 task')), true)
  assert.equal(runningRows.some((r) => textOf(r).includes('Beta impl-1 task')), true)
  assert.equal(textOf(section(pane, 'running')).includes('@impl-2'), false)

  assertRingEquals(pane, { done: 0, review: 0, working: 2, total: 2 })
  assert.match(textOf(section(pane, 'progress')), /0 of 2 tasks done/)

  // Both thread-0 AND thread-1 remain visible (proving owner filter across every thread, not threadOf), thread-2 hidden.
  assert.equal(pane.querySelector('[data-thread-card="thread-0"]') !== null, true, 'thread-0 stays visible')
  assert.equal(pane.querySelector('[data-thread-card="thread-1"]') !== null, true, 'thread-1 stays visible')
  assert.equal(absent(pane, '[data-thread-card="thread-2"]'), true, 'thread-2 hidden when impl-1 owns nothing in it')

  for (const [id, kept, excluded] of [
    ['thread-0', 'Alpha impl-1 task', 'Alpha impl-3 task'],
    ['thread-1', 'Beta impl-1 task', 'Beta impl-2 task'],
  ]) {
    const card = pane.querySelector(`[data-thread-card="${id}"]`)
    assert.equal(card.querySelectorAll('[data-thread-bar] [data-bar-segment]').length, 1, `${id} has 1 filtered segment`)
    assert.equal(textOf(card).includes('0/1'), true, `${id} shows 0/1`)
    await click(card.querySelector('button[aria-expanded]'))
    assert.equal(textOf(card).includes(kept), true)
    assert.equal(textOf(card).includes(excluded), false)
  }

  // Select impl-3 (done worker): Running disappears, Progress is 2/2 done, only thread-0 and thread-2 remain.
  await click(pane.querySelector('[data-team-tile="impl-3"]'))
  assert.equal(pane.querySelector('[data-team-tile="impl-3"]').getAttribute('aria-pressed'), 'true')
  assert.equal(pane.querySelector('[data-team-tile="impl-1"]').getAttribute('aria-pressed'), 'false')
  assert.equal(absent(pane, '[data-overview-section="running"]'), true)
  assertRingEquals(pane, { done: 2, review: 0, working: 0, total: 2 })
  assert.equal(pane.querySelector('[data-thread-card="thread-0"]') !== null, true)
  assert.equal(absent(pane, '[data-thread-card="thread-1"]'), true)
  assert.equal(pane.querySelector('[data-thread-card="thread-2"]') !== null, true)

  // Click All: restores Running, Progress, and all 3 Plan threads.
  await click(pane.querySelector('[data-team-tile="all"]'))
  assert.equal(pane.querySelector('[data-team-tile="all"]').getAttribute('aria-pressed'), 'true')
  assert.equal(pane.querySelector('[data-team-tile="impl-3"]').getAttribute('aria-pressed'), 'false')
  assert.equal(pane.querySelectorAll('[data-running-row]').length, 4)
  assertRingEquals(pane, { done: 2, review: 2, working: 2, total: 7 })
  assert.equal(pane.querySelectorAll('[data-thread-card]').length, 3)
  assert.equal(pane.querySelectorAll('[data-thread-card="thread-0"] [data-bar-segment]').length, 3)
})

test('more workers than two rows hold collapse into a +N button that opens the Members tab', async () => {
  const { pane } = await openOverview({
    plan: { goal: 'Large team' },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('w-1', { status: 'working' }),
      member('w-2', { status: 'working' }),
      member('w-3', { status: 'review' }),
      member('w-4', { status: 'done', run_state: 'stopped' }),
      member('w-5', { status: 'queued', run_state: 'planned' }),
      member('w-6', { status: 'idle', run_state: 'stopped' }),
      ...Array.from({ length: 6 }, (_, i) => member(`w-${i + 7}`, { status: 'queued', run_state: 'planned' })),
    ],
  })

  const row = pane.querySelector('[data-team-row]')
  assert.equal(row !== null, true)
  const workerTiles = [...row.querySelectorAll('[data-team-tile]')].filter((el) => el.getAttribute('data-team-tile') !== 'all')
  assert.equal(workerTiles.length, 8, 'All, eight workers and +N are two rows of five')

  const moreBtn = row.querySelector('[data-team-more]')
  assert.equal(moreBtn !== null, true)
  assert.equal(moreBtn.tagName, 'BUTTON')
  assert.match(textOf(moreBtn), new RegExp(`\\+${12 - workerTiles.length}\\b`))

  await click(moreBtn)
  assert.equal(pane.querySelector('[data-tab="members"]').getAttribute('aria-selected'), 'true')
  assert.equal(pane.querySelectorAll('[data-member-row]').length, 13)
})

for (const language of ['en', 'pt-BR']) {
  test(`${language}: All tile matches worker tiles in graphic tile dimensions and button widths/spacing`, async () => {
    const { pane } = await openOverview(
      {
        plan: { goal: 'Consistent Team row' },
        members: [
          member('coordinator', { role: 'coordinator' }),
          member('impl-1', { status: 'working' }),
          member('impl-2', { status: 'done', run_state: 'stopped' }),
        ],
      },
      { language },
    )

    const row = pane.querySelector('[data-team-row]')
    const allBtn = row?.querySelector('[data-team-tile="all"]') ?? null
    const workerBtn = row?.querySelector('[data-team-tile="impl-1"]') ?? null
    assert.equal(allBtn !== null && workerBtn !== null, true)

    const workerAnt = workerBtn.querySelector('[data-ant]')
    assert.equal(workerAnt !== null, true)
    assert.equal(Boolean(workerAnt.style.width && workerAnt.style.height), true, 'worker ant tile has explicit dimensions')

    const hasMatchingTileBox = [...allBtn.querySelectorAll('*')].some(
      (el) => el.style.width === workerAnt.style.width && el.style.height === workerAnt.style.height,
    )
    assert.equal(hasMatchingTileBox, true, 'All tile has a graphic tile box matching the worker ant tile dimensions')

    assert.equal(allBtn.style.width, workerBtn.style.width, 'matching button width')
    assert.equal(allBtn.style.minWidth, workerBtn.style.minWidth, 'matching button minWidth')
    assert.equal(allBtn.style.flex, workerBtn.style.flex, 'matching button flex')
    assert.equal(allBtn.style.padding, workerBtn.style.padding, 'matching button padding')
    assert.equal(allBtn.style.gap, workerBtn.style.gap, 'matching button gap')
    assert.equal(
      Boolean(allBtn.style.width || allBtn.style.minWidth || allBtn.style.flex || row.style.display === 'grid'),
      true,
      'Team tiles enforce uniform widths via button sizing or grid',
    )
  })
}

// -- 8. Stall note (AC7) --------------------------------------------------------------------------

for (const [language, copy] of [
  [
    'en',
    {
      headline: 'Stalled Swarm: no Member working',
      sentence: 'The remaining work is still queued: no Member has started it.',
      pill: /idle 15 min \/ threshold 10 min/,
      overviewTab: 'Overview',
    },
  ],
  [
    'pt-BR',
    {
      headline: 'Swarm parado: nenhum Membro trabalhando',
      sentence: 'O trabalho restante continua na fila: nenhum Membro o começou.',
      pill: /sem atividade 15 min \/ limite 10 min/,
      overviewTab: 'Visão geral',
    },
  ],
]) {
  test(`${language}: Stall note appears/clears with verdict, keeps alert role and amber tint, cites no post, and pill opens Board at headSeq`, async () => {
    const { env, pane } = await openOverview(
      {
        plan: { goal: 'Keep shipping' },
        members: [
          member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'stopped' }),
          member('impl-1', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
          member('verifier', { role: 'verifier', status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
        ],
        posts: [
          { author: 'coordinator', text: 'Kickoff' },
          { author: 'impl-1', text: 'First pass' },
          { author: 'verifier', text: 'Latest board message' },
        ],
      },
      { language },
    )

    assert.equal(absent(pane, '[data-overview-section="stall"]'), true)
    assert.equal(absent(pane, '[data-stall-banner]'), true)

    env.backend.setStall('sw1', { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600 })
    await env.tick()

    const stallSec = section(pane, 'stall')
    const banner = pane.querySelector('[data-stall-banner]')
    assert.equal(stallSec !== null && banner !== null, true)
    assert.equal(stallSec === banner || stallSec.contains(banner), true)
    assert.equal(banner.getAttribute('role'), 'alert')

    const tint = banner.querySelector('[data-stall-tint]')
    assert.equal(tint !== null, true)
    assert.equal(tint.style.background, ATTENTION)
    assert.equal(Number(tint.style.opacity) > 0 && Number(tint.style.opacity) < 0.3, true)

    const bannerText = textOf(banner)
    assert.equal(bannerText.includes(copy.headline), true, `headline "${copy.headline}" in "${bannerText}"`)
    assert.equal(bannerText.includes(copy.sentence), true, `sentence in "${bannerText}"`)
    assert.equal(bannerText.includes('no_activity'), false, 'raw reason code hidden from prose')
    assert.equal(
      absent(banner, '[title="no_activity"], [data-tip="no_activity"]'),
      true,
      'raw reason code never shown as title or data-tip',
    )

    // Stall is derived by projection, so it cites no post author or post number.
    assert.doesNotMatch(bannerText, /@(coordinator|impl-1|verifier)|#[123]\b/)

    const pill = banner.querySelector('[data-stall-pill]')
    assert.equal(pill !== null, true)
    assert.match(textOf(pill), copy.pill)

    // Clicking the pill opens the Board tab focused on the latest post (headSeq = 3).
    await click(pill)
    assert.equal(pane.querySelector('[data-tab="board"]').getAttribute('aria-selected'), 'true')
    const latestPost = pane.querySelector('[data-seq="3"]')
    assert.equal(latestPost !== null, true)
    assert.equal(latestPost.getAttribute('data-focused'), 'true')

    // Returning to Overview and clearing the stall removes the note.
    await click(button(pane, copy.overviewTab))
    env.backend.setStall('sw1', { stalled: false, reason: null, idle_seconds: 0 })
    await env.tick()
    assert.equal(absent(pane, '[data-overview-section="stall"]'), true)
    assert.equal(absent(pane, '[data-stall-banner]'), true)
  })
}

test('Stall note falls back to the unknown sentence for an unrecognized reason code and pill with no posts stays safely on Overview', async () => {
  const { pane } = await openOverview({
    plan: { goal: 'No posts yet' },
    members: [member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'stopped' })],
    posts: [],
    stall: { stalled: true, reason: 'custom_stall_reason', idle_seconds: 900, threshold_seconds: 600 },
  })

  const banner = pane.querySelector('[data-stall-banner]')
  assert.equal(banner !== null, true)
  assert.equal(textOf(banner).includes('custom_stall_reason'), false)
  assert.equal(textOf(banner).includes('The cause is unknown.'), true)

  const pill = banner.querySelector('[data-stall-pill]')
  assert.equal(pill !== null, true)
  assert.match(textOf(pill), /idle 15 min \/ threshold 10 min/)
  await click(pill)
  assert.equal(pane.querySelector('[data-tab="overview"]').getAttribute('aria-selected'), 'true')
})

// -- 9. Prominence of needs_attention & rule tooltips (AC9) ---------------------------------------

test('needs_attention uses loud attention styling across Progress and Plan threads while other statuses stay quiet, with rule tooltips via [data-tip]', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Attention prominence',
      threads: [
        {
          title: 'Urgent thread',
          tasks: [
            { title: 'Blocked task', owner: 'm-attn' },
            { title: 'Running task', owner: 'm-work' },
            { title: 'Review task', owner: 'm-rev' },
            { title: 'Done task', owner: 'm-done' },
            { title: 'Stopped task', owner: 'm-idle' },
          ],
        },
        {
          title: 'Quiet moving thread',
          tasks: [{ title: 'Steady work', owner: 'm-work' }],
        },
        {
          title: 'Quiet done thread',
          tasks: [{ title: 'Finished work', owner: 'm-done' }],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('m-attn', { status: 'needs_attention', run_state: 'stopped', rule: 'stopped_with_unread_mentions' }),
      member('m-work', { status: 'working', run_state: 'running', rule: 'run_state == running' }),
      member('m-rev', { status: 'review', run_state: 'stopped', rule: 'awaiting_review' }),
      member('m-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
      member('m-idle', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
    ],
  })

  // Progress counters: only needs_attention is loud.
  const counters = pane.querySelector('[data-overview-counters]')
  assert.equal(counters !== null, true)
  const loudCounter = findLoud(counters)
  assertLoudStyle(loudCounter, 'needs_attention counter')
  assert.match(textOf(loudCounter), /1 needs attention/)
  assert.equal(textOf(loudCounter).includes('in review'), false)
  assert.equal(textOf(loudCounter).includes('stopped'), false)

  // Progress disclosure: only needs_attention badge is loud, rules exposed via [data-tip].
  const progressSec = section(pane, 'progress')
  await click(progressSec.querySelector('button[aria-expanded]'))
  const discAttn = boxWith(progressSec, 'Blocked task', '@m-attn')
  const discIdle = boxWith(progressSec, 'Stopped task', '@m-idle')
  assertLoudStyle(findLoud(discAttn), 'disclosure needs_attention badge')
  assert.equal(findLoud(discIdle) === null, true, 'stopped badge is not loud')
  assert.equal(tipsIn(discAttn).includes('Rule: The Member is stopped and has unread mentions · Run: stopped'), true)
  assert.equal(tipsIn(discIdle).includes('Rule: The last Run stopped and the latest post is not a [done] report · Run: stopped'), true)

  // Thread state chips: needs_attention uses the neutral cue (no attention fill, attention outline).
  const attnThreadState = pane.querySelector('[data-thread-state="needs_attention"]')
  assert.equal(attnThreadState !== null, true, 'needs_attention thread state present')
  assert.equal(findLoud(attnThreadState) === null, true, 'needs_attention thread state has no attention fill')
  assert.equal(
    attnThreadState.style.border.includes(ATTENTION) || attnThreadState.style.borderColor === ATTENTION,
    true,
    'needs_attention thread state has attention outline',
  )
  assert.equal(findLoud(pane.querySelector('[data-thread-state="moving"]')) === null, true)
  assert.equal(findLoud(pane.querySelector('[data-thread-state="done"]')) === null, true)

  // Expanded urgent thread: only Blocked task is loud; every owned task keeps its rule in [data-tip].
  const urgentCard = pane.querySelector('[data-thread-card="thread-0"]')
  assert.equal(urgentCard.querySelector('button[aria-expanded]').getAttribute('aria-expanded'), 'true')
  const threadAttn = boxWith(urgentCard, 'Blocked task', '@m-attn')
  assertLoudStyle(findLoud(threadAttn), 'expanded thread needs_attention badge')
  assert.equal(tipsIn(threadAttn).includes('Rule: The Member is stopped and has unread mentions · Run: stopped'), true)

  for (const [title, owner, tip] of [
    ['Running task', '@m-work', 'Rule: run_state == running · Run: running'],
    ['Review task', '@m-rev', 'Rule: awaiting_review · Run: stopped'],
    ['Done task', '@m-done', 'Rule: The latest post reports completion · Run: stopped'],
    ['Stopped task', '@m-idle', 'Rule: The last Run stopped and the latest post is not a [done] report · Run: stopped'],
  ]) {
    const row = boxWith(urgentCard, title, owner)
    assert.equal(row !== null, true, `expanded thread contains ${title}`)
    assert.equal(findLoud(row) === null, true, `${title} is quieter than needs_attention`)
    assert.equal(tipsIn(row).includes(tip), true, `${title} carries rule tooltip`)
  }
})

// -- 10. Audit regressions (Radix Tip child, mixed-thread tooltip owner, 360 px task row wrap) ----

test('working and done task tooltips wrap a native focusable span without aria-hidden containing the SVG glyph', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Tooltip trigger integrity',
      threads: [
        {
          title: 'Core',
          tasks: [
            { title: 'Active task', owner: 'impl-1' },
            { title: 'Done task', owner: 'impl-2' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', run_state: 'running', rule: 'run_state == running' }),
      member('impl-2', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1, last_post_preview: '[done] Done task' }),
    ],
    posts: [{ author: 'impl-2', text: '[done] Done task' }],
  })

  // Working task in Running: [data-tip] wraps a native focusable <span> without aria-hidden containing an aria-hidden <svg>.
  const runningRow = pane.querySelector('[data-running-row]')
  const workTip = runningRow?.querySelector('[data-tip="Rule: run_state == running · Run: running"]') ?? null
  assert.equal(workTip !== null, true, 'working task has rule tooltip')
  const workTrigger = workTip.firstElementChild
  assert.equal(workTrigger !== null, true, 'working tooltip has immediate child')
  assert.equal(workTrigger.tagName, 'SPAN')
  assert.equal(workTrigger.getAttribute('tabindex'), '0', 'working tooltip trigger is focusable')
  assert.equal(workTrigger.getAttribute('aria-hidden'), null, 'working tooltip trigger is not aria-hidden')
  const workSvg = workTrigger.firstElementChild
  assert.equal(workSvg !== null && workSvg.tagName.toLowerCase() === 'svg', true, 'working trigger contains svg')
  assert.equal(workSvg.getAttribute('aria-hidden'), 'true', 'svg glyph itself is decorative')

  // Done task in Progress disclosure: same native trigger contract.
  const progressSec = section(pane, 'progress')
  await click(progressSec.querySelector('button[aria-expanded]'))
  const doneTip = progressSec.querySelector('[data-tip="Rule: The latest post reports completion · Run: stopped"]')
  assert.equal(doneTip !== null, true, 'done task has rule tooltip')
  const doneTrigger = doneTip.firstElementChild
  assert.equal(doneTrigger !== null, true, 'done tooltip has immediate child')
  assert.equal(doneTrigger.tagName, 'SPAN')
  assert.equal(doneTrigger.getAttribute('tabindex'), '0', 'done tooltip trigger is focusable')
  assert.equal(doneTrigger.getAttribute('aria-hidden'), null, 'done tooltip trigger is not aria-hidden')
  const doneSvg = doneTrigger.firstElementChild
  assert.equal(doneSvg !== null && doneSvg.tagName.toLowerCase() === 'svg', true, 'done trigger contains svg')
  assert.equal(doneSvg.getAttribute('aria-hidden'), 'true', 'done svg glyph is decorative')
})

test('thread state tooltip picks the driving queued/done owner and omits member tooltip when only unowned tasks make a thread Not started', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Mixed thread state tooltips',
      threads: [
        {
          title: 'Done plus owned queued',
          tasks: [
            { title: 'Already finished', owner: 'alpha' },
            { title: 'Waiting to start', owner: 'waiting' },
          ],
        },
        {
          title: 'Done plus unowned queued',
          tasks: [
            { title: 'Finished part', owner: 'alpha' },
            { title: 'Unassigned follow-up' },
          ],
        },
        {
          title: 'All finished',
          tasks: [
            { title: 'Part one', owner: 'alpha' },
            { title: 'Part two', owner: 'beta' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('alpha', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1, last_post_preview: '[done] Part one' }),
      member('beta', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
      member('waiting', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    ],
    posts: [{ author: 'alpha', text: '[done] Part one' }],
  })

  // Thread 0 (done + owned queued -> Not started): tooltip must cite the queued worker's rule, never alpha's done rule.
  const state0 = pane.querySelector('[data-thread-card="thread-0"] [data-thread-state="queued"]')
  assert.equal(state0 !== null, true)
  const tip0 = state0.closest('[data-tip]')?.getAttribute('data-tip') ?? null
  assert.equal(tip0, 'Rule: Waiting for the Member to start · Run: planned')

  // Thread 1 (done + unowned -> Not started): no member drives the Not started state, so no member rule tooltip.
  const state1 = pane.querySelector('[data-thread-card="thread-1"] [data-thread-state="queued"]')
  assert.equal(state1 !== null, true)
  assert.equal(state1.closest('[data-tip]') === null, true, 'unowned-queued thread carries no misleading done tooltip')

  // Thread 2 (all done -> Done): tooltip cites the done worker's rule.
  const state2 = pane.querySelector('[data-thread-card="thread-2"] [data-thread-state="done"]')
  assert.equal(state2 !== null, true)
  const tip2 = state2.closest('[data-tip]')?.getAttribute('data-tip') ?? null
  assert.equal(tip2, 'Rule: The latest post reports completion · Run: stopped')
})

test('expanded thread task row wraps title/badges with bounded owner chip so 24-char handles + pt-BR attention never overflow at 360 px', async () => {
  const longName = 'worker-with-a-very-long1'
  const { pane } = await openOverview(
    {
      plan: {
        goal: 'Overflow safety at 360 px',
        threads: [
          {
            title: 'Escrita concorrente',
            tasks: [
              { title: 'Desbloquear fila de escrita', owner: longName },
              { title: 'Executar validacao', owner: 'impl-1' },
            ],
          },
        ],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member(longName, { status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
        member('impl-1', { status: 'working', run_state: 'running', last_post_preview: 'Validando' }),
      ],
    },
    { language: 'pt-BR' },
  )

  const card = pane.querySelector('[data-thread-card="thread-0"]')
  assert.equal(card.querySelector('button[aria-expanded]').getAttribute('aria-expanded'), 'true')
  const row = boxWith(card, 'Desbloquear fila de escrita', `@${longName}`)
  assert.equal(row !== null, true)
  assert.equal(row.style.gridTemplateColumns, '0.875rem minmax(0, 1fr)', '2-column grid lets header row wrap cleanly')

  const chip = row.querySelector(`[data-owner-chip="${longName}"]`)
  assert.equal(chip !== null, true)
  assert.equal(chip.style.maxWidth, '7rem', 'owner chip width bounded at 7rem')

  const end = chip.parentElement
  assert.equal(end.style.flexWrap, 'wrap', 'trailing pill/chip cluster wraps')
  assert.equal(end.style.maxWidth, '100%')

  const head = end.parentElement
  assert.equal(head.style.flexWrap, 'wrap', 'task header wraps title and trailing cluster')
  assert.equal(head.style.minWidth === '0' || head.style.minWidth === '0px', true)

  // Preview in Running row sits in column 2 of the 2-column grid.
  const runRow = pane.querySelector('[data-running-row]')
  assert.equal(runRow !== null, true)
  assert.equal(runRow.style.gridTemplateColumns, '0.875rem minmax(0, 1fr)')
  const preview = boxWith(runRow, 'Validando')
  assert.equal(preview !== null, true)
  assert.equal(preview.style.gridColumn, '2')
})

// -- 10. Fix round 1 regressions ------------------------------------------------------------------

for (const [language, copy] of [
  ['en', { notStarted: 'Not started', queued: 'Queued' }],
  ['pt-BR', { notStarted: 'Não iniciado', queued: 'Na fila' }],
]) {
  test(`${language}: a structured thread with zero tasks shows state word, 0/0 and an empty bar, while an old-shape Plan stays titles only`, async () => {
    const { pane } = await openOverview(
      {
        plan: {
          goal: { title: 'Staged rollout' },
          threads: [
            { title: 'Checkout form', tasks: [{ title: 'Rewrite form', owner: 'impl-1' }] },
            { title: 'Launch checks', goal: 'Run final checklist', tasks: [] },
            { title: 'Post-launch', tasks: [] },
            { title: 'Telemetry', goal: 'Capture rollout errors' },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'Working on form' }),
        ],
        posts: [{ author: 'impl-1', text: 'Working on form' }],
      },
      { language },
    )

    for (const [id, goal] of [
      ['thread-1', 'Run final checklist'],
      ['thread-2', null],
      ['thread-3', 'Capture rollout errors'],
    ]) {
      const card = pane.querySelector(`[data-thread-card="${id}"]`)
      assert.equal(card !== null, true, `${id} renders`)
      const stateEl = card.querySelector('[data-thread-state="queued"]')
      assert.equal(stateEl !== null, true, `${id} shows queued state word`)
      assert.equal(textOf(stateEl), copy.notStarted)
      assert.equal(textOf(card).includes('0/0'), true, `${id} shows 0/0`)
      const bar = card.querySelector('[data-thread-bar]')
      assert.equal(bar !== null, true, `${id} renders an empty bar`)
      assert.equal(bar.getAttribute('data-bar-mode'), 'empty')
      assert.equal(bar.style.width, '1.625rem')
      assert.equal(bar.querySelectorAll('[data-bar-segment]').length, 0)
      if (goal) assert.equal(textOf(card).includes(goal), true)
    }

    await cleanup()

    // Old-shape array Plan and object-map threads stay titles only (no state word, no 0/0, no bar).
    for (const oldPlan of [
      { goal: 'Old array plan', threads: ['storage', { title: 'redaction' }], tasks: { 'impl-1': 'WAL' } },
      { goal: 'Old map plan', threads: { api: 'API layer' }, tasks: { 'impl-1': 'Routes' } },
    ]) {
      const old = await openOverview(
        {
          plan: oldPlan,
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'Working on task' })],
          posts: [{ author: 'impl-1', text: 'Working on task' }],
        },
        { language },
      )
      const cards = [...old.pane.querySelectorAll('[data-thread-card]')]
      assert.equal(cards.length > 0, true)
      for (const card of cards) {
        assert.equal(absent(card, '[data-thread-state]'), true)
        assert.equal(absent(card, '[data-thread-bar]'), true)
        assert.equal(textOf(card).includes('0/0'), false)
        assert.equal(textOf(card).includes(copy.queued), false)
        assert.equal(textOf(card).includes(copy.notStarted), false)
      }
      await cleanup()
    }
  })
}

test('segmented bar keeps its 1.625rem width for 1, 8, 14 and 40 tasks without overflow and gives every present state a non-zero share', async () => {
  const makeTasks = (counts) => {
    const out = []
    for (const [owner, count] of counts) {
      for (let i = 0; i < count; i += 1) out.push({ title: `${owner}-${i + 1}`, owner })
    }
    return out
  }

  const { pane } = await openOverview({
    plan: {
      goal: 'Scale segmented bars',
      threads: [
        { title: 'One task', tasks: makeTasks([['m-done', 1]]) },
        {
          title: 'Eight tasks',
          tasks: makeTasks([
            ['m-done', 2],
            ['m-work', 2],
            ['m-rev', 1],
            ['m-attn', 1],
            ['m-idle', 1],
            ['m-wait', 1],
          ]),
        },
        {
          title: 'Fourteen tasks',
          tasks: makeTasks([
            ['m-done', 3],
            ['m-work', 4],
            ['m-rev', 2],
            ['m-attn', 1],
            ['m-idle', 2],
            ['m-wait', 2],
          ]),
        },
        {
          title: 'Forty tasks',
          tasks: makeTasks([
            ['m-done', 1],
            ['m-work', 1],
            ['m-rev', 1],
            ['m-attn', 1],
            ['m-wait', 36],
          ]),
        },
        {
          title: 'Fourteen two states',
          tasks: makeTasks([
            ['m-done', 10],
            ['m-wait', 4],
          ]),
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('m-done', { status: 'done', run_state: 'stopped' }),
      member('m-work', { status: 'working', run_state: 'running' }),
      member('m-rev', { status: 'review', run_state: 'stopped' }),
      member('m-attn', { status: 'needs_attention', run_state: 'stopped' }),
      member('m-idle', { status: 'idle', run_state: 'stopped' }),
      member('m-wait', { status: 'queued', run_state: 'planned' }),
    ],
  })

  // 1 task: single per-task segment.
  const bar1 = pane.querySelector('[data-thread-card="thread-0"] [data-thread-bar]')
  assert.equal(bar1 !== null, true)
  assert.equal(bar1.style.width, '1.625rem')
  assert.equal(bar1.style.overflow, 'hidden')
  assert.equal(bar1.getAttribute('data-bar-mode'), 'segments')
  assert.equal(bar1.querySelectorAll('[data-bar-segment]').length, 1)

  // 8 tasks: stays per-task (8 readable segments inside 26px with 2px gaps: 14px gaps + 12px colour).
  const bar8 = pane.querySelector('[data-thread-card="thread-1"] [data-thread-bar]')
  assert.equal(bar8 !== null, true)
  assert.equal(bar8.style.width, '1.625rem')
  assert.equal(bar8.style.overflow, 'hidden')
  assert.equal(bar8.getAttribute('data-bar-mode'), 'segments')
  const segs8 = [...bar8.querySelectorAll('[data-bar-segment]')]
  assert.equal(segs8.length, 8)
  assert.equal(segs8.every((seg) => seg.style.flexGrow === '1'), true)

  // 14 tasks: collapses to <=4 runs by state (done=3, working=4, attention=3, rest=4) inside 1.625rem.
  const bar14 = pane.querySelector('[data-thread-card="thread-2"] [data-thread-bar]')
  assert.equal(bar14 !== null, true)
  assert.equal(bar14.style.width, '1.625rem')
  assert.equal(bar14.style.overflow, 'hidden')
  assert.equal(bar14.getAttribute('data-bar-mode'), 'runs')
  const segs14 = [...bar14.querySelectorAll('[data-bar-segment]')]
  assert.deepEqual(
    segs14.map((seg) => [seg.getAttribute('data-bar-segment'), seg.getAttribute('data-bar-count'), seg.style.flexGrow]),
    [
      ['done', '3', '3'],
      ['working', '4', '4'],
      ['attention', '3', '3'],
      ['rest', '4', '4'],
    ],
  )
  assert.equal(segs14.every((seg) => parseFloat(seg.style.minWidth) >= 2), true, 'every state run keeps a visible minWidth')

  // 40 tasks: collapses to 4 runs (done=1, working=1, attention=2, rest=36); even 1/40 keeps minWidth >= 2px.
  const bar40 = pane.querySelector('[data-thread-card="thread-3"] [data-thread-bar]')
  assert.equal(bar40 !== null, true)
  assert.equal(bar40.style.width, '1.625rem')
  assert.equal(bar40.style.overflow, 'hidden')
  assert.equal(bar40.getAttribute('data-bar-mode'), 'runs')
  const segs40 = [...bar40.querySelectorAll('[data-bar-segment]')]
  assert.deepEqual(
    segs40.map((seg) => [seg.getAttribute('data-bar-segment'), seg.getAttribute('data-bar-count'), seg.style.flexGrow]),
    [
      ['done', '1', '1'],
      ['working', '1', '1'],
      ['attention', '2', '2'],
      ['rest', '36', '36'],
    ],
  )
  assert.equal(segs40.every((seg) => parseFloat(seg.style.minWidth) >= 2), true, '1-of-40 run keeps non-zero minWidth')
  const gapPx40 = parseFloat(bar40.style.gap || '0')
  const minSum40 = segs40.reduce((sum, seg) => sum + parseFloat(seg.style.minWidth || '0'), 0)
  assert.equal(minSum40 + gapPx40 * (segs40.length - 1) <= 26, true, 'runs + gaps fit strictly inside 26px bar')

  // 14 tasks with only 2 states present renders only those 2 runs.
  const barTwo = pane.querySelector('[data-thread-card="thread-4"] [data-thread-bar]')
  assert.equal(barTwo !== null, true)
  assert.equal(barTwo.getAttribute('data-bar-mode'), 'runs')
  assert.deepEqual(
    [...barTwo.querySelectorAll('[data-bar-segment]')].map((seg) => [seg.getAttribute('data-bar-segment'), seg.getAttribute('data-bar-count')]),
    [
      ['done', '10'],
      ['rest', '4'],
    ],
  )
})

for (const [language, copy] of [
  [
    'en',
    {
      oneUnread: 'unread mention',
      manyUnread: 'unread mentions',
      attnWord: 'Needs attention',
      leadWorkTip: 'Rule: run_state == running · Run: running',
      leadAttnTip: 'Rule: The last Run ended with unread mentions · Run: stopped',
      workTip: 'Rule: run_state == running · Run: running',
      attnTip: 'Rule: The last Run ended with unread mentions · Run: stopped',
      idleTip: 'Rule: The last Run stopped and the latest post is not a [done] report · Run: stopped',
    },
  ],
  [
    'pt-BR',
    {
      oneUnread: 'menção não lida',
      manyUnread: 'menções não lidas',
      attnWord: 'Precisa de atenção',
      leadWorkTip: 'Regra: run_state == running · Execução: em execução',
      leadAttnTip: 'Regra: A última execução terminou com menções não lidas · Execução: parado',
      workTip: 'Regra: run_state == running · Execução: em execução',
      attnTip: 'Regra: A última execução terminou com menções não lidas · Execução: parado',
      idleTip: 'Regra: A última execução parou e a publicação mais recente não é um relatório [done] · Execução: parado',
    },
  ],
]) {
  test(`${language}: Lead card shows unread Mentions (1 and 2) and rule tooltip; worker tiles carry member.tip tooltips and mark needs_attention beyond colour even while another worker is selected`, async () => {
    const { pane } = await openOverview(
      {
        plan: {
          goal: 'Team cues',
          threads: [
            {
              title: 'Core',
              tasks: [
                { title: 'Active task', owner: 'impl-1' },
                { title: 'Blocked task', owner: 'verifier' },
                { title: 'Paused task', owner: 'paused' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            status: 'working',
            run_state: 'running',
            rule: 'run_state == running',
            unread_mentions: 1,
            last_post_preview: 'Reviewing wave 1',
          }),
          member('impl-1', { status: 'working', run_state: 'running', rule: 'run_state == running', last_post_preview: 'Building' }),
          member('verifier', { role: 'verifier', status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread' }),
          member('paused', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
        ],
      },
      { language },
    )

    // Lead with 1 unread mention + member.tip tooltip on a native focusable span.
    const leadCard = pane.querySelector('[data-team-lead]')
    assert.equal(leadCard !== null, true)
    assertPhrase(textOf(leadCard), 1, copy.oneUnread)
    const leadTip = leadCard.querySelector('[data-tip]')
    assert.equal(leadTip !== null, true, 'Lead card carries a rule tooltip')
    assert.equal(leadTip.getAttribute('data-tip'), copy.leadWorkTip)
    assert.equal(leadTip.firstElementChild?.tagName, 'SPAN')
    assert.equal(leadTip.firstElementChild?.getAttribute('tabindex'), '0')

    // Every worker tile carries its member.tip rule tooltip.
    const tileTip = (name) => {
      const tile = pane.querySelector(`[data-team-tile="${name}"]`)
      return tile?.closest('[data-tip]')?.getAttribute('data-tip') ?? tile?.querySelector('[data-tip]')?.getAttribute('data-tip') ?? null
    }
    assert.equal(tileTip('impl-1'), `Worker 1 · @impl-1 · ${copy.workTip} · Building`)
    assert.equal(tileTip('verifier'), `Verifier · @verifier · ${copy.attnTip}`)
    assert.equal(tileTip('paused'), `Worker 2 · @paused · ${copy.idleTip}`)

    // Select another worker (impl-1) so verifier disappears from Running, Progress, and Plan threads.
    await click(pane.querySelector('[data-team-tile="impl-1"]'))
    assert.equal(pane.querySelector('[data-team-tile="impl-1"]').getAttribute('aria-pressed'), 'true')

    // Verifier's Team tile STILL marks needs_attention by shape (!) AND catalog word, not colour alone.
    const verifierTile = pane.querySelector('[data-team-tile="verifier"]')
    assert.equal(verifierTile !== null, true)
    assert.equal(verifierTile.getAttribute('aria-pressed'), 'false')
    const attnBadge = verifierTile.querySelector('[data-status="needs_attention"]')
    assert.equal(attnBadge !== null, true, 'verifier tile shows catalog Needs attention word while another worker is selected')
    assert.equal(textOf(attnBadge), copy.attnWord)
    assertLoudStyle(attnBadge, `${language} verifier tile needs_attention word`)
    const nonDotMark = [...verifierTile.querySelectorAll('[data-needs-you]')].find(
      (el) => textOf(el) === '!' && el.style.borderRadius !== '50%',
    )
    assert.equal(nonDotMark !== undefined, true, 'verifier tile shows non-circle ! attention mark')
    assert.equal(findLoud(pane.querySelector('[data-team-tile="impl-1"]')) === null, true)
    assert.equal(findLoud(pane.querySelector('[data-team-tile="paused"]')) === null, true)

    await cleanup()

    // Lead with 2 unread Mentions (plural) and rule tooltip; its own needs_attention is not loud on the card.
    const pluralLead = await openOverview(
      {
        plan: { goal: 'Lead plural unread' },
        members: [
          member('coordinator', {
            role: 'coordinator',
            status: 'needs_attention',
            run_state: 'stopped',
            rule: 'ended_with_unread',
            unread_mentions: 2,
          }),
          member('impl-1', { status: 'working', run_state: 'running', rule: 'run_state == running' }),
        ],
      },
      { language },
    )
    const lead2 = pluralLead.pane.querySelector('[data-team-lead]')
    assert.equal(lead2 !== null, true)
    assertPhrase(textOf(lead2), 2, copy.manyUnread)
    assert.equal(lead2.querySelector('[data-tip]')?.getAttribute('data-tip') ?? null, copy.leadAttnTip)
    assert.equal(findLoud(lead2) === null, true, `${language}: the unread count alone is not loud`)
  })
}

// -- 11. Fix round 2 regressions ------------------------------------------------------------------

test('mixed Plan with dropped untitled thread renders old-shape threads title-only and structured empty threads with Not started, 0/0 and empty bar', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: { title: 'Mixed Plan shapes' },
      threads: [
        { tasks: [] },
        'storage',
        { title: 'redaction' },
        { title: 'Launch checks', tasks: [] },
        { title: 'Telemetry', goal: 'Soon' },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: 'Working on rollout' }),
    ],
    posts: [{ author: 'impl-1', text: 'Working on rollout' }],
  })

  const cards = [...pane.querySelectorAll('[data-thread-card]')]
  assert.equal(cards.length, 4, 'dropped untitled empty thread is omitted; 4 threads render')

  for (const [id, title] of [
    ['thread-0', 'storage'],
    ['thread-1', 'redaction'],
  ]) {
    const card = pane.querySelector(`[data-thread-card="${id}"]`)
    assert.equal(card !== null, true, `${id} renders`)
    assert.equal(textOf(card), title, `${id} renders title only`)
    assert.equal(absent(card, '[data-thread-state]'), true, `${id} has no thread state`)
    assert.equal(absent(card, '[data-thread-bar]'), true, `${id} has no thread bar`)
    assert.equal(textOf(card).includes('0/0'), false, `${id} has no 0/0 counter`)
    assert.equal(textOf(card).includes('Queued'), false, `${id} has no Queued word`)
    assert.equal(textOf(card).includes('Not started'), false, `${id} has no Not started word`)
  }

  for (const [id, title, goal] of [
    ['thread-2', 'Launch checks', null],
    ['thread-3', 'Telemetry', 'Soon'],
  ]) {
    const card = pane.querySelector(`[data-thread-card="${id}"]`)
    assert.equal(card !== null, true, `${id} renders`)
    assert.equal(textOf(card).includes(title), true, `${id} shows title`)
    const stateEl = card.querySelector('[data-thread-state="queued"]')
    assert.equal(stateEl !== null, true, `${id} shows queued state`)
    assert.equal(textOf(stateEl), 'Not started')
    assert.equal(textOf(card).includes('0/0'), true, `${id} shows 0/0`)
    const bar = card.querySelector('[data-thread-bar]')
    assert.equal(bar !== null, true, `${id} renders a thread bar`)
    assert.equal(bar.getAttribute('data-bar-mode'), 'empty')
    assert.equal(bar.querySelectorAll('[data-bar-segment]').length, 0)
    if (goal) assert.equal(textOf(card).includes(goal), true, `${id} shows goal`)
  }
})

// -- 12. Clean one-line previews across Running, Lead, and Thread Now -----------------------------

test('Overview Running rows, Lead line, and Thread Now line show full cleaned previews (cut at 120 chars) with raw hover title and working #seq links', async () => {
  const runningRaw = '@coordinator [done] **Fixed** `src/core/queue/drain.ts` retry race (#1)'
  const doneRaw = '[checkpoint] ## Shipped /root/a/b/schema.sql'
  const leadRaw = '@all [checkpoint] Updated ./desktop/plugin.js for v1.2. Next wave starts after review.'
  const threadRaw = '@coordinator [stall] Checking /root/projects/app/tests/parser.test.mjs #2'

  const { pane } = await openOverview({
    plan: {
      goal: 'Clean Overview previews',
      threads: [
        {
          title: 'Queue',
          tasks: [
            { title: 'Drain queue safely', owner: 'impl-1' },
            { title: 'Audit parser tests', owner: 'verifier' },
            { title: 'Migrate schema', owner: 'scout' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 3, last_post_preview: leadRaw }),
      member('scout', { status: 'done', run_state: 'stopped', last_post_seq: 1, last_post_preview: doneRaw }),
      member('impl-1', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: runningRaw }),
      member('verifier', {
        role: 'verifier',
        status: 'review',
        run_state: 'stopped',
        rule: 'ready_for_review',
        last_post_seq: 4,
        last_post_preview: threadRaw,
      }),
    ],
    posts: [
      { author: 'scout', text: doneRaw },
      { author: 'impl-1', text: runningRaw },
      { author: 'coordinator', text: leadRaw },
      { author: 'verifier', text: threadRaw },
    ],
  })

  // 1. Running task rows show cleaned text and keep raw preview in title.
  const runningRows = [...pane.querySelectorAll('[data-running-row]')]
  const implRow = runningRows.find((r) => textOf(r).includes('Drain queue safely')) ?? null
  assert.equal(implRow !== null, true, 'Running row for impl-1')
  const implPreview = [...implRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Drain queue safely') ?? null
  assert.equal(implPreview !== null, true, 'Running preview span for impl-1')
  assert.equal(textOf(implPreview), '**Fixed** src/core/queue/drain.ts retry race (#1)')
  assert.equal(implPreview.getAttribute('title'), runningRaw)

  // Progress disclosure TaskRow (showPreview: true) also cleans its preview and keeps raw title.
  const progressSec = section(pane, 'progress')
  await click(progressSec.querySelector('button[aria-expanded]'))
  const doneRow = boxWith(progressSec, 'Migrate schema', '@scout')?.parentElement ?? null
  assert.equal(doneRow !== null, true, 'Progress disclosure row for scout')
  const donePreview = [...doneRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Migrate schema') ?? null
  assert.equal(donePreview !== null, true, 'Progress disclosure preview span for scout')
  assert.equal(textOf(donePreview), 'Shipped /root/a/b/schema.sql')
  assert.equal(donePreview.getAttribute('title'), doneRaw)

  // 2. Lead's line in Team shows the full cleaned preview (first-clause rule removed; cut at 120 chars) with raw title.
  const leadCard = pane.querySelector('[data-team-lead]')
  assert.equal(leadCard !== null, true, 'Lead card rendered')
  const leadPreview = leadCard.querySelector('span[title]')
  assert.equal(leadPreview !== null, true, 'Lead preview span')
  assert.equal(
    textOf(leadPreview),
    'Updated ./desktop/plugin.js for v1.2. Next wave starts after review.',
    'Lead uses full cleaned preview cut at 120 chars (first-clause rule removed)',
  )
  assert.equal(leadPreview.getAttribute('title'), leadRaw)

  // 3. Thread's Now line shows cleaned newest preview (keeping [stall] and #2) with raw title.
  const threadCard = pane.querySelector('[data-thread-card="thread-0"]')
  assert.equal(threadCard !== null, true, 'thread-0 card rendered')
  const nowEl = [...threadCard.querySelectorAll('span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
  assert.equal(nowEl !== null, true, 'Thread Now preview span')
  assert.equal(textOf(nowEl), 'Now [stall] Checking /root/projects/app/tests/parser.test.mjs #2')
  assert.equal(nowEl.getAttribute('title'), threadRaw)

  // #seq links in all three places still jump to the original post on the Board.
  for (const [label, sel, seq] of [
    ['Running task #2', '[data-overview-section="running"] [data-preview-seq="2"]', '2'],
    ['Thread Now #4', '[data-thread-card="thread-0"] [data-preview-seq="4"]', '4'],
    ['Lead #3', '[data-team-lead] [data-preview-seq="3"]', '3'],
  ]) {
    await click(pane.querySelector('[data-tab="overview"]'))
    const link = pane.querySelector(sel)
    assert.equal(link !== null, true, `${label} link exists`)
    await click(link)
    assert.equal(pane.querySelector('[data-tab="board"]').getAttribute('aria-selected'), 'true', `${label} opens Board`)
    assert.equal(pane.querySelector(`[data-seq="${seq}"]`)?.getAttribute('data-focused'), 'true', `${label} focuses post #${seq}`)
  }

  await cleanup()

  // Lead's line keeps full cleaned text past ; and em-dash (first-clause rule removed; cut at 120 chars).
  for (const [rawLead, expectedLead] of [
    ['@coordinator Dispatching wave 2; wave 3 waits on tests', 'Dispatching wave 2; wave 3 waits on tests'],
    ['@all Merging parser fix — waiting on CI before tag', 'Merging parser fix — waiting on CI before tag'],
  ]) {
    const leadView = await openOverview({
      plan: { goal: 'Lead full preview' },
      members: [member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: rawLead })],
      posts: [{ author: 'coordinator', text: rawLead }],
    })
    const previewEl = leadView.pane.querySelector('[data-team-lead] span[title]')
    assert.equal(previewEl !== null, true)
    assert.equal(
      textOf(previewEl),
      expectedLead,
      'Lead keeps full cleaned preview past punctuation (first-clause rule removed)',
    )
    assert.equal(previewEl.getAttribute('title'), rawLead)
    await cleanup()
  }
})

test('Overview cleans loaded full posts before clipping, adds ellipsis to unloaded 120-char cut prefixes, and does not mark exact 120-char loaded posts as cut', async () => {
  // Case A: loaded full posts > 120 raw chars clean before clipping across Running, Thread Now, and Lead.
  const workerFull = `@coordinator @verifier [done] \`src/deep/folder/worker.ts\` Finding past raw boundary ${'x'.repeat(38)} PAST_120_OK`
  const workerRawPrefix = Array.from(workerFull).slice(0, 120).join('')
  assert.equal(Array.from(workerRawPrefix).length, 120)
  assert.equal(workerRawPrefix.includes('PAST_120_OK'), false)

  const leadFull = `@coordinator @verifier [done] \`src/deep/folder/lead.ts\` Coordinating rollout ${'y'.repeat(46)} LEAD_TAIL. Second sentence hidden.`
  const leadRawPrefix = Array.from(leadFull).slice(0, 120).join('')
  assert.equal(Array.from(leadRawPrefix).length, 120)
  assert.equal(leadRawPrefix.includes('LEAD_TAIL'), false)

  {
    const { pane } = await openOverview({
      plan: {
        goal: 'Clean before clip',
        threads: [{ title: 'Worker thread', tasks: [{ title: 'Run worker', owner: 'impl-1' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 2, last_post_preview: leadRawPrefix }),
        member('impl-1', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: workerRawPrefix }),
      ],
      posts: [
        { author: 'impl-1', text: workerFull },
        { author: 'coordinator', text: leadFull },
      ],
    })

    const expectedWorker = `src/deep/folder/worker.ts Finding past raw boundary ${'x'.repeat(38)} PAST_120_OK`
    const runRow = pane.querySelector('[data-running-row]')
    const runPreview = [...runRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Run worker') ?? null
    assert.equal(runPreview !== null, true)
    assert.equal(textOf(runPreview), expectedWorker)
    assert.equal(textOf(runPreview).endsWith('…'), false)
    assert.equal(runPreview.getAttribute('title'), workerFull)

    const nowEl = [...pane.querySelectorAll('[data-thread-card="thread-0"] span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
    assert.equal(nowEl !== null, true)
    assert.equal(textOf(nowEl), `Now ${expectedWorker}`)
    assert.equal(nowEl.getAttribute('title'), workerFull)

    const leadPreview = pane.querySelector('[data-team-lead] span[title]')
    assert.equal(leadPreview !== null, true)
    assert.equal(
      textOf(leadPreview),
      `src/deep/folder/lead.ts Coordinating rollout ${'y'.repeat(46)} LEAD_TAIL. Second sentence h…`,
      'Lead cleans before clipping and uses full cleaned preview cut at 120 chars with ellipsis (first-clause rule removed)',
    )
    assert.equal(textOf(leadPreview).endsWith('…'), true, 'Lead cleaned preview >120 chars ends with cut ellipsis')
    assert.equal(leadPreview.getAttribute('title'), leadFull)
    await cleanup()
  }

  // Case B: unloaded 120-char cut prefix (#1 outside initial 200-post window) vs exact 120-char loaded post (#201).
  const rawCut = `@coordinator [done] /root/a/b/c.py Unloaded cut preview ${'u'.repeat(64)}`
  assert.equal(Array.from(rawCut).length, 120)
  const exact120 = `Exact overview post ${'e'.repeat(100)}`
  assert.equal(Array.from(exact120).length, 120)

  const posts = Array.from({ length: 201 }, (_, i) => {
    if (i === 0) return { author: 'w-unloaded', text: `${rawCut} EXTRA` }
    if (i === 200) return { author: 'w-exact', text: exact120 }
    return { author: 'coordinator', text: `post ${i + 1}` }
  })

  const { pane } = await openOverview({
    plan: {
      goal: 'Boundary 120 checks',
      threads: [
        { title: 'Unloaded thread', tasks: [{ title: 'Unloaded task', owner: 'w-unloaded' }] },
        { title: 'Exact thread', tasks: [{ title: 'Exact task', owner: 'w-exact' }] },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('w-unloaded', { status: 'working', last_post_seq: 1, last_post_preview: rawCut }),
      member('w-exact', { status: 'working', last_post_seq: 201, last_post_preview: exact120 }),
    ],
    posts,
  })

  const rows = [...pane.querySelectorAll('[data-running-row]')]
  const unloadedRow = rows.find((r) => textOf(r).includes('Unloaded task')) ?? null
  const exactRow = rows.find((r) => textOf(r).includes('Exact task')) ?? null
  assert.equal(unloadedRow !== null && exactRow !== null, true)

  const unloadedRunPreview = [...unloadedRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Unloaded task') ?? null
  assert.equal(unloadedRunPreview !== null, true)
  assert.equal(textOf(unloadedRunPreview), `/root/a/b/c.py Unloaded cut preview ${'u'.repeat(64)}…`)
  assert.equal(unloadedRunPreview.getAttribute('title'), rawCut)

  const unloadedNow = [...pane.querySelectorAll('[data-thread-card="thread-0"] span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
  assert.equal(unloadedNow !== null, true)
  assert.equal(textOf(unloadedNow), `Now /root/a/b/c.py Unloaded cut preview ${'u'.repeat(64)}…`)
  assert.equal(unloadedNow.getAttribute('title'), rawCut)

  const exactRunPreview = [...exactRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Exact task') ?? null
  assert.equal(exactRunPreview !== null, true)
  assert.equal(textOf(exactRunPreview), exact120)
  assert.equal(textOf(exactRunPreview).endsWith('…'), false)
  assert.equal(exactRunPreview.getAttribute('title'), exact120)

  const exactNow = [...pane.querySelectorAll('[data-thread-card="thread-1"] span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
  assert.equal(exactNow !== null, true)
  assert.equal(textOf(exactNow), `Now ${exact120}`)
  assert.equal(textOf(exactNow).endsWith('…'), false)
  assert.equal(exactNow.getAttribute('title'), exact120)
})

test('Overview Running and Thread Now keep long Windows, backticked local paths, and bracketed dynamic routes literal up to the 120-char cut, and show the full original post in hover title', async () => {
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

  const noFactFull = `@coordinator [done] Reconciled billing batch with full audit trail ${'z'.repeat(70)} END_FULL`
  assert.equal(Array.from(noFactFull).length > 120, true)

  const { pane } = await openOverview({
    plan: {
      goal: 'Ship path shortening across Overview',
      threads: [
        { title: 'Billing', tasks: [{ title: 'Fix billing', owner: 'impl-win' }] },
        { title: 'Portal', tasks: [{ title: 'Fix settings', owner: 'impl-route' }] },
        { title: 'Frontend', tasks: [{ title: 'Fix prefs', owner: 'impl-backtick' }] },
        { title: 'Audit', tasks: [{ title: 'Reconcile audit', owner: 'impl-nofact' }] },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-win', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: winPrefix }),
      member('impl-route', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: routePrefix }),
      member('impl-backtick', { status: 'working', run_state: 'running', last_post_seq: 3, last_post_preview: backtickPrefix }),
      member('impl-nofact', { status: 'working', run_state: 'running', last_post_seq: 4, last_post_preview: null }),
    ],
    posts: [
      { author: 'impl-win', text: winFull },
      { author: 'impl-route', text: routeFull },
      { author: 'impl-backtick', text: backtickFull },
      { author: 'impl-nofact', text: noFactFull },
    ],
  })

  const runningRows = [...pane.querySelectorAll('[data-running-row]')]
  for (const [taskTitle, threadId, expectedText, expectedTitle] of [
    [
      'Fix billing',
      'thread-0',
      'C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billin…',
      winFull,
    ],
    [
      'Fix settings',
      'thread-1',
      'apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/p…',
      routeFull,
    ],
    [
      'Fix prefs',
      'thread-2',
      '/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications…',
      backtickFull,
    ],
  ]) {
    const row = runningRows.find((r) => textOf(r).includes(taskTitle)) ?? null
    assert.equal(row !== null, true, `Running row for ${taskTitle}`)
    const previewEl = [...row.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== taskTitle) ?? null
    assert.equal(previewEl !== null, true, `Running preview span for ${taskTitle}`)
    assert.equal(textOf(previewEl), expectedText)
    assert.equal(previewEl.getAttribute('title'), expectedTitle)

    const nowEl = [...pane.querySelectorAll(`[data-thread-card="${threadId}"] span[title]`)].find((el) => el.querySelector('strong') !== null) ?? null
    assert.equal(nowEl !== null, true, `Thread Now span for ${threadId}`)
    assert.equal(textOf(nowEl), `Now ${expectedText}`)
    assert.equal(nowEl.getAttribute('title'), expectedTitle)
  }

  const noFactRow = runningRows.find((r) => textOf(r).includes('Reconcile audit')) ?? null
  assert.equal(noFactRow !== null, true, 'Running row for impl-nofact')
  const noFactPreview = [...noFactRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Reconcile audit') ?? null
  assert.equal(noFactPreview !== null, true, 'Running preview span for impl-nofact')
  assert.equal(noFactPreview.getAttribute('title'), noFactFull)
})

test('Overview Team Lead retains cut ellipsis for unloaded >120-char and exact 120-char prefixes while omitting ellipsis for loaded exact 120-char posts', async () => {
  // Subcase A: unloaded >120-char Lead post shows full cleaned prefix with cut ellipsis (first-clause rule removed).
  const leadLong =
    '@all [checkpoint] Tests passed. More coverage is pending for billing retries and edge cases across all active workers in flight now.'
  const leadLongPrefix = Array.from(leadLong).slice(0, 120).join('')
  assert.equal(Array.from(leadLongPrefix).length, 120)
  assert.equal(Array.from(leadLong).length > 120, true)

  {
    const posts = Array.from({ length: 202 }, (_, i) =>
      i === 0 ? { author: 'coordinator', text: leadLong } : { author: 'impl-1', text: `post ${i + 1}` },
    )
    const { pane } = await openOverview({
      plan: { goal: 'Lead unloaded cut line' },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: leadLongPrefix }),
        member('impl-1', { status: 'working', last_post_seq: 202, last_post_preview: 'post 202' }),
      ],
      posts,
    })

    const leadPreview = pane.querySelector('[data-team-lead] span[title]')
    assert.equal(leadPreview !== null, true, 'unloaded long Lead preview span')
    assert.equal(
      textOf(leadPreview),
      'Tests passed. More coverage is pending for billing retries and edge cases across all active workers in…',
      'unloaded >120-char Lead shows full cleaned prefix with cut ellipsis (first-clause rule removed)',
    )
    assert.equal(leadPreview.getAttribute('title'), leadLongPrefix)
    await cleanup()
  }

  // Subcase B: exact 120-char Lead and Worker posts — unloaded shows ellipsis, loaded omits ellipsis.
  const exact120Lead = `@all [checkpoint] Tests passed. Pending sign-off ${'x'.repeat(71)}`
  assert.equal(Array.from(exact120Lead).length, 120)
  const exact120Worker = `@coordinator [checkpoint] /home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors`
  assert.equal(Array.from(exact120Worker).length, 120)

  // Unloaded (#1 and #2 outside the 200-post tail)
  {
    const posts = Array.from({ length: 202 }, (_, i) => {
      if (i === 0) return { author: 'coordinator', text: exact120Lead }
      if (i === 1) return { author: 'impl-1', text: exact120Worker }
      return { author: 'coordinator', text: `post ${i + 1}` }
    })
    const { pane } = await openOverview({
      plan: {
        goal: 'Unloaded exact 120',
        threads: [{ title: 'Lint', tasks: [{ title: 'Check lint', owner: 'impl-1' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: exact120Lead }),
        member('impl-1', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: exact120Worker }),
      ],
      posts,
    })

    const leadPreview = pane.querySelector('[data-team-lead] span[title]')
    assert.equal(leadPreview !== null, true, 'unloaded exact-120 Lead preview span')
    assert.equal(
      textOf(leadPreview),
      `Tests passed. Pending sign-off ${'x'.repeat(71)}…`,
      'unloaded exact-120 Lead shows full cleaned preview with cut ellipsis (first-clause rule removed)',
    )
    assert.equal(leadPreview.getAttribute('title'), exact120Lead)

    const runRow = pane.querySelector('[data-running-row]')
    assert.equal(runRow !== null, true, 'unloaded exact-120 Running row')
    const runPreview = [...runRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Check lint') ?? null
    assert.equal(runPreview !== null, true, 'unloaded exact-120 Running preview span')
    assert.equal(textOf(runPreview), `/home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors…`)
    assert.equal(runPreview.getAttribute('title'), exact120Worker)

    const nowEl = [...pane.querySelectorAll('[data-thread-card="thread-0"] span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
    assert.equal(nowEl !== null, true, 'unloaded exact-120 Thread Now span')
    assert.equal(textOf(nowEl), `Now /home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors…`)
    assert.equal(nowEl.getAttribute('title'), exact120Worker)
    await cleanup()
  }

  // Loaded (same exact 120-char posts inside detail.messages)
  {
    const { pane } = await openOverview({
      plan: {
        goal: 'Loaded exact 120',
        threads: [{ title: 'Lint', tasks: [{ title: 'Check lint', owner: 'impl-1' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: exact120Lead }),
        member('impl-1', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: exact120Worker }),
      ],
      posts: [
        { author: 'coordinator', text: exact120Lead },
        { author: 'impl-1', text: exact120Worker },
      ],
    })

    const leadPreview = pane.querySelector('[data-team-lead] span[title]')
    assert.equal(leadPreview !== null, true, 'loaded exact-120 Lead preview span')
    assert.equal(
      textOf(leadPreview),
      `Tests passed. Pending sign-off ${'x'.repeat(71)}`,
      'loaded exact-120 Lead shows full cleaned preview without cut ellipsis (first-clause rule removed)',
    )
    assert.equal(textOf(leadPreview).endsWith('…'), false)
    assert.equal(leadPreview.getAttribute('title'), exact120Lead)

    const runRow = pane.querySelector('[data-running-row]')
    assert.equal(runRow !== null, true, 'loaded exact-120 Running row')
    const runPreview = [...runRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Check lint') ?? null
    assert.equal(runPreview !== null, true, 'loaded exact-120 Running preview span')
    assert.equal(textOf(runPreview), `/home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors`)
    assert.equal(textOf(runPreview).endsWith('…'), false)
    assert.equal(runPreview.getAttribute('title'), exact120Worker)

    const nowEl = [...pane.querySelectorAll('[data-thread-card="thread-0"] span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
    assert.equal(nowEl !== null, true, 'loaded exact-120 Thread Now span')
    assert.equal(textOf(nowEl), `Now /home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors`)
    assert.equal(textOf(nowEl).endsWith('…'), false)
    assert.equal(nowEl.getAttribute('title'), exact120Worker)
  }
})

test('Overview Team Lead shows full cleaned preview across inline code spans and multi-sentence prose (C8/C19/C20/C21; first-clause rule removed)', async () => {
  const cases = [
    [
      'C8+sentence',
      '@all [checkpoint] Use `subtotal - discount` for #7. Next is release.',
      'Use subtotal - discount for #7. Next is release.',
    ],
    [
      'C8',
      '@coordinator [done] Use `subtotal - discount` before tax #12',
      'Use subtotal - discount before tax #12',
    ],
    [
      'C19',
      '@coordinator [done] Use `total - refunded` in checkout #12',
      'Use total - refunded in checkout #12',
    ],
    [
      'C20',
      '@coordinator [done] Use `SELECT 1; SELECT 2` for this driver #12',
      'Use SELECT 1; SELECT 2 for this driver #12',
    ],
    [
      'C21',
      '@coordinator [done] Use `subtotal - tax` for the receipt #12',
      'Use subtotal - tax for the receipt #12',
    ],
    [
      'boundary-after-code',
      '@all [checkpoint] Checked `a - b`. Next step waits.',
      'Checked a - b. Next step waits.',
    ],
  ]

  const failures = []
  for (const [id, rawLead, expected] of cases) {
    const { pane } = await openOverview({
      plan: { goal: `Lead full preview ${id}` },
      members: [member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: rawLead })],
      posts: [{ author: 'coordinator', text: rawLead }],
    })
    const previewEl = pane.querySelector('[data-team-lead] span[title]')
    assert.equal(previewEl !== null, true, `${id}: Lead preview span rendered`)
    const actual = textOf(previewEl)
    if (actual !== expected) {
      failures.push(`${id}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
    assert.equal(previewEl.getAttribute('title'), rawLead, `${id}: Lead title keeps raw post`)
    await cleanup()
  }
  assert.equal(
    failures.length,
    0,
    `Lead full-preview failures (first-clause rule removed; Lead uses full cleaned preview cut at 120 chars):\n${failures.join('\n')}`,
  )
})

test('Overview Running, Thread Now, and Lead preserve verbatim leading indentation in hover title (H1/H2)', async () => {
  const h1 = '    if approved:\n        publish()\n    log_result()  #12'
  const h2 =
    '    if approved:\n        publish()\n    log_result()  #12\n    # Operator evidence follows the guard. Rechecked the complete release candidate against the manifest.'
  assert.equal(h2.length, 162)
  const h2Prefix = Array.from(h2).slice(0, 120).join('')
  assert.equal(Array.from(h2Prefix).length, 120)

  const { pane } = await openOverview({
    plan: {
      goal: 'Verbatim indented hover titles',
      threads: [
        { title: 'Short indent', tasks: [{ title: 'Check H1', owner: 'w-h1' }] },
        { title: 'Long indent', tasks: [{ title: 'Check H2', owner: 'w-h2' }] },
        { title: 'No-fact indent', tasks: [{ title: 'Check H2 nofact', owner: 'w-nofact' }] },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 4, last_post_preview: h2Prefix }),
      member('w-h1', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: h1 }),
      member('w-h2', { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: h2Prefix }),
      member('w-nofact', { status: 'working', run_state: 'running', last_post_seq: 3, last_post_preview: null }),
    ],
    posts: [
      { author: 'w-h1', text: h1 },
      { author: 'w-h2', text: h2 },
      { author: 'w-nofact', text: h2 },
      { author: 'coordinator', text: h2 },
    ],
  })

  const runningRows = [...pane.querySelectorAll('[data-running-row]')]
  const h1Row = runningRows.find((r) => textOf(r).includes('Check H1')) ?? null
  assert.equal(h1Row !== null, true)
  const h1Preview = [...h1Row.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Check H1') ?? null
  assert.equal(h1Preview !== null, true)
  assert.equal(textOf(h1Preview), 'if approved: publish() log_result() #12')
  assert.equal(h1Preview.getAttribute('title'), h1)

  const h2Row = runningRows.find((r) => textOf(r).includes('Check H2') && !textOf(r).includes('nofact')) ?? null
  assert.equal(h2Row !== null, true)
  const h2Preview = [...h2Row.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Check H2') ?? null
  assert.equal(h2Preview !== null, true)
  assert.equal(
    textOf(h2Preview),
    'if approved: publish() log_result() #12 # Operator evidence follows the guard. Rechecked the complete release candidate…',
  )
  assert.equal(h2Preview.getAttribute('title'), h2)

  const h2Now = [...pane.querySelectorAll('[data-thread-card="thread-1"] span[title]')].find((el) => el.querySelector('strong') !== null) ?? null
  assert.equal(h2Now !== null, true)
  assert.equal(h2Now.getAttribute('title'), h2)

  const noFactRow = runningRows.find((r) => textOf(r).includes('Check H2 nofact')) ?? null
  assert.equal(noFactRow !== null, true)
  const noFactPreview = [...noFactRow.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== 'Check H2 nofact') ?? null
  assert.equal(noFactPreview !== null, true)
  assert.equal(noFactPreview.getAttribute('title'), h2)

  const leadPreview = pane.querySelector('[data-team-lead] span[title]')
  assert.equal(leadPreview !== null, true)
  assert.equal(
    textOf(leadPreview),
    'if approved: publish() log_result() #12 # Operator evidence follows the guard. Rechecked the complete release candidate…',
    'Lead uses full cleaned preview cut at 120 chars (first-clause rule removed)',
  )
  assert.equal(leadPreview.getAttribute('title'), h2)
})

test('Overview Team Lead keeps full cleaned text for numbered and status-code openings instead of stopping at the number (R4-1/R4-2/R4-3)', async () => {
  const cases = [
    ['R4-1', '1. Fixed the queue retry race. Next: docs.', '1. Fixed the queue retry race. Next: docs.'],
    ['R4-2', '404. Retrying the export', '404. Retrying the export'],
    ['R4-3', 'Step 1. Done', 'Step 1. Done'],
  ]

  const failures = []
  for (const [id, rawLead, expected] of cases) {
    const { pane } = await openOverview({
      plan: { goal: `Lead full preview ${id}` },
      members: [member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: rawLead })],
      posts: [{ author: 'coordinator', text: rawLead }],
    })
    const previewEl = pane.querySelector('[data-team-lead] span[title]')
    assert.equal(previewEl !== null, true, `${id}: Lead preview span rendered`)
    const actual = textOf(previewEl)
    if (actual !== expected) {
      failures.push(`${id}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
    assert.equal(previewEl.getAttribute('title'), rawLead, `${id}: Lead title keeps raw post`)
    await cleanup()
  }
  assert.equal(
    failures.length,
    0,
    `Round 4 Lead full-preview failures (first-clause rule removed; Lead uses full cleaned preview cut at 120 chars):\n${failures.join('\n')}`,
  )
})
