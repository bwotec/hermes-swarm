// Overview names who is holding work up ("2 waiting on @x") across
// Progress chips, Thread cards, Task status pills, and Running waiting groups, in en and pt-BR.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  absent,
  button,
  cleanup,
  click,
  fakeFeedLayout,
  member,
  openPane,
  setup,
  textOf,
  readMarkKey,
} from './harness.mjs'

const { READ_MARK_DELAY_MS } = await import(pathToFileURL(PLUGIN_PATH).href)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const QUIET_INK = 'var(--portal-nav-ink, var(--ui-text-secondary))'

const COPY = {
  en: {
    overview: 'Overview',
    running: 'Running',
    needsAttention: 'Needs attention',
    queued: 'Queued',
    notStarted: 'Not started',
    now: 'Now',
    lastUpdate: 'Last update',
    upNext: 'Up next · 1',
    allDone: (n) => `${n} of ${n} tasks done`,
    waitChip: (n, name) => `${n} waiting on @${name}`,
    waitPeople: (n) => `Waiting on ${n} people`,
    waitingOn: (names) => `Waiting on ${names}`,
    openPost: (seq) => `Open post #${seq} on the Board`,
    unansweredTip: 'Rule: No one has mentioned the Member since the question · Run: stopped',
    unreadTip: 'Rule: The last Run ended with unread mentions · Run: stopped',
  },
  'pt-BR': {
    overview: 'Visão geral',
    running: 'Em execução',
    needsAttention: 'Precisa de atenção',
    queued: 'Na fila',
    notStarted: 'Não iniciado',
    now: 'Agora',
    lastUpdate: 'Última atualização',
    upNext: 'Próximas · 1',
    allDone: (n) => `${n} de ${n} tarefas concluídas`,
    waitChip: (n, name) => (n === 1 ? `${n} aguarda @${name}` : `${n} aguardam @${name}`),
    waitPeople: (n) => `Aguardando ${n} pessoas`,
    waitingOn: (names) => `Aguardando ${names}`,
    openPost: (seq) => `Abrir o post #${seq} no Board`,
    unansweredTip: 'Regra: Ninguém mencionou o Membro desde a pergunta · Execução: parado',
    unreadTip: 'Regra: A última execução terminou com menções não lidas · Execução: parado',
  },
}

const LOCALES = Object.entries(COPY)

afterEach(cleanup)

// -- Fixture and DOM helpers (return scalars/plain data only; never pass DOM nodes to assert) -----

function lead(extra = {}) {
  return member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', rule: 'run_active', ...extra })
}

function idleWorker(name, extra = {}) {
  return member(name, {
    status: 'idle',
    run_state: 'stopped',
    rule: 'run_ended',
    last_post_seq: 1,
    last_post_preview: `${name} standing by`,
    ...extra,
  })
}

function waiter(name, waitingOn, extra = {}) {
  return member(name, {
    status: 'needs_attention',
    run_state: 'stopped',
    rule: 'unanswered_question',
    reason: 'unanswered_question',
    waiting_on: waitingOn,
    next_actor: waitingOn[0] ?? 'coordinator',
    last_post_seq: 2,
    last_post_preview: `Question from ${name}`,
    ...extra,
  })
}

function attnWorker(name, reason, extra = {}) {
  return member(name, {
    status: 'needs_attention',
    run_state: reason === 'run_unconfirmed' ? 'running' : 'stopped',
    rule: reason === 'stopped_with_handoff' ? 'stopped_with_unread_mentions' : reason,
    reason,
    next_actor: 'coordinator',
    last_post_seq: 2,
    last_post_preview: `${name} alert`,
    ...extra,
  })
}

function assertActiveHasWorkerPost(swarm) {
  if ((swarm.state ?? 'active') !== 'active') return
  const hasWorkerPost = (swarm.members ?? []).some(
    (m) => m.name !== 'coordinator' && m.role !== 'coordinator' && Number.isInteger(m.last_post_seq) && m.last_post_seq > 0,
  )
  if (!hasWorkerPost) {
    throw new Error('fixture invariant: active Swarm must give at least one non-Lead row a positive last_post_seq')
  }
}

async function withOverview(swarm, options, fn) {
  assertActiveHasWorkerPost(swarm)
  const env = await setup({
    ...options,
    swarms: [{ id: 'sw1', title: 'Release checklist', ...swarm }],
  })
  try {
    const pane = await openPane(env)
    await click(button(pane, /Release checklist/))
    await env.tick()
    return await fn({ env, pane })
  } finally {
    await cleanup()
    env.unload()
  }
}

/** Disclosure helper safe for default-open cards: clicks only when `aria-expanded` is `'false'`. */
async function ensureExpanded(scope, label) {
  const toggle = scope?.querySelector('button[aria-expanded]') ?? null
  assert.equal(toggle !== null, true, `${label}: disclosure toggle exists`)
  if (toggle.getAttribute('aria-expanded') === 'false') await click(toggle)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', `${label}: disclosure is expanded`)
  return toggle
}

const section = (pane, name) => pane.querySelector(`[data-overview-section="${name}"]`)

function readWaitChips(pane) {
  const progress = section(pane, 'progress')
  const row = progress?.querySelector('[data-overview-wait-chips]') ?? null
  if (!row) return { present: false, insideToggle: false, chips: [] }
  const toggle = progress.querySelector('button[aria-expanded]')
  const chips = [...row.querySelectorAll('[data-wait-chip]')].map((el) => ({
    target: el.getAttribute('data-wait-chip'),
    text: textOf(el),
    tag: el.tagName,
    seq: el.getAttribute('data-wait-seq'),
    hasSeqAttr: el.hasAttribute('data-wait-seq'),
    ariaLabel: el.getAttribute('aria-label'),
    hasNestedButton: el.querySelector('button') !== null,
  }))
  return {
    present: true,
    insideToggle: Boolean(toggle?.contains(row)),
    afterToggle: Boolean(toggle && toggle.compareDocumentPosition(row) & 4),
    toggleBorderBottomStyle: toggle?.style.borderBottomStyle ?? '',
    rowBorderBottom: row.style.borderBottom ?? '',
    chips,
  }
}

function taskRowByTitle(root, title) {
  const titleEl = [...(root?.querySelectorAll('span[title]') ?? [])].find((el) => el.getAttribute('title') === title) ?? null
  return titleEl?.parentElement?.parentElement ?? null
}

function readTaskPill(root, title) {
  const row = taskRowByTitle(root, title)
  const pill = row?.querySelector('[data-status]') ?? null
  if (!pill) return { present: false, status: null, text: null, tip: null, tabIndex: null, loud: false }
  return {
    present: true,
    status: pill.getAttribute('data-status'),
    text: textOf(pill),
    tip: pill.closest('[data-tip]')?.getAttribute('data-tip') ?? null,
    tabIndex: pill.getAttribute('tabindex'),
    loud: pill.style.background === ATTENTION && pill.style.color === 'var(--ui-bg-chrome)' && pill.style.fontWeight === '600',
  }
}

function readThreadState(pane, threadId) {
  const card = pane.querySelector(`[data-thread-card="${threadId}"]`)
  const stateEl = card?.querySelector('[data-thread-state]') ?? null
  if (!stateEl) {
    return { present: false, stateAttr: null, text: null, tip: null, hasAttentionBorder: false, color: '' }
  }
  return {
    present: true,
    stateAttr: stateEl.getAttribute('data-thread-state'),
    text: textOf(stateEl),
    tip: stateEl.closest('[data-tip]')?.getAttribute('data-tip') ?? null,
    hasAttentionBorder: stateEl.style.border.includes(ATTENTION) || stateEl.style.borderColor === ATTENTION,
    color: stateEl.style.color,
  }
}

function readThreadPreviewLabel(pane, threadId) {
  const card = pane.querySelector(`[data-thread-card="${threadId}"]`)
  const span = [...(card?.querySelectorAll('span[title]') ?? [])].find((el) => el.querySelector('strong') !== null) ?? null
  return span ? textOf(span.querySelector('strong')) : null
}

function isBefore(a, b) {
  return Boolean(a && b && a.compareDocumentPosition(b) & 4)
}

// -- 1. Progress chips: people count, no-task waiter, top-2 cap, code-point ties, singular/plural -

for (const [language, c] of LOCALES) {
  test(`${language}: Progress chips count distinct people across multiple tasks, include a waiter with no Plan task, render outside the toggle button, and move the open divider`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Ship release checks',
          threads: [
            {
              title: 'Core checks',
              tasks: [
                { title: 'Verify payment retry', owner: 'impl-1' },
                { title: 'Verify idempotency key', owner: 'impl-1' },
                { title: 'Verify receipt audit', owner: 'impl-2' },
              ],
            },
          ],
        },
        members: [
          lead(),
          // Two Members across three Plan tasks waiting on @verifier (impl-1 duplicates target -> counted once).
          waiter('impl-1', ['verifier', 'verifier'], { evidence_seq: 3, last_post_seq: 3 }),
          waiter('impl-2', ['verifier'], { evidence_seq: 5, last_post_seq: 5 }),
          // Waiter with NO explicit Plan task still counts toward @editor.
          waiter('scout', ['editor'], { evidence_seq: 4, last_post_seq: 4 }),
          idleWorker('verifier'),
          idleWorker('editor'),
        ],
      },
      { language },
      async ({ pane }) => {
        const closed = readWaitChips(pane)
        assert.equal(closed.present, true, 'wait chips row rendered')
        assert.equal(closed.insideToggle, false, 'chips row sits outside the Progress toggle button')
        assert.equal(closed.afterToggle, true, 'chips row renders directly after the Progress toggle button')
        assert.deepEqual(
          closed.chips.map((ch) => [ch.target, ch.text]),
          [
            ['verifier', c.waitChip(2, 'verifier')],
            ['editor', c.waitChip(1, 'editor')],
          ],
          '2 people across 3 tasks on @verifier (plural) + 1 no-Plan-task waiter on @editor (singular)',
        )

        // Expand Progress card: divider moves from toggle button to chip row; waiting tasks stay listed.
        const progress = section(pane, 'progress')
        await ensureExpanded(progress, 'Progress card')
        const opened = readWaitChips(pane)
        assert.equal(opened.insideToggle, false, 'opened chips row stays outside toggle button')
        assert.equal(
          opened.toggleBorderBottomStyle === 'none' || opened.toggleBorderBottomStyle === '',
          true,
          `toggle drops open divider when chips exist (got "${opened.toggleBorderBottomStyle}")`,
        )
        assert.equal(
          opened.rowBorderBottom.includes('1px solid'),
          true,
          `chip row carries open divider (got "${opened.rowBorderBottom}")`,
        )
        const chipsRowEl = progress.querySelector('[data-overview-wait-chips]')
        const firstTaskRow = taskRowByTitle(progress, 'Verify payment retry')
        assert.equal(firstTaskRow !== null, true, 'waiting task stays listed inside expanded Progress card')
        assert.equal(isBefore(chipsRowEl, firstTaskRow), true, 'chip row sits above expanded Progress body')
      },
    )

    // Waiter in a Plan with zero explicit tasks still yields a Progress chip.
    await withOverview(
      {
        plan: { goal: 'Ad-hoc triage' },
        members: [lead(), waiter('scout', ['editor'], { evidence_seq: 2, last_post_seq: 2 }), idleWorker('editor')],
      },
      { language },
      async ({ pane }) => {
        const chips = readWaitChips(pane)
        assert.equal(chips.present, true, 'empty-plan waiter still shows wait chip')
        assert.deepEqual(
          chips.chips.map((ch) => [ch.target, ch.text]),
          [['editor', c.waitChip(1, 'editor')]],
        )
      },
    )
  })

  test(`${language}: Progress chips show only the two busiest targets, break ties by plain code-point name order, and count a multi-target waiter once per target`, async () => {
    // 3 targets with counts 3, 2, 1 -> top 2 busiest only.
    await withOverview(
      {
        plan: { goal: 'Release checks' },
        members: [
          lead(),
          waiter('w-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2 }),
          waiter('w-2', ['verifier'], { evidence_seq: 3, last_post_seq: 3 }),
          waiter('w-3', ['verifier'], { evidence_seq: 4, last_post_seq: 4 }),
          waiter('w-4', ['alpha'], { evidence_seq: 5, last_post_seq: 5 }),
          waiter('w-5', ['alpha'], { evidence_seq: 6, last_post_seq: 6 }),
          waiter('w-6', ['editor'], { evidence_seq: 7, last_post_seq: 7 }),
          idleWorker('verifier'),
          idleWorker('alpha'),
          idleWorker('editor'),
        ],
      },
      { language },
      async ({ pane }) => {
        const chips = readWaitChips(pane)
        assert.equal(chips.present, true, 'chips rendered')
        assert.deepEqual(
          chips.chips.map((ch) => [ch.target, ch.text]),
          [
            ['verifier', c.waitChip(3, 'verifier')],
            ['alpha', c.waitChip(2, 'alpha')],
          ],
          'busiest first, third target hidden',
        )
      },
    )

    // 3 tied targets -> first 2 by ascending name; one waiter with 2 targets counts once per target.
    await withOverview(
      {
        plan: { goal: 'Tie break lowercase' },
        members: [
          lead(),
          waiter('w-multi', ['gamma', 'beta'], { evidence_seq: 2, last_post_seq: 2 }),
          waiter('w-solo', ['alpha'], { evidence_seq: 3, last_post_seq: 3 }),
          idleWorker('alpha'),
          idleWorker('beta'),
          idleWorker('gamma'),
        ],
      },
      { language },
      async ({ pane }) => {
        const chips = readWaitChips(pane)
        assert.equal(chips.present, true, 'tied chips rendered')
        assert.deepEqual(
          chips.chips.map((ch) => [ch.target, ch.text]),
          [
            ['alpha', c.waitChip(1, 'alpha')],
            ['beta', c.waitChip(1, 'beta')],
          ],
          '3-way tie keeps @alpha and @beta and hides @gamma',
        )
      },
    )

    // Plain code-point order: 'Zed' (U+005A) precedes 'alpha' (U+0061), unlike localeCompare.
    await withOverview(
      {
        plan: { goal: 'Tie break code point' },
        members: [
          lead(),
          waiter('w-pair', ['alpha', 'Zed'], { evidence_seq: 2, last_post_seq: 2 }),
          idleWorker('alpha'),
          idleWorker('Zed'),
        ],
      },
      { language },
      async ({ pane }) => {
        const chips = readWaitChips(pane)
        assert.equal(chips.present, true, 'code-point tie chips rendered')
        assert.deepEqual(
          chips.chips.map((ch) => [ch.target, ch.text]),
          [
            ['Zed', c.waitChip(1, 'Zed')],
            ['alpha', c.waitChip(1, 'alpha')],
          ],
          'single waiter with two targets counts once per target and sorts by plain code-point order',
        )
      },
    )
  })
}

// -- 2. Filtering & exclusions: non-wait reasons, Lead waiter, retired waiters/targets ------------

for (const [language, c] of LOCALES) {
  test(`${language}: non-wait attention reasons, empty waiting_on, Lead waiter, and retired waiters/targets (run_state killed and rule member_killed) are ignored without inventing Lead`, async () => {
    const excludedOwners = [
      ['thread-2', 'Unread task', 'm-unread'],
      ['thread-3', 'Unconfirmed task', 'm-unconf'],
      ['thread-4', 'Handoff task', 'm-handoff'],
      ['thread-5', 'Not dispatched task', 'm-nodisp'],
      ['thread-6', 'Empty question task', 'm-empty'],
      ['thread-7', 'Retired state waiter task', 'ret-waiter-state'],
      ['thread-8', 'Retired rule waiter task', 'ret-waiter-rule'],
      ['thread-9', 'Retired-only target task', 'ret-only-target'],
    ]

    await withOverview(
      {
        plan: {
          goal: 'Verify wait exclusions',
          threads: [
            { title: 'Canary wait', tasks: [{ title: 'Canary task', owner: 'impl-live' }] },
            { title: 'Mixed retired target', tasks: [{ title: 'Surviving target task', owner: 'impl-mixed' }] },
            ...excludedOwners.map(([, title, owner]) => ({ title: `Track ${owner}`, tasks: [{ title, owner }] })),
          ],
        },
        members: [
          // Lead row claiming unanswered_question + waiting_on must be ignored as a waiter.
          lead({
            status: 'needs_attention',
            rule: 'unanswered_question',
            reason: 'unanswered_question',
            waiting_on: ['editor'],
            evidence_seq: 1,
            last_post_seq: 1,
          }),
          // Live canary wait -> keeps @verifier.
          waiter('impl-live', ['verifier'], { evidence_seq: 2, last_post_seq: 2 }),
          // Mixed retired + live target -> drops dead-state and dead-rule, keeps only live @qa.
          waiter('impl-mixed', ['dead-state', 'dead-rule', 'qa'], { evidence_seq: 3, last_post_seq: 3 }),
          // Non-wait reasons (including defensive waiting_on on ended_with_unread).
          attnWorker('m-unread', 'ended_with_unread', { waiting_on: ['editor'], evidence_seq: 4 }),
          attnWorker('m-unconf', 'run_unconfirmed', { waiting_on: [] }),
          attnWorker('m-handoff', 'stopped_with_handoff', { waiting_on: [] }),
          attnWorker('m-nodisp', 'not_dispatched', { waiting_on: [] }),
          // unanswered_question with empty waiting_on.
          waiter('m-empty', [], { evidence_seq: 5 }),
          // Retired waiter via run_state: 'killed' (killed_at null, rule unanswered_question).
          waiter('ret-waiter-state', ['editor'], { run_state: 'killed', killed_at: null, evidence_seq: 6 }),
          // Retired waiter via rule: 'member_killed' (run_state stopped, killed_at null).
          waiter('ret-waiter-rule', ['editor'], { run_state: 'stopped', killed_at: null, rule: 'member_killed', evidence_seq: 7 }),
          // Waiter whose targets are all retired -> emptied list must NEVER invent Lead (@coordinator).
          waiter('ret-only-target', ['dead-state', 'dead-rule'], { evidence_seq: 8 }),
          // Retired targets via both forms.
          idleWorker('dead-state', { run_state: 'killed', killed_at: null, rule: 'run_ended' }),
          idleWorker('dead-rule', { run_state: 'stopped', killed_at: null, rule: 'member_killed' }),
          // Live targets.
          idleWorker('verifier'),
          idleWorker('qa'),
          idleWorker('editor'),
        ],
      },
      { language },
      async ({ pane }) => {
        // Only live targets @qa and @verifier appear as chips; @editor, @dead-state, @dead-rule, @coordinator never do.
        const chips = readWaitChips(pane)
        assert.equal(chips.present, true, 'live canary chips rendered')
        assert.deepEqual(
          chips.chips.map((ch) => [ch.target, ch.text]),
          [
            ['qa', c.waitChip(1, 'qa')],
            ['verifier', c.waitChip(1, 'verifier')],
          ],
          'only live non-retired targets from live non-Lead unanswered_question waiters appear',
        )

        // Mixed retired+live waiter reduces to single live target @qa on thread and pill.
        const mixedThread = readThreadState(pane, 'thread-1')
        assert.equal(mixedThread.stateAttr, 'needs_attention')
        assert.equal(mixedThread.text, c.waitingOn('@qa'), 'retired targets dropped from thread label')
        const mixedCard = pane.querySelector('[data-thread-card="thread-1"]')
        await ensureExpanded(mixedCard, 'thread-1')
        const mixedPill = readTaskPill(mixedCard, 'Surviving target task')
        assert.equal(mixedPill.status, 'needs_attention')
        assert.equal(mixedPill.text, c.waitingOn('@qa'), 'retired targets dropped from task pill')

        // Every excluded worker keeps Needs attention on its thread and pill.
        for (const [threadId, taskTitle, owner] of excludedOwners) {
          const state = readThreadState(pane, threadId)
          assert.equal(state.stateAttr, 'needs_attention', `${owner} thread stateAttr`)
          assert.equal(state.text, c.needsAttention, `${owner} thread keeps ${c.needsAttention}`)
          const card = pane.querySelector(`[data-thread-card="${threadId}"]`)
          await ensureExpanded(card, threadId)
          const pill = readTaskPill(card, taskTitle)
          assert.equal(pill.status, 'needs_attention', `${owner} pill data-status`)
          assert.equal(pill.text, c.needsAttention, `${owner} pill keeps ${c.needsAttention}`)
        }

        // Running lists only the two live-wait tasks and none of the excluded tasks.
        const running = section(pane, 'running')
        assert.equal(running !== null, true, 'Running card rendered for live wait tasks')
        const waitHeadings = [...running.querySelectorAll('[data-running-wait]')].map(textOf)
        assert.deepEqual(waitHeadings, [c.waitingOn('@verifier'), c.waitingOn('@qa')])
        const waitRows = [...running.querySelectorAll('[data-running-wait-row]')].map(textOf)
        assert.equal(waitRows.length, 2, 'only the two live-wait tasks appear under Running')
        assert.equal(waitRows.some((t) => t.includes('Canary task')), true)
        assert.equal(waitRows.some((t) => t.includes('Surviving target task')), true)
        for (const [, taskTitle] of excludedOwners) {
          assert.equal(textOf(running).includes(taskTitle), false, `Running excludes "${taskTitle}"`)
        }
      },
    )
  })
}

// -- 3. Team filter limits Progress chips and All restores them -----------------------------------

for (const [language, c] of LOCALES) {
  test(`${language}: selecting a live worker in Team limits Progress chips to that worker's waits and All restores all chips`, async () => {
    // 4 live workers fit directly inside OV_DEFAULT_SLOTS (5) with no overflow; all targets are live rows.
    await withOverview(
      {
        plan: {
          goal: 'Filter checks',
          threads: [
            {
              title: 'Core',
              tasks: [
                { title: 'Task A', owner: 'impl-1' },
                { title: 'Task B', owner: 'impl-2' },
                { title: 'Task C', owner: 'impl-3' },
                { title: 'Task D', owner: 'verifier' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-1', ['verifier', 'coordinator'], { evidence_seq: 2, last_post_seq: 2 }),
          waiter('impl-2', ['verifier'], { evidence_seq: 4, last_post_seq: 4 }),
          waiter('impl-3', ['impl-1'], { evidence_seq: 5, last_post_seq: 5 }),
          idleWorker('verifier', { last_post_seq: 1 }),
        ],
      },
      { language },
      async ({ pane }) => {
        // Initial All: @verifier (2, seq 4) and @coordinator (1, seq 2); @impl-1 (1, seq 5) hidden by tie cap.
        const initial = readWaitChips(pane)
        assert.equal(initial.present, true, 'initial chips rendered')
        assert.deepEqual(
          initial.chips.map((ch) => [ch.target, ch.text, ch.seq]),
          [
            ['verifier', c.waitChip(2, 'verifier'), '4'],
            ['coordinator', c.waitChip(1, 'coordinator'), '2'],
          ],
        )

        // Filter to impl-3 -> reveals impl-3's wait on @impl-1 alone.
        await click(pane.querySelector('[data-team-tile="impl-3"]'))
        assert.equal(pane.querySelector('[data-team-tile="impl-3"]').getAttribute('aria-pressed'), 'true')
        assert.deepEqual(
          readWaitChips(pane).chips.map((ch) => [ch.target, ch.text, ch.seq]),
          [['impl-1', c.waitChip(1, 'impl-1'), '5']],
          'filtering to impl-3 limits chips to impl-3 waits',
        )

        // Filter to impl-1 -> @verifier drops from 2 (seq 4) to 1 (seq 2), alongside @coordinator (1, seq 2).
        await click(pane.querySelector('[data-team-tile="impl-1"]'))
        assert.equal(pane.querySelector('[data-team-tile="impl-1"]').getAttribute('aria-pressed'), 'true')
        assert.deepEqual(
          readWaitChips(pane).chips.map((ch) => [ch.target, ch.text, ch.seq]),
          [
            ['coordinator', c.waitChip(1, 'coordinator'), '2'],
            ['verifier', c.waitChip(1, 'verifier'), '2'],
          ],
          'filtering to impl-1 drops @verifier count to 1 (singular) and evidence_seq to 2',
        )

        // Filter to live worker with no waits -> chip row disappears.
        await click(pane.querySelector('[data-team-tile="verifier"]'))
        assert.equal(readWaitChips(pane).present, false, 'worker without waits hides wait chips row')

        // Clearing filter via All restores all chips.
        await click(pane.querySelector('[data-team-tile="all"]'))
        assert.equal(pane.querySelector('[data-team-tile="all"]').getAttribute('aria-pressed'), 'true')
        assert.deepEqual(
          readWaitChips(pane).chips.map((ch) => [ch.target, ch.text, ch.seq]),
          [
            ['verifier', c.waitChip(2, 'verifier'), '4'],
            ['coordinator', c.waitChip(1, 'coordinator'), '2'],
          ],
          'All restores full Progress chips',
        )
      },
    )
  })
}

// -- 4. Evidence post link: button, highest seq, aria-label, Board jump without read-mark move ----

for (const [language, c] of LOCALES) {
  test(`${language}: wait chip with positive integer evidence_seq picks highest seq, jumps to Board post without moving read mark, and renders a span without valid seq`, async () => {
    fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
    const posts = Array.from({ length: 10 }, (_, i) => ({ author: 'impl-1', text: `Board post ${i + 1}` }))

    await withOverview(
      {
        plan: { goal: 'Evidence link checks' },
        posts,
        members: [
          lead(),
          waiter('impl-1', ['verifier'], { evidence_seq: 3, last_post_seq: 3 }),
          waiter('impl-2', ['verifier'], { evidence_seq: 7, last_post_seq: 7 }),
          waiter('impl-3', ['verifier'], { evidence_seq: null, last_post_seq: 4 }),
          waiter('impl-4', ['editor'], { evidence_seq: null, last_post_seq: 5 }),
          idleWorker('verifier'),
          idleWorker('editor'),
        ],
      },
      { language },
      async ({ env, pane }) => {
        env.ctx.storage.set(readMarkKey(), 1)

        const chips = readWaitChips(pane)
        assert.equal(chips.present, true, 'chips rendered')
        assert.equal(chips.insideToggle, false, 'interactive chip button never sits inside toggle button')
        assert.equal(chips.chips.length, 2)

        const [verifierChip, editorChip] = chips.chips
        assert.deepEqual(verifierChip, {
          target: 'verifier',
          text: c.waitChip(3, 'verifier'),
          tag: 'BUTTON',
          seq: '7',
          hasSeqAttr: true,
          ariaLabel: `${c.waitChip(3, 'verifier')} · ${c.openPost(7)}`,
          hasNestedButton: false,
        })
        assert.deepEqual(editorChip, {
          target: 'editor',
          text: c.waitChip(1, 'editor'),
          tag: 'SPAN',
          seq: null,
          hasSeqAttr: false,
          ariaLabel: null,
          hasNestedButton: false,
        })

        // Clicking chip with evidence_seq opens Board focused on #7 and leaves saved read mark at 1.
        const chipBtn = pane.querySelector('[data-wait-chip="verifier"][data-wait-seq="7"]')
        assert.equal(chipBtn !== null, true, 'chip button for @verifier #7 exists')
        await click(chipBtn)

        const boardTab = pane.querySelector('[data-tab="board"]')
        assert.equal(boardTab?.getAttribute('aria-selected'), 'true', 'chip click selects Board tab')
        const focusedPost = pane.querySelector('[data-seq="7"]')
        assert.equal(focusedPost !== null, true, 'post #7 rendered on Board')
        assert.equal(focusedPost.getAttribute('data-focused'), 'true', 'post #7 marked data-focused')

        await env.advance(READ_MARK_DELAY_MS + 250)
        assert.equal(env.ctx.storage.get(readMarkKey(), null), 1, 'saved read mark stays 1 past READ_MARK_DELAY_MS')

        // Return to Overview and verify non-positive / non-integer evidence_seq values also stay a non-button span.
        await click(button(pane, c.overview))
        for (const badSeq of [0, -2, '5', 2.5]) {
          env.backend.setMembers('sw1', [
            lead(),
            waiter('impl-4', ['editor'], { evidence_seq: badSeq, last_post_seq: 5 }),
            idleWorker('editor'),
          ])
          await env.tick()
          const [chip] = readWaitChips(pane).chips
          assert.equal(chip?.tag, 'SPAN', `bad evidence_seq (${String(badSeq)}) renders span`)
          assert.equal(chip?.hasSeqAttr, false, `bad evidence_seq (${String(badSeq)}) omits data-wait-seq`)
          assert.equal(chip?.hasNestedButton, false, `bad evidence_seq (${String(badSeq)}) has no button`)
        }
      },
    )
  })
}

// -- 5. Thread card: 1 target + rule hover, 2+ targets + sorted hover, mixed alerts, closed Swarm -

for (const [language, c] of LOCALES) {
  test(`${language}: Thread card names a single blocker with rule hover, counts several blockers with sorted hover list, and keeps Needs attention when mixed with a non-wait alert`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Verify thread wait states',
          threads: [
            {
              title: 'Single blocker track',
              tasks: [
                { title: 'Wait one A', owner: 'impl-1' },
                { title: 'Wait one B', owner: 'impl-2' },
                { title: 'Done sibling', owner: 'done-1' },
              ],
            },
            {
              title: 'Two blockers across owners',
              tasks: [
                { title: 'Blocked on verifier', owner: 'impl-1' },
                { title: 'Blocked on alpha', owner: 'impl-3' },
              ],
            },
            {
              title: 'Two blockers on one owner',
              tasks: [{ title: 'Blocked on zeta and beta', owner: 'impl-4' }],
            },
            {
              title: 'Mixed wait and non-wait',
              tasks: [
                { title: 'Wait task in mixed', owner: 'impl-1' },
                { title: 'Unread task in mixed', owner: 'm-unread' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2 }),
          waiter('impl-2', ['verifier'], { evidence_seq: 3, last_post_seq: 3 }),
          waiter('impl-3', ['alpha'], { evidence_seq: 4, last_post_seq: 4 }),
          waiter('impl-4', ['zeta', 'beta'], { evidence_seq: 5, last_post_seq: 5 }),
          attnWorker('m-unread', 'ended_with_unread', { last_post_seq: 6 }),
          member('done-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 7 }),
          idleWorker('verifier'),
          idleWorker('alpha'),
          idleWorker('beta'),
          idleWorker('zeta'),
        ],
      },
      { language },
      async ({ pane }) => {
        // Thread 0: 1 target (@verifier) + done sibling -> Waiting on @verifier with rule hover.
        const t0 = readThreadState(pane, 'thread-0')
        assert.equal(t0.stateAttr, 'needs_attention', 'thread-0 keeps data-thread-state="needs_attention"')
        assert.equal(t0.text, c.waitingOn('@verifier'))
        assert.equal(t0.tip, c.unansweredTip, 'single-target thread keeps existing rule hover')
        assert.equal(t0.hasAttentionBorder, true, 'active thread keeps attention outline')

        // Thread 1: 2 targets across 2 owners (@verifier, @alpha) -> sorted hover @alpha, @verifier.
        const t1 = readThreadState(pane, 'thread-1')
        assert.equal(t1.stateAttr, 'needs_attention', 'thread-1 keeps data-thread-state="needs_attention"')
        assert.equal(t1.text, c.waitPeople(2))
        assert.equal(t1.tip, c.waitingOn('@alpha, @verifier'), 'multi-target hover lists targets sorted by name')

        // Thread 2: 2 targets on 1 owner (['zeta', 'beta']) -> sorted hover @beta, @zeta.
        const t2 = readThreadState(pane, 'thread-2')
        assert.equal(t2.stateAttr, 'needs_attention')
        assert.equal(t2.text, c.waitPeople(2))
        assert.equal(t2.tip, c.waitingOn('@beta, @zeta'))

        // Thread 3: proven wait mixed with non-wait needs_attention -> keeps Needs attention + rule hover.
        const t3 = readThreadState(pane, 'thread-3')
        assert.equal(t3.stateAttr, 'needs_attention')
        assert.equal(t3.text, c.needsAttention, 'mixed wait + non-wait alert keeps Needs attention')
        assert.equal(t3.tip, c.unansweredTip)

        // Filtering to live worker impl-1 removes m-unread from displayed thread.tasks -> thread-3 names @verifier.
        await click(pane.querySelector('[data-team-tile="impl-1"]'))
        assert.equal(readThreadState(pane, 'thread-3').text, c.waitingOn('@verifier'))
        await click(pane.querySelector('[data-team-tile="all"]'))
        assert.equal(readThreadState(pane, 'thread-3').text, c.needsAttention)
      },
    )
  })

  test(`${language}: closed Swarm still renders wait wording on Thread cards in quiet style and keeps Attention hidden`, async () => {
    await withOverview(
      {
        state: 'closed',
        plan: {
          goal: 'Closed wait checks',
          threads: [
            { title: 'Closed one target', tasks: [{ title: 'Blocked A', owner: 'impl-1' }] },
            {
              title: 'Closed two targets',
              tasks: [
                { title: 'Blocked B', owner: 'impl-1' },
                { title: 'Blocked C', owner: 'impl-2' },
              ],
            },
          ],
        },
        members: [
          lead({ status: 'idle', rule: 'swarm_closed' }),
          waiter('impl-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2 }),
          waiter('impl-2', ['alpha'], { evidence_seq: 3, last_post_seq: 3 }),
          idleWorker('verifier'),
          idleWorker('alpha'),
        ],
      },
      { language },
      async ({ pane }) => {
        const t0 = readThreadState(pane, 'thread-0')
        assert.equal(t0.stateAttr, 'needs_attention')
        assert.equal(t0.text, c.waitingOn('@verifier'), 'closed Swarm still names single wait target')
        assert.equal(t0.hasAttentionBorder, false, 'closed Swarm thread uses quiet style without attention border')
        assert.equal(t0.color, QUIET_INK, 'closed Swarm thread uses quiet ink')

        const t1 = readThreadState(pane, 'thread-1')
        assert.equal(t1.stateAttr, 'needs_attention')
        assert.equal(t1.text, c.waitPeople(2), 'closed Swarm still counts multiple wait targets')
        assert.equal(t1.tip, c.waitingOn('@alpha, @verifier'))
        assert.equal(t1.hasAttentionBorder, false, 'closed Swarm multi-wait thread uses quiet style')

        assert.equal(readWaitChips(pane).present, true, 'closed Swarm keeps Progress wait chips')
        assert.equal(absent(pane, '[data-attention-block]'), true, 'closed Swarm keeps Attention section hidden')
      },
    )
  })
}

// -- 6. Task pill: single live target names blocker; two targets keep Needs attention -------------

for (const [language, c] of LOCALES) {
  test(`${language}: Task pill names a single live wait target with data-status needs_attention and rule hover, while two live targets keep Needs attention`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Verify task status pills',
          threads: [
            {
              title: 'Pill track',
              tasks: [
                { title: 'Single target task', owner: 'impl-one' },
                { title: 'Two targets task', owner: 'impl-two' },
                { title: 'Retired plus live target task', owner: 'impl-mixed' },
                { title: 'Non-wait alert task', owner: 'm-unread' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-one', ['verifier'], { evidence_seq: 2, last_post_seq: 2 }),
          waiter('impl-two', ['verifier', 'editor'], { evidence_seq: 3, last_post_seq: 3 }),
          waiter('impl-mixed', ['dead-worker', 'verifier'], { evidence_seq: 4, last_post_seq: 4 }),
          attnWorker('m-unread', 'ended_with_unread', { last_post_seq: 5 }),
          idleWorker('dead-worker', { run_state: 'killed', killed_at: null }),
          idleWorker('verifier'),
          idleWorker('editor'),
        ],
      },
      { language },
      async ({ pane }) => {
        const threadCard = pane.querySelector('[data-thread-card="thread-0"]')
        await ensureExpanded(threadCard, 'thread-0')
        const progress = section(pane, 'progress')
        await ensureExpanded(progress, 'Progress card')

        for (const [scopeName, scope] of [
          ['Thread card', threadCard],
          ['Progress card', progress],
        ]) {
          assert.deepEqual(
            readTaskPill(scope, 'Single target task'),
            {
              present: true,
              status: 'needs_attention',
              text: c.waitingOn('@verifier'),
              tip: c.unansweredTip,
              tabIndex: '0',
              loud: true,
            },
            `${scopeName}: single-target task pill names @verifier`,
          )

          assert.deepEqual(
            readTaskPill(scope, 'Retired plus live target task'),
            {
              present: true,
              status: 'needs_attention',
              text: c.waitingOn('@verifier'),
              tip: c.unansweredTip,
              tabIndex: '0',
              loud: true,
            },
            `${scopeName}: retired target dropped leaves single live target @verifier`,
          )

          assert.deepEqual(
            readTaskPill(scope, 'Two targets task'),
            {
              present: true,
              status: 'needs_attention',
              text: c.needsAttention,
              tip: c.unansweredTip,
              tabIndex: '0',
              loud: true,
            },
            `${scopeName}: two live targets keep Needs attention`,
          )

          assert.deepEqual(
            readTaskPill(scope, 'Non-wait alert task'),
            {
              present: true,
              status: 'needs_attention',
              text: c.needsAttention,
              tip: c.unreadTip,
              tabIndex: '0',
              loud: true,
            },
            `${scopeName}: non-wait alert keeps Needs attention`,
          )
        }
      },
    )
  })
}

// -- 7. Running card: waiting groups first, head count excludes waiting ---------------------------

for (const [language, c] of LOCALES) {
  test(`${language}: Running lists proven-wait tasks first grouped by waiting_on order, excludes them from the head count, and renders executing rows below`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Verify Running waiting groups',
          threads: [
            {
              title: 'Pipeline',
              tasks: [
                { title: 'Verify webhook retry', owner: 'impl-1' },
                { title: 'Clarify schema split', owner: 'impl-2' },
                { title: 'Check retry cap', owner: 'impl-3' },
                { title: 'Build parser', owner: 'runner' },
                { title: 'Audit edge cases', owner: 'reviewer' },
                { title: 'Resolve unread ping', owner: 'm-unread' },
                { title: 'Write release notes', owner: 'queued-1' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2, last_post_preview: 'Need timeout answer' }),
          // Non-alphabetical waiting_on order must be preserved in the Running group heading.
          waiter('impl-2', ['editor', 'alpha'], { evidence_seq: 3, last_post_seq: 3, last_post_preview: 'Asked both owners' }),
          waiter('impl-3', ['verifier'], { evidence_seq: 4, last_post_seq: 4, last_post_preview: 'Waiting for cap value' }),
          member('runner', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 5, last_post_preview: 'Streaming parser' }),
          member('reviewer', { status: 'review', run_state: 'stopped', rule: 'checkpoint_awaiting_review', last_post_seq: 6, last_post_preview: 'Auditing cases' }),
          attnWorker('m-unread', 'ended_with_unread', { last_post_seq: 7 }),
          member('queued-1', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
          idleWorker('verifier'),
          idleWorker('editor'),
          idleWorker('alpha'),
        ],
      },
      { language },
      async ({ pane }) => {
        const running = section(pane, 'running')
        assert.equal(running !== null, true, 'Running card rendered')
        assert.equal(textOf(running.firstElementChild), `${c.running} 2`, 'head count excludes waiting tasks')

        const headings = [...running.querySelectorAll('[data-running-wait]')]
        assert.deepEqual(
          headings.map((el) => [el.tagName, textOf(el)]),
          [
            ['DIV', c.waitingOn('@verifier')],
            ['DIV', c.waitingOn('@editor, @alpha')],
          ],
          'waiting groups appear in first-task order and preserve waiting_on order',
        )

        const waitRows = [...running.querySelectorAll('[data-running-wait-row]')]
        const execRows = [...running.querySelectorAll('[data-running-row]')]
        assert.equal(waitRows.length, 3, 'three waiting task rows')
        assert.equal(execRows.length, 2, 'two executing task rows (working + review)')

        const rowW1 = taskRowByTitle(running, 'Verify webhook retry')
        const rowW2 = taskRowByTitle(running, 'Clarify schema split')
        const rowW3 = taskRowByTitle(running, 'Check retry cap')
        const rowE1 = taskRowByTitle(running, 'Build parser')
        const rowE2 = taskRowByTitle(running, 'Audit edge cases')
        assert.equal(rowW1?.hasAttribute('data-running-wait-row'), true)
        assert.equal(rowW2?.hasAttribute('data-running-wait-row'), true)
        assert.equal(rowW3?.hasAttribute('data-running-wait-row'), true)
        assert.equal(rowW1?.hasAttribute('data-running-row'), false)
        assert.equal(rowE1?.hasAttribute('data-running-row'), true)
        assert.equal(rowE2?.hasAttribute('data-running-row'), true)
        assert.equal(rowE1?.hasAttribute('data-running-wait-row'), false)

        // Exact DOM order: group 1 heading -> W1 -> W3 -> group 2 heading -> W2 -> E1 -> E2.
        assert.equal(isBefore(headings[0], rowW1), true, 'W1 sits under group 1')
        assert.equal(isBefore(rowW1, rowW3), true, 'W3 follows W1 inside group 1')
        assert.equal(isBefore(rowW3, headings[1]), true, 'group 1 finishes before group 2 heading')
        assert.equal(isBefore(headings[1], rowW2), true, 'W2 sits under group 2')
        assert.equal(isBefore(rowW2, rowE1), true, 'waiting rows precede executing rows')
        assert.equal(isBefore(rowE1, rowE2), true, 'executing rows keep their order')

        // Non-wait alert stays out of Running.
        assert.equal(textOf(running).includes('Resolve unread ping'), false, 'non-wait alert excluded from Running')

        // Pills inside Running waiting rows follow the single-target rule.
        assert.equal(readTaskPill(running, 'Verify webhook retry').text, c.waitingOn('@verifier'))
        assert.equal(readTaskPill(running, 'Clarify schema split').text, c.needsAttention)

        // Waiting tasks also remain listed above Up next in the expanded Progress card.
        const progress = section(pane, 'progress')
        await ensureExpanded(progress, 'Progress card')
        const progWait = taskRowByTitle(progress, 'Verify webhook retry')
        const progQueued = taskRowByTitle(progress, 'Write release notes')
        assert.equal(progWait !== null && progQueued !== null, true)
        assert.equal(isBefore(progWait, progQueued), true, 'waiting task stays above queued tasks in Progress')
      },
    )
  })

  test(`${language}: Running card renders with head count 0 when only waiting tasks exist and zero executing tasks exist`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Waiting-only Running card',
          threads: [
            {
              title: 'Release',
              tasks: [
                { title: 'Confirm release flag', owner: 'impl-1' },
                { title: 'Ship build artifact', owner: 'done-1' },
                { title: 'Prepare flag notes', owner: 'verifier' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2 }),
          member('done-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3 }),
          idleWorker('verifier', { last_post_seq: 1 }),
        ],
      },
      { language },
      async ({ pane }) => {
        const running = section(pane, 'running')
        assert.equal(running !== null, true, 'Running card renders with zero executing tasks when a waiting task exists')
        assert.equal(textOf(running.firstElementChild), `${c.running} 0`, 'head count reads 0')
        assert.deepEqual(
          [...running.querySelectorAll('[data-running-wait]')].map(textOf),
          [c.waitingOn('@verifier')],
        )
        assert.equal(running.querySelectorAll('[data-running-wait-row]').length, 1)
        assert.equal(running.querySelectorAll('[data-running-row]').length, 0)
        assert.equal(taskRowByTitle(running, 'Confirm release flag') !== null, true)

        // Filtering to live done-1 hides Running; clearing filter via All brings it back with count 0.
        await click(pane.querySelector('[data-team-tile="done-1"]'))
        assert.equal(absent(pane, '[data-overview-section="running"]'), true, 'Running hides when filtered worker has no running/waiting tasks')
        await click(pane.querySelector('[data-team-tile="all"]'))
        assert.equal(textOf(section(pane, 'running')?.firstElementChild), `${c.running} 0`)
      },
    )
  })
}

// -- 8. No-wait control parity (passes on untouched base c3124c9 and after implementation) --------

for (const [language, c] of LOCALES) {
  test(`${language}: no-wait control preserves complete ProgressRing, Last update label, and omits wait chips and Running`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Complete release checks',
          threads: [
            {
              title: 'Release track',
              tasks: [
                { title: 'Check build', owner: 'worker-a' },
                { title: 'Check lint', owner: 'worker-b' },
              ],
            },
          ],
        },
        members: [
          lead(),
          member('worker-a', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1, last_post_preview: '@coordinator [done] Build green' }),
          member('worker-b', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 2, last_post_preview: '@coordinator [done] Lint green' }),
        ],
        posts: [
          { author: 'worker-a', text: '@coordinator [done] Build green' },
          { author: 'worker-b', text: '@coordinator [done] Lint green' },
        ],
      },
      { language },
      async ({ pane }) => {
        const progress = section(pane, 'progress')
        assert.equal(progress !== null, true)
        assert.equal(absent(progress, '[data-overview-wait-chips]'), true, 'no wait chips row when no waits exist')
        assert.equal(absent(pane, '[data-wait-chip]'), true, 'no wait chip element')
        assert.equal(absent(pane, '[data-overview-section="running"]'), true, 'Running hidden with no executing or waiting tasks')

        const toggle = progress.querySelector('button[aria-expanded]')
        assert.equal(textOf(toggle), c.allDone(2), 'Progress button text unchanged')
        const ring = progress.querySelector('[data-progress-ring][data-progress-complete]')
        assert.equal(ring !== null, true, 'complete ProgressRing preserved')
        assert.equal(ring.getAttribute('data-ring-done'), '2')
        assert.equal(ring.getAttribute('data-ring-total'), '2')
        assert.equal(ring.querySelectorAll('circle').length, 1, 'single tinted disc preserved')
        assert.equal(ring.querySelectorAll('path').length, 1, 'tick path preserved')

        assert.equal(readThreadState(pane, 'thread-0').stateAttr, 'done')
        assert.equal(readThreadPreviewLabel(pane, 'thread-0'), c.lastUpdate, 'Last update label preserved')
      },
    )
  })

  test(`${language}: no-wait control preserves non-wait alerts, Queued/Not started, Last update/Now, task pills, and Running without wait markup`, async () => {
    const nonWaitTasks = [
      ['Check unread handoff', 'm-unread'],
      ['Check silent run', 'm-unconf'],
      ['Check stopped handoff', 'm-handoff'],
      ['Check missing dispatch', 'm-nodisp'],
      ['Check empty question', 'm-empty'],
      ['Check retired state waiter', 'm-ret-state'],
      ['Check retired target waiter', 'm-ret-target'],
    ]

    await withOverview(
      {
        plan: {
          goal: 'Baseline no-wait verification',
          threads: [
            { title: 'Non-wait alerts', tasks: nonWaitTasks.map(([title, owner]) => ({ title, owner })) },
            {
              title: 'Partially queued',
              tasks: [
                { title: 'Finished prep', owner: 'm-done' },
                { title: 'Queued follow-up', owner: 'm-queued' },
              ],
            },
            { title: 'Unstarted track', tasks: [{ title: 'Pending setup', owner: 'm-queued' }] },
            {
              title: 'Active track',
              tasks: [
                { title: 'Active build', owner: 'm-work' },
                { title: 'Review build', owner: 'm-rev' },
              ],
            },
            { title: 'Finished track', tasks: [{ title: 'Ship docs', owner: 'm-done' }] },
          ],
        },
        members: [
          lead({ status: 'needs_attention', reason: 'unanswered_question', waiting_on: ['m-work'], evidence_seq: 1 }),
          attnWorker('m-unread', 'ended_with_unread', { last_post_seq: 2 }),
          attnWorker('m-unconf', 'run_unconfirmed', { last_post_seq: 2 }),
          attnWorker('m-handoff', 'stopped_with_handoff', { last_post_seq: 2 }),
          attnWorker('m-nodisp', 'not_dispatched', { last_post_seq: 2 }),
          waiter('m-empty', [], { last_post_seq: 2 }),
          waiter('m-ret-state', ['m-work'], { run_state: 'killed', killed_at: null, evidence_seq: 2, last_post_seq: 2 }),
          waiter('m-ret-target', ['m-dead'], { evidence_seq: 2, last_post_seq: 2 }),
          idleWorker('m-dead', { run_state: 'stopped', killed_at: null, rule: 'member_killed' }),
          member('m-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3, last_post_preview: '@coordinator [done] Prep shipped' }),
          member('m-queued', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
          member('m-work', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 4, last_post_preview: 'Compiling bundle' }),
          member('m-rev', { status: 'review', run_state: 'stopped', rule: 'checkpoint_awaiting_review', last_post_seq: 5, last_post_preview: 'Checking diffs' }),
        ],
        posts: [
          { author: 'm-unread', text: 'Need help on unread handoff' },
          { author: 'm-done', text: '@coordinator [done] Prep shipped' },
          { author: 'm-work', text: 'Compiling bundle' },
          { author: 'm-rev', text: 'Checking diffs' },
        ],
      },
      { language },
      async ({ pane }) => {
        // Zero wait markup anywhere.
        assert.equal(absent(pane, '[data-overview-wait-chips]'), true, 'no wait chips row')
        assert.equal(absent(pane, '[data-wait-chip]'), true, 'no wait chip')
        assert.equal(absent(pane, '[data-running-wait]'), true, 'no Running wait heading')
        assert.equal(absent(pane, '[data-running-wait-row]'), true, 'no Running wait row')

        // Running renders executing tasks only with exact base count.
        const running = section(pane, 'running')
        assert.equal(running !== null, true)
        assert.equal(textOf(running.firstElementChild), `${c.running} 2`)
        const execRows = [...running.querySelectorAll('[data-running-row]')]
        assert.equal(execRows.length, 2)
        assert.equal(taskRowByTitle(running, 'Active build') !== null, true)
        assert.equal(taskRowByTitle(running, 'Review build') !== null, true)

        // Thread 0: non-wait alerts keep exact base Needs attention on thread and every pill.
        const t0 = readThreadState(pane, 'thread-0')
        assert.equal(t0.stateAttr, 'needs_attention')
        assert.equal(t0.text, c.needsAttention)
        assert.equal(t0.tip, c.unreadTip)
        const card0 = pane.querySelector('[data-thread-card="thread-0"]')
        await ensureExpanded(card0, 'thread-0')
        for (const [taskTitle] of nonWaitTasks) {
          const pill = readTaskPill(card0, taskTitle)
          assert.equal(pill.status, 'needs_attention', `${taskTitle} data-status`)
          assert.equal(pill.text, c.needsAttention, `${taskTitle} pill keeps ${c.needsAttention}`)
        }

        // queued_partial ('Queued') vs all-queued ('Not started') preserved.
        const t1 = readThreadState(pane, 'thread-1')
        assert.equal(t1.stateAttr, 'queued')
        assert.equal(t1.text, c.queued, 'queued_partial label preserved')
        const t2 = readThreadState(pane, 'thread-2')
        assert.equal(t2.stateAttr, 'queued')
        assert.equal(t2.text, c.notStarted, 'all-queued Not started label preserved')

        // Now vs Last update preserved.
        assert.equal(readThreadState(pane, 'thread-3').stateAttr, 'moving')
        assert.equal(readThreadPreviewLabel(pane, 'thread-3'), c.now, 'Now label preserved on moving thread')
        assert.equal(readThreadState(pane, 'thread-4').stateAttr, 'done')
        assert.equal(readThreadPreviewLabel(pane, 'thread-4'), c.lastUpdate, 'Last update label preserved on done thread')
      },
    )
  })
}

// -- 9. Running card executing-group boundary and ARIA groups -------------------------------------

function readHeadingStyle(el) {
  if (!el) return null
  return {
    tag: el.tagName,
    role: el.getAttribute('role'),
    id: el.getAttribute('id') ?? '',
    text: textOf(el),
    borderTop: el.style.borderTop ?? '',
    textTransform: el.style.textTransform ?? '',
    fontSize: el.style.fontSize ?? '',
    fontWeight: el.style.fontWeight ?? '',
    letterSpacing: el.style.letterSpacing ?? '',
    color: el.style.color ?? '',
  }
}

function resolveAriaLabelledBy(el, root) {
  const raw = (el.getAttribute('aria-labelledby') ?? '').trim()
  if (!raw) {
    return {
      labelledBy: '',
      ids: [],
      uniqueInDoc: false,
      insideGroup: false,
      headingRoles: [],
      headingTags: [],
      name: '',
    }
  }
  const ids = raw.split(/\s+/).filter(Boolean)
  const allWithId = [...root.ownerDocument.querySelectorAll('[id]')]
  const matchesPerId = ids.map((id) => allWithId.filter((node) => node.id === id))
  const uniqueInDoc = matchesPerId.length > 0 && matchesPerId.every((matches) => matches.length === 1)
  const nodes = uniqueInDoc ? matchesPerId.map((matches) => matches[0]) : []
  return {
    labelledBy: raw,
    ids,
    uniqueInDoc,
    insideGroup: uniqueInDoc && nodes.every((node) => el.contains(node)),
    headingRoles: nodes.map((node) => node.getAttribute('role')),
    headingTags: nodes.map((node) => node.tagName),
    name: uniqueInDoc ? nodes.map(textOf).join(' ').replace(/\s+/g, ' ').trim() : '',
  }
}

function readRunningGroups(running) {
  return [...running.querySelectorAll('[role="group"]')].map((group) => {
    const aria = resolveAriaLabelledBy(group, running)
    const waitHeads = [...group.querySelectorAll('[data-running-wait]')]
    const execHeads = [...group.querySelectorAll('[data-running-exec]')]
    const rowTitle = (row) => row.querySelector('span[title]')?.getAttribute('title') ?? null
    return {
      ...aria,
      waitHeadings: waitHeads.map(textOf),
      waitHeadingIds: waitHeads.map((el) => el.getAttribute('id') ?? ''),
      execHeadings: execHeads.map(textOf),
      execHeadingIds: execHeads.map((el) => el.getAttribute('id') ?? ''),
      waitRowTitles: [...group.querySelectorAll('[data-running-wait-row]')].map(rowTitle),
      execRowTitles: [...group.querySelectorAll('[data-running-row]')].map(rowTitle),
      nestedGroupCount: group.querySelectorAll('[role="group"]').length,
    }
  })
}

function sortedNonStyleAttrs(el) {
  return [...el.attributes]
    .filter((attr) => attr.name !== 'style')
    .map((attr) => [attr.name, attr.value])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

function describeNoWaitRunningDom(running) {
  const directChildren = [...running.children]
  const execRows = [...running.querySelectorAll('[data-running-row]')]
  return {
    tag: running.tagName,
    attrs: sortedNonStyleAttrs(running),
    childCount: directChildren.length,
    head:
      directChildren[0] == null
        ? null
        : {
            tag: directChildren[0].tagName,
            attrs: sortedNonStyleAttrs(directChildren[0]),
            text: textOf(directChildren[0]),
            childSpecs: [...directChildren[0].children].map((child) => [child.tagName, sortedNonStyleAttrs(child)]),
          },
    rows: directChildren.slice(1).map((child) => ({
      tag: child.tagName,
      attrs: sortedNonStyleAttrs(child),
      childTags: [...child.children].map((node) => node.tagName),
      title: child.querySelector('span[title]')?.getAttribute('title') ?? null,
      owner: child.querySelector('[data-owner-chip]')?.getAttribute('data-owner-chip') ?? null,
      status: child.querySelector('[data-status]')?.getAttribute('data-status') ?? null,
      divided: child.style.borderTop.includes('1px solid'),
      previewSeq: child.querySelector('[data-preview-seq]')?.getAttribute('data-preview-seq') ?? null,
    })),
    everyExecRowIsDirectChild: execRows.every((row) => row.parentElement === running),
    roleCount: running.querySelectorAll('[role]').length,
    groupCount: running.querySelectorAll('[role="group"]').length,
    headingCount: running.querySelectorAll('[role="heading"]').length,
    labelledByCount: running.querySelectorAll('[aria-labelledby]').length,
    idCount: running.querySelectorAll('[id]').length,
    waitHeadingCount: running.querySelectorAll('[data-running-wait]').length,
    execHeadingCount: running.querySelectorAll('[data-running-exec]').length,
    waitRowCount: running.querySelectorAll('[data-running-wait-row]').length,
    execRowCount: execRows.length,
  }
}

for (const [language, c] of LOCALES) {
  test(`${language}: Running card separates executing tasks into their own ARIA group and heading after wait groups`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Separate wait groups and executing tasks',
          threads: [
            {
              title: 'Release',
              tasks: [
                { title: 'Verify webhook retry', owner: 'impl-1' },
                { title: 'Clarify schema split', owner: 'impl-2' },
                { title: 'Check retry cap', owner: 'impl-3' },
                { title: 'Build parser', owner: 'runner' },
                { title: 'Audit edge cases', owner: 'reviewer' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2, last_post_preview: 'Need timeout answer' }),
          waiter('impl-2', ['editor', 'alpha'], { evidence_seq: 3, last_post_seq: 3, last_post_preview: 'Asked both owners' }),
          waiter('impl-3', ['verifier'], { evidence_seq: 4, last_post_seq: 4, last_post_preview: 'Waiting for cap value' }),
          member('runner', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 5, last_post_preview: 'Streaming parser' }),
          member('reviewer', { status: 'review', run_state: 'stopped', rule: 'checkpoint_awaiting_review', last_post_seq: 6, last_post_preview: 'Auditing cases' }),
          idleWorker('verifier'),
          idleWorker('editor'),
          idleWorker('alpha'),
        ],
      },
      { language },
      async ({ pane }) => {
        const running = section(pane, 'running')
        assert.equal(running !== null, true, 'Running card rendered')
        assert.equal(textOf(running.firstElementChild), `${c.running} 2`, 'head count stays 2 (excludes waiting tasks)')

        const groups = readRunningGroups(running)
        assert.deepEqual(
          groups.map((g) => g.name),
          [c.waitingOn('@verifier'), c.waitingOn('@editor, @alpha'), c.running],
          'Running card renders two wait ARIA groups followed by a distinct executing ARIA group',
        )

        for (const [idx, group] of groups.entries()) {
          assert.equal(group.uniqueInDoc, true, `group ${idx}: aria-labelledby resolves to a unique element`)
          assert.equal(group.insideGroup, true, `group ${idx}: labelled heading sits inside its group`)
          assert.equal(group.ids.length, 1, `group ${idx}: aria-labelledby references one heading id`)
          assert.deepEqual(group.headingRoles, ['heading'], `group ${idx}: heading carries role="heading"`)
          assert.deepEqual(group.headingTags, ['DIV'], `group ${idx}: heading is a DIV`)
          assert.equal(group.nestedGroupCount, 0, `group ${idx}: no nested [role="group"]`)
        }
        assert.equal(new Set(groups.map((g) => g.labelledBy)).size, 3, 'every group heading has a distinct id')

        // Wait group 1: @verifier only, zero executing tasks.
        assert.deepEqual(groups[0].waitHeadings, [c.waitingOn('@verifier')])
        assert.deepEqual(groups[0].waitHeadingIds, [groups[0].labelledBy])
        assert.deepEqual(groups[0].execHeadings, [])
        assert.deepEqual(groups[0].waitRowTitles, ['Verify webhook retry', 'Check retry cap'])
        assert.deepEqual(groups[0].execRowTitles, [])

        // Wait group 2: @editor, @alpha only, zero executing tasks.
        assert.deepEqual(groups[1].waitHeadings, [c.waitingOn('@editor, @alpha')])
        assert.deepEqual(groups[1].waitHeadingIds, [groups[1].labelledBy])
        assert.deepEqual(groups[1].execHeadings, [])
        assert.deepEqual(groups[1].waitRowTitles, ['Clarify schema split'])
        assert.deepEqual(groups[1].execRowTitles, [])

        // Executing group: Running / Em execução only, containing both executing tasks and zero wait rows.
        assert.deepEqual(groups[2].waitHeadings, [])
        assert.deepEqual(groups[2].execHeadings, [c.running])
        assert.deepEqual(groups[2].execHeadingIds, [groups[2].labelledBy])
        assert.deepEqual(groups[2].waitRowTitles, [])
        assert.deepEqual(groups[2].execRowTitles, ['Build parser', 'Audit edge cases'])

        // Executing heading shares the wait headings' divider/eyebrow styling and DIV role="heading" contract.
        const waitHeadEls = [...running.querySelectorAll('[data-running-wait]')]
        const execHeadEls = [...running.querySelectorAll('[data-running-exec]')]
        assert.equal(waitHeadEls.length, 2, 'two wait headings')
        assert.equal(execHeadEls.length, 1, 'one executing heading')
        const waitStyle = readHeadingStyle(waitHeadEls[0])
        const execStyle = readHeadingStyle(execHeadEls[0])
        assert.equal(execStyle.tag, 'DIV')
        assert.equal(execStyle.role, 'heading')
        assert.equal(execStyle.id.length > 0, true, 'executing heading has a non-empty id')
        assert.equal(execStyle.text, c.running)
        assert.equal(
          execStyle.borderTop.includes('1px solid'),
          true,
          `executing heading carries divider borderTop (got "${execStyle.borderTop}")`,
        )
        assert.equal(execStyle.textTransform, 'uppercase', 'executing heading uses uppercase eyebrow style')
        assert.deepEqual(
          {
            borderTop: execStyle.borderTop,
            textTransform: execStyle.textTransform,
            fontSize: execStyle.fontSize,
            fontWeight: execStyle.fontWeight,
            letterSpacing: execStyle.letterSpacing,
            color: execStyle.color,
          },
          {
            borderTop: waitStyle.borderTop,
            textTransform: waitStyle.textTransform,
            fontSize: waitStyle.fontSize,
            fontWeight: waitStyle.fontWeight,
            letterSpacing: waitStyle.letterSpacing,
            color: waitStyle.color,
          },
          'executing heading matches wait heading divider/eyebrow styling',
        )

        // Exact DOM separation and order: wait groups -> executing heading -> executing rows.
        const groupEls = [...running.querySelectorAll('[role="group"]')]
        const firstWaitGroup = groupEls[0]
        const lastWaitGroup = groupEls[1]
        const execGroup = groupEls[2]
        const execHeadingEl = execHeadEls[0]
        const lastWaitRow = taskRowByTitle(running, 'Clarify schema split')
        const rowE1 = taskRowByTitle(running, 'Build parser')
        const rowE2 = taskRowByTitle(running, 'Audit edge cases')
        assert.equal(firstWaitGroup.contains(execHeadingEl), false, 'executing heading is outside wait group 1')
        assert.equal(lastWaitGroup.contains(execHeadingEl), false, 'executing heading is outside the last wait group')
        assert.equal(firstWaitGroup.contains(rowE1) || firstWaitGroup.contains(rowE2), false, 'executing tasks sit outside wait group 1')
        assert.equal(lastWaitGroup.contains(rowE1) || lastWaitGroup.contains(rowE2), false, 'executing tasks sit outside the last wait group')
        assert.equal(execGroup.contains(execHeadingEl), true, 'executing heading sits inside the executing group')
        assert.equal(execGroup.contains(rowE1) && execGroup.contains(rowE2), true, 'executing tasks sit inside the executing group')
        assert.equal(isBefore(lastWaitGroup, execGroup), true, 'executing group follows the last wait group in DOM order')
        assert.equal(isBefore(lastWaitGroup, execHeadingEl), true, 'executing heading sits after the last wait group')
        assert.equal(isBefore(lastWaitRow, execHeadingEl), true, 'executing heading sits after the last waiting row')
        assert.equal(isBefore(execHeadingEl, rowE1), true, 'executing heading sits before the first executing row')
        assert.equal(isBefore(rowE1, rowE2), true, 'executing rows keep their order')
      },
    )
  })

  test(`${language}: Running card waits-only control renders only wait ARIA groups with count 0 and no executing heading`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'Waiting-only Running ARIA groups',
          threads: [
            {
              title: 'Release',
              tasks: [
                { title: 'Confirm release flag', owner: 'impl-1' },
                { title: 'Ship build artifact', owner: 'done-1' },
                { title: 'Prepare flag notes', owner: 'verifier' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2, last_post_preview: 'Confirm flag value?' }),
          member('done-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3 }),
          idleWorker('verifier', { last_post_seq: 1 }),
        ],
      },
      { language },
      async ({ pane }) => {
        const running = section(pane, 'running')
        assert.equal(running !== null, true, 'Running card rendered for waits-only swarm')
        assert.equal(textOf(running.firstElementChild), `${c.running} 0`, 'head count reads 0')
        assert.equal(absent(running, '[data-running-exec]'), true, 'no executing heading when zero executing tasks exist')
        assert.equal(running.querySelectorAll('[data-running-row]').length, 0, 'zero executing rows')
        assert.equal(running.querySelectorAll('[data-running-wait-row]').length, 1, 'one waiting row')

        const groups = readRunningGroups(running)
        assert.deepEqual(
          groups.map((g) => g.name),
          [c.waitingOn('@verifier')],
          'only the wait ARIA group renders (no Running / Em execução group)',
        )
        assert.equal(
          groups.some((g) => g.name === c.running),
          false,
          'no group carries the executing accessible name',
        )
        assert.equal(groups[0].uniqueInDoc, true, 'wait group aria-labelledby resolves uniquely')
        assert.equal(groups[0].insideGroup, true, 'wait heading sits inside its group')
        assert.equal(groups[0].ids.length, 1)
        assert.deepEqual(groups[0].headingRoles, ['heading'])
        assert.deepEqual(groups[0].headingTags, ['DIV'])
        assert.deepEqual(groups[0].waitHeadings, [c.waitingOn('@verifier')])
        assert.deepEqual(groups[0].waitHeadingIds, [groups[0].labelledBy])
        assert.deepEqual(groups[0].execHeadings, [])
        assert.deepEqual(groups[0].waitRowTitles, ['Confirm release flag'])
        assert.deepEqual(groups[0].execRowTitles, [])
        assert.equal(groups[0].nestedGroupCount, 0)
      },
    )

    // Filtering a mixed Swarm down to a waiting worker switches Running to waits-only (no executing group);
    // filtering to an executing worker drops all group/heading markup.
    await withOverview(
      {
        plan: {
          goal: 'Filter mixed Running card',
          threads: [
            {
              title: 'Release',
              tasks: [
                { title: 'Confirm release flag', owner: 'impl-1' },
                { title: 'Run smoke checks', owner: 'runner' },
              ],
            },
          ],
        },
        members: [
          lead(),
          waiter('impl-1', ['verifier'], { evidence_seq: 2, last_post_seq: 2 }),
          member('runner', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 3, last_post_preview: 'Running smoke checks' }),
          idleWorker('verifier', { last_post_seq: 1 }),
        ],
      },
      { language },
      async ({ pane }) => {
        await click(pane.querySelector('[data-team-tile="impl-1"]'))
        const waitsOnly = section(pane, 'running')
        assert.equal(waitsOnly !== null, true, 'Running stays visible for filtered waiting worker')
        assert.equal(textOf(waitsOnly.firstElementChild), `${c.running} 0`)
        assert.equal(absent(waitsOnly, '[data-running-exec]'), true, 'filtered waits-only omits executing heading')
        assert.deepEqual(
          readRunningGroups(waitsOnly).map((g) => g.name),
          [c.waitingOn('@verifier')],
          'filtered waits-only renders only the wait ARIA group',
        )

        await click(pane.querySelector('[data-team-tile="runner"]'))
        const execOnly = section(pane, 'running')
        assert.equal(execOnly !== null, true, 'Running stays visible for filtered executing worker')
        assert.equal(textOf(execOnly.firstElementChild), `${c.running} 1`)
        assert.equal(absent(execOnly, '[role="group"]'), true, 'filtered executing-only has no ARIA group')
        assert.equal(absent(execOnly, '[role="heading"]'), true, 'filtered executing-only has no subheading')
        assert.equal(absent(execOnly, '[data-running-wait]'), true)
        assert.equal(absent(execOnly, '[data-running-exec]'), true)
      },
    )
  })

  test(`${language}: Running card no-waits control renders identical base DOM with no ARIA group or subheading markup`, async () => {
    await withOverview(
      {
        plan: {
          goal: 'No-waits Running base DOM parity',
          threads: [
            {
              title: 'Active track',
              tasks: [
                { title: 'Active build', owner: 'm-work' },
                { title: 'Review build', owner: 'm-rev' },
                { title: 'Check unread handoff', owner: 'm-unread' },
                { title: 'Check retired waiter', owner: 'm-ret' },
              ],
            },
          ],
        },
        members: [
          lead(),
          member('m-work', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: 4, last_post_preview: 'Compiling bundle' }),
          member('m-rev', { status: 'review', run_state: 'stopped', rule: 'checkpoint_awaiting_review', last_post_seq: 5, last_post_preview: 'Checking diffs' }),
          attnWorker('m-unread', 'ended_with_unread', { last_post_seq: 2 }),
          waiter('m-ret', ['m-work'], { run_state: 'killed', killed_at: null, evidence_seq: 3, last_post_seq: 3 }),
        ],
        posts: [
          { author: 'm-unread', text: 'Need help on unread handoff' },
          { author: 'm-work', text: 'Compiling bundle' },
          { author: 'm-rev', text: 'Checking diffs' },
        ],
      },
      { language },
      async ({ pane }) => {
        const running = section(pane, 'running')
        assert.equal(running !== null, true, 'Running card rendered')
        assert.equal(absent(running, '[role="group"]'), true, 'no [role="group"] when no waits exist')
        assert.equal(absent(running, '[role="heading"]'), true, 'no [role="heading"] when no waits exist')
        assert.equal(absent(running, '[data-running-wait]'), true, 'no [data-running-wait] when no waits exist')
        assert.equal(absent(running, '[data-running-exec]'), true, 'no [data-running-exec] when no waits exist')
        assert.equal(absent(running, '[data-running-wait-row]'), true, 'no [data-running-wait-row] when no waits exist')

        assert.deepEqual(
          describeNoWaitRunningDom(running),
          {
            tag: 'SECTION',
            attrs: [['data-overview-section', 'running']],
            childCount: 3,
            head: {
              tag: 'DIV',
              attrs: [],
              text: `${c.running} 2`,
              childSpecs: [
                ['SPAN', [['aria-hidden', 'true']]],
                ['SPAN', []],
              ],
            },
            rows: [
              {
                tag: 'DIV',
                attrs: [['data-running-row', '']],
                childTags: ['SPAN', 'DIV', 'DIV'],
                title: 'Active build',
                owner: 'm-work',
                status: null,
                divided: true,
                previewSeq: '4',
              },
              {
                tag: 'DIV',
                attrs: [['data-running-row', '']],
                childTags: ['SPAN', 'DIV', 'DIV'],
                title: 'Review build',
                owner: 'm-rev',
                status: 'review',
                divided: true,
                previewSeq: '5',
              },
            ],
            everyExecRowIsDirectChild: true,
            roleCount: 0,
            groupCount: 0,
            headingCount: 0,
            labelledByCount: 0,
            idCount: 0,
            waitHeadingCount: 0,
            execHeadingCount: 0,
            waitRowCount: 0,
            execRowCount: 2,
          },
          'Running card DOM structure is identical to base c3124c9 when zero proven waits exist',
        )
      },
    )
  })
}
