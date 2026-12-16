// Members tab in groups (Lead + ACTIVE / STANDING BY / RETIRED or TEAM / RETIRED),
// search filter, state words with waiting_on & rule tooltips, row anatomy, preview outside Board
// window, Last post #N focus, and narrow-width layout safety.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  act,
  button,
  cleanup,
  click,
  hasButton,
  member,
  memberRow,
  openMembers,
  openPane,
  run,
  settle,
  setup,
  textOf,
} from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'

const groupEl = (pane, key) => pane.querySelector(`[data-member-group="${key}"]`)
const groupNames = (pane) => [...pane.querySelectorAll('[data-member-group]')].map((el) => el.getAttribute('data-member-group'))
const rowsIn = (root) => [...(root?.querySelectorAll('[data-member-row]') ?? [])].map((el) => el.getAttribute('data-member-row'))

const searchInput = (pane) =>
  pane.querySelector(
    'input[aria-label="Search Members"], input[aria-label="Buscar Membros"], input[placeholder="Search Members"], input[placeholder="Buscar Membros"], input[type="search"]',
  )

async function typeInto(input, value) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}

function isUppercase(el, stopAt) {
  if (!el) return false
  const text = textOf(el)
  if (!text) return false
  if (text === text.toUpperCase() && text !== text.toLowerCase()) return true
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

function isDimmed(el, stopAt) {
  let cur = el
  while (cur) {
    const op = cur.style?.opacity
    if (op !== '' && op !== undefined && Number(op) < 1) return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

function hasMonoFont(el, stopAt) {
  let cur = el
  while (cur) {
    if (/--dt-font-mono|monospace/.test(cur.style?.fontFamily ?? '')) return true
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return false
}

/** Smallest element under `root` whose trimmed text matches `pattern`. */
function exactBox(root, pattern) {
  if (!root) return null
  const matches = [...root.querySelectorAll('*')].filter((el) => pattern.test(textOf(el)))
  return matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] ?? null
}

/** Whether a 1px hairline border or separator sits between `lead` and `firstGroup`. */
function hasHairlineBetween(pane, lead, firstGroup) {
  if (!lead || !firstGroup) return false
  const hasBorder = (val) => typeof val === 'string' && /1px\s+solid\s+var\(--/.test(val)
  for (let cur = lead; cur && cur !== pane; cur = cur.parentElement) {
    if (hasBorder(cur.style?.borderBottom)) return true
  }
  for (let cur = firstGroup; cur && cur !== pane; cur = cur.parentElement) {
    if (hasBorder(cur.style?.borderTop)) return true
  }
  for (const el of pane.querySelectorAll('hr, div, span')) {
    const afterLead = Boolean(lead.compareDocumentPosition(el) & 4) && !lead.contains(el)
    const beforeGroup = Boolean(el.compareDocumentPosition(firstGroup) & 4) && !firstGroup.contains(el)
    if (!afterLead || !beforeGroup) continue
    if (
      el.tagName === 'HR' ||
      hasBorder(el.style?.borderTop) ||
      hasBorder(el.style?.borderBottom) ||
      (el.style?.height === '1px' && /var\(--/.test(el.style?.background ?? ''))
    ) {
      return true
    }
  }
  return false
}

/** Find a small circular status dot sibling inside the Ant tile container. */
function tileStatusDot(row) {
  const ant = row?.querySelector('[data-ant]')
  const wrap = ant?.parentElement
  if (!wrap) return null
  return (
    [...wrap.children].find(
      (child) =>
        child !== ant &&
        child.getAttribute('aria-hidden') === 'true' &&
        /50%|999/.test(child.style?.borderRadius ?? '') &&
        /var\(--/.test(child.style?.background ?? ''),
    ) ?? null
  )
}

const allRunStatesRoster = [
  member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'lead_active' }),
  member('w-run', { run_state: 'running', status: 'working', rule: 'run_state == running', subagent_id: 'sa-run' }),
  member('w-start', { run_state: 'starting', status: 'working', rule: 'run_state == starting', subagent_id: 'sa-start' }),
  member('w-plan', { run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
  member('w-stop', { run_state: 'stopped', status: 'idle', rule: 'run_ended', subagent_id: 'sa-stop' }),
  member('w-unk', { run_state: 'unknown', status: 'idle', rule: 'run_unknown', subagent_id: 'sa-unk' }),
  member('w-kill', { run_state: 'killed', status: 'done', rule: 'killed_member', subagent_id: 'sa-kill', last_post_seq: 1 }),
]

// -- 1. Roster groups and Retired disclosure ------------------------------------------------------

test('active Swarm groups every run_state into ACTIVE, STANDING BY, and RETIRED with Lead alone at top separated by a hairline', async () => {
  const { pane } = await openMembers({ swarm: { state: 'active', members: allRunStatesRoster } })

  const lead = memberRow(pane, 'coordinator')
  assert.equal(lead !== null, true, 'Lead row is rendered')
  assert.equal(lead.closest('[data-member-group]') === null, true, 'Lead sits outside the worker groups')
  const queen = lead.querySelector('[data-ant]')
  assert.equal(queen?.getAttribute('data-ant'), 'queen')
  assert.deepEqual([queen?.style.width, queen?.style.height], ['50px', '44px'])

  assert.deepEqual(groupNames(pane), ['active', 'standingBy', 'retired'])
  const active = groupEl(pane, 'active')
  const standingBy = groupEl(pane, 'standingBy')
  const retired = groupEl(pane, 'retired')

  assert.equal(Boolean(lead.compareDocumentPosition(active) & 4), true, 'Lead sits above the first group')
  assert.equal(hasHairlineBetween(pane, lead, active), true, 'hairline separates Lead from groups')

  assert.deepEqual(rowsIn(active), ['w-run', 'w-start'])
  assert.deepEqual(rowsIn(standingBy), ['w-plan', 'w-stop', 'w-unk'])

  const activeHeading = exactBox(active, /active/i)
  assert.equal(activeHeading !== null, true, 'ACTIVE heading')
  assert.equal(isUppercase(activeHeading, active), true, 'ACTIVE heading is uppercase')
  assert.match(textOf(active), /\b2\b/, 'ACTIVE count is 2')

  const standingHeading = exactBox(standingBy, /standing by/i)
  assert.equal(standingHeading !== null, true, 'STANDING BY heading')
  assert.equal(isUppercase(standingHeading, standingBy), true, 'STANDING BY heading is uppercase')
  assert.match(textOf(standingBy), /\b3\b/, 'STANDING BY count is 3')

  // Retired starts collapsed behind a chevron button.
  const retiredToggle = retired.querySelector('button[aria-expanded]')
  assert.equal(retiredToggle !== null, true, 'Retired has a chevron disclosure button')
  assert.equal(retiredToggle.getAttribute('aria-expanded'), 'false', 'Retired starts collapsed')
  assert.equal(retiredToggle.querySelector('svg') !== null, true, 'chevron icon is an inline svg')
  assert.match(textOf(retiredToggle), /retired/i)
  assert.match(textOf(retiredToggle), /\b1\b/, 'Retired count is 1')
  assert.equal(isUppercase(exactBox(retiredToggle, /retired/i) ?? retiredToggle, retired), true, 'RETIRED heading is uppercase')
  assert.deepEqual(rowsIn(retired), [], 'collapsed Retired hides its rows')
  assert.equal(memberRow(pane, 'w-kill') === null, true)

  // Expanding Retired shows rows with a dimmed handle, retired ant pose and Retired state word (never Done).
  await click(retiredToggle)
  assert.equal(retiredToggle.getAttribute('aria-expanded'), 'true', 'Retired opens on click')
  assert.deepEqual(rowsIn(retired), ['w-kill'])
  const killedRow = memberRow(pane, 'w-kill')
  assert.equal(killedRow.style.opacity, '', 'retired row itself is not dimmed')
  assert.equal(exactBox(killedRow, /^@w-kill$/)?.style.opacity, '0.65', 'retired handle is dimmed')
  for (const sel of ['[data-status]', 'button[aria-label="Last post #1"]', 'button[aria-label="Transcript for @w-kill"]']) {
    const el = killedRow.querySelector(sel)
    assert.equal(el !== null && !isDimmed(el, killedRow), true, `${sel} keeps its ink in a retired row`)
  }
  assert.equal(killedRow.querySelector('[data-ant]')?.getAttribute('data-ant-pose'), 'retired')
  assert.equal(killedRow.querySelector('[data-ant] svg')?.style.opacity, '0.5', 'the ant keeps its own retired dimming')
  const stopRow = memberRow(pane, 'w-stop')
  const stopHandle = exactBox(stopRow, /^@w-stop$/)
  assert.equal(stopHandle !== null && !isDimmed(stopHandle, stopRow), true, 'a Standing by handle is not dimmed')
  assert.equal(textOf(killedRow.querySelector('[data-status]')), 'Retired')
  assert.equal(textOf(killedRow).includes('Done'), false, 'killed Member never reads Done')

  // Clicking again collapses Retired back.
  await click(retiredToggle)
  assert.equal(retiredToggle.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(rowsIn(retired), [])
})

test('empty groups are omitted in an active Swarm', async () => {
  const { pane } = await openMembers({
    swarm: {
      state: 'active',
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('w-run', { run_state: 'running', status: 'working' }),
      ],
    },
  })
  assert.deepEqual(groupNames(pane), ['active'])
  assert.equal(absent(pane, '[data-member-group="standingBy"]'), true)
  assert.equal(absent(pane, '[data-member-group="retired"]'), true)
  assert.equal(absent(pane, '[data-member-group="team"]'), true)
  await cleanup()

  const { pane: onlyRetired } = await openMembers({
    swarm: {
      state: 'active',
      members: [
        member('coordinator', { role: 'coordinator', status: 'done', run_state: 'stopped' }),
        member('w-kill', { run_state: 'killed', status: 'done' }),
      ],
    },
  })
  assert.deepEqual(groupNames(onlyRetired), ['retired'])
  assert.equal(absent(onlyRetired, '[data-member-group="active"]'), true)
  assert.equal(absent(onlyRetired, '[data-member-group="standingBy"]'), true)
})

for (const state of ['closed', 'abandoned']) {
  test(`${state} Swarm merges non-killed workers into TEAM and keeps RETIRED collapsed`, async () => {
    const { pane } = await openMembers({ swarm: { state, members: allRunStatesRoster } })
    const lead = memberRow(pane, 'coordinator')
    assert.equal(lead !== null, true, 'Lead remains at top')
    assert.equal(lead.closest('[data-member-group]') === null, true)

    assert.deepEqual(groupNames(pane), ['team', 'retired'])
    assert.equal(absent(pane, '[data-member-group="active"]'), true)
    assert.equal(absent(pane, '[data-member-group="standingBy"]'), true)

    const team = groupEl(pane, 'team')
    const teamHeading = exactBox(team, /team/i)
    assert.equal(teamHeading !== null, true, 'TEAM heading')
    assert.equal(isUppercase(teamHeading, team), true, 'TEAM heading is uppercase')
    assert.match(textOf(team), /\b5\b/, 'TEAM count is 5')
    assert.deepEqual(rowsIn(team), ['w-run', 'w-start', 'w-plan', 'w-stop', 'w-unk'])

    const retired = groupEl(pane, 'retired')
    const toggle = retired.querySelector('button[aria-expanded]')
    assert.equal(toggle?.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(rowsIn(retired), [])
    await click(toggle)
    assert.deepEqual(rowsIn(retired), ['w-kill'])
  })
}

test('pt-BR translates group headings for active and closed Swarms', async () => {
  const { pane } = await openMembers({ language: 'pt-BR', swarm: { state: 'active', members: allRunStatesRoster } })
  const active = groupEl(pane, 'active')
  const standingBy = groupEl(pane, 'standingBy')
  const retired = groupEl(pane, 'retired')
  assert.equal(isUppercase(exactBox(active, /ativos/i), active), true, 'ATIVOS heading')
  assert.equal(isUppercase(exactBox(standingBy, /em espera/i), standingBy), true, 'EM ESPERA heading')
  assert.equal(isUppercase(exactBox(retired, /encerrados/i), retired), true, 'ENCERRADOS heading')
  await cleanup()

  const { pane: closedPane } = await openMembers({ language: 'pt-BR', swarm: { state: 'closed', members: allRunStatesRoster } })
  const team = groupEl(closedPane, 'team')
  const closedRetired = groupEl(closedPane, 'retired')
  assert.equal(isUppercase(exactBox(team, /equipe/i), team), true, 'EQUIPE heading')
  assert.equal(isUppercase(exactBox(closedRetired, /encerrados/i), closedRetired), true, 'ENCERRADOS heading')
})

// -- 2. Search Members ----------------------------------------------------------------------------

test('Search Members filters Lead and groups by handle, role, and Plan task, and reveals matching Retired rows', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { role: 'worker', run_state: 'running', status: 'working' }),
    member('ver-1', { role: 'verifier', run_state: 'stopped', status: 'idle' }),
    member('sc-1', { role: 'scout', run_state: 'planned', status: 'queued' }),
    member('old-1', { role: 'worker', run_state: 'killed', status: 'done' }),
  ]
  const plan = {
    tasks: {
      'impl-1': 'Build payment parser',
      'ver-1': 'Check edge cases',
      'old-1': 'Legacy migration script',
    },
  }
  const { pane } = await openMembers({ swarm: { members, plan } })

  const input = searchInput(pane)
  assert.equal(input !== null, true, 'Search Members input is rendered')
  const label = input.getAttribute('aria-label') || input.getAttribute('placeholder') || ''
  assert.equal(label, 'Search Members')

  // Filter by handle.
  await typeInto(input, 'impl-1')
  assert.deepEqual(rowsIn(pane), ['impl-1'])
  assert.deepEqual(groupNames(pane), ['active'])

  // Filter by Lead handle.
  await typeInto(input, 'coordinator')
  assert.deepEqual(rowsIn(pane), ['coordinator'])
  assert.deepEqual(groupNames(pane), [])

  // Filter by role code.
  await typeInto(input, 'verifier')
  assert.deepEqual(rowsIn(pane), ['ver-1'])
  assert.deepEqual(groupNames(pane), ['standingBy'])

  // Filter by Plan task (case-insensitive).
  await typeInto(input, 'PAYMENT')
  assert.deepEqual(rowsIn(pane), ['impl-1'])

  // Filter matching a collapsed Retired member reveals it automatically.
  await typeInto(input, 'migration')
  assert.deepEqual(rowsIn(pane), ['old-1'])
  assert.deepEqual(groupNames(pane), ['retired'])

  // No matches omits Lead and all groups.
  await typeInto(input, 'zzz-nothing-matches')
  assert.deepEqual(rowsIn(pane), [])
  assert.deepEqual(groupNames(pane), [])

  // Clearing search restores Lead, groups, and collapsed Retired state.
  await typeInto(input, '')
  assert.equal(memberRow(pane, 'coordinator') !== null, true)
  assert.deepEqual(groupNames(pane), ['active', 'standingBy', 'retired'])
  assert.equal(groupEl(pane, 'retired')?.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded'), 'false')
  assert.equal(memberRow(pane, 'old-1') === null, true, 'Retired returns to collapsed when search clears')
})

test('pt-BR: Buscar Membros filters by localized role labels as well as role codes', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('ver-1', { role: 'verifier', run_state: 'running', status: 'working' }),
    member('sc-1', { role: 'scout', run_state: 'planned', status: 'queued' }),
  ]
  const { pane } = await openMembers({ language: 'pt-BR', swarm: { members } })
  const input = searchInput(pane)
  assert.equal(input !== null, true, 'Buscar Membros input is rendered')
  const label = input.getAttribute('aria-label') || input.getAttribute('placeholder') || ''
  assert.equal(label, 'Buscar Membros')

  await typeInto(input, 'Explorador')
  assert.deepEqual(rowsIn(pane), ['sc-1'])

  await typeInto(input, 'verificador')
  assert.deepEqual(rowsIn(pane), ['ver-1'])

  await typeInto(input, 'scout')
  assert.deepEqual(rowsIn(pane), ['sc-1'])
})

// -- 3. State words, waiting_on, Lead format, Retired, and rule tooltips --------------------------

for (const [language, words] of [
  [
    'en',
    {
      leadWorking: 'Lead · Working',
      working: 'Working',
      done: 'Done',
      review: 'In review',
      needsAttention: 'Needs attention',
      waitingOne: 'Waiting on @verifier',
      waitingPrefix: 'Waiting on ',
      parked: 'Standing by after a Run',
      notStarted: 'Not started',
      retired: 'Retired',
      rulePrefix: 'Rule: ',
    },
  ],
  [
    'pt-BR',
    {
      leadWorking: 'Lead · Trabalhando',
      working: 'Trabalhando',
      done: 'Concluído',
      review: 'Em revisão',
      needsAttention: 'Precisa de atenção',
      waitingOne: 'Aguardando @verifier',
      waitingPrefix: 'Aguardando ',
      parked: 'Em espera após um Run',
      notStarted: 'Não iniciado',
      retired: 'Encerrado',
      rulePrefix: 'Regra: ',
    },
  ],
]) {
  test(`${language}: every state word, waiting_on, Lead · <state>, and Retired carry their rule tooltip`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'lead_rule' }),
      member('w-work', { run_state: 'running', status: 'working', rule: 'rule_work' }),
      member('w-done', { run_state: 'stopped', status: 'done', rule: 'rule_done' }),
      member('w-rev', { run_state: 'stopped', status: 'review', rule: 'rule_review' }),
      member('w-attn', { run_state: 'stopped', status: 'needs_attention', rule: 'rule_attn', waiting_on: [] }),
      member('w-wait1', { run_state: 'stopped', status: 'needs_attention', rule: 'rule_wait1', waiting_on: ['verifier'] }),
      member('w-wait2', { run_state: 'stopped', status: 'needs_attention', rule: 'rule_wait2', waiting_on: ['impl-1', 'verifier'] }),
      member('w-stop', { run_state: 'stopped', status: 'idle', rule: 'rule_idle' }),
      member('w-queue', { run_state: 'planned', status: 'queued', rule: 'rule_queue' }),
      member('w-kill', { run_state: 'killed', status: 'done', rule: 'rule_killed' }),
    ]
    const { pane } = await openMembers({ language, swarm: { members } })
    const retiredGroup = groupEl(pane, 'retired')
    assert.equal(retiredGroup !== null, true, 'retired group exists')
    const retiredToggle = retiredGroup.querySelector('button[aria-expanded]')
    assert.equal(retiredToggle !== null, true, 'retired toggle exists')
    await click(retiredToggle)

    const assertState = (name, expectedRule, checkText) => {
      const row = memberRow(pane, name)
      assert.equal(row !== null, true, `${name}: row exists`)
      const statusEl = row.querySelector('[data-status]')
      assert.equal(statusEl !== null, true, `${name}: [data-status] exists`)
      const tipEl = statusEl.closest('[data-tip]')
      assert.equal(tipEl !== null, true, `${name}: state word wrapped in Tip`)
      const tip = tipEl.getAttribute('data-tip') ?? ''
      assert.equal(tip.includes(`${words.rulePrefix}${expectedRule}`), true, `${name}: tip "${tip}" carries ${expectedRule}`)
      checkText(textOf(statusEl), textOf(row))
    }

    assertState('coordinator', 'lead_rule', (statusText, rowText) => {
      assert.equal(rowText.includes(words.leadWorking), true, `Lead reads "${words.leadWorking}" in: ${rowText}`)
      assert.equal(statusText.includes(words.working), true, `Lead [data-status] includes "${words.working}": ${statusText}`)
    })
    assertState('w-work', 'rule_work', (s) => assert.equal(s, words.working))
    assertState('w-done', 'rule_done', (s) => assert.equal(s, words.done))
    assertState('w-rev', 'rule_review', (s) => assert.equal(s, words.review))
    assertState('w-attn', 'rule_attn', (s) => assert.equal(s, words.needsAttention))
    assertState('w-wait1', 'rule_wait1', (s, rowText) => {
      assert.equal(s, words.waitingOne)
      assert.equal(rowText.includes(words.needsAttention), false, 'waiting_on replaces Needs attention')
    })
    assertState('w-wait2', 'rule_wait2', (s, rowText) => {
      assert.equal(s.startsWith(words.waitingPrefix), true, `"${s}" starts with "${words.waitingPrefix}"`)
      assert.equal(s.includes('@impl-1') && s.includes('@verifier'), true, `"${s}" names both awaited members`)
      assert.equal(rowText.includes(words.needsAttention), false)
    })
    assertState('w-stop', 'rule_idle', (s) => assert.equal(s, words.parked))
    assertState('w-queue', 'rule_queue', (s) => assert.equal(s, words.notStarted))
    assertState('w-kill', 'rule_killed', (s, rowText) => {
      assert.equal(s, words.retired)
      assert.equal(rowText.includes(words.done), false, 'killed Member never reads Done')
    })
  })
}

// -- 4. Row anatomy, stamps, unread line, Plan task, and action buttons ---------------------------

test('row anatomy: tile status dot, bold @handle, mono stamp, Plan task, ended-with-unread line, and quiet buttons', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', last_post_seq: 1 }),
    member('impl-1', {
      option_hint: 'code',
      run_state: 'running',
      status: 'working',
      subagent_id: 'sa-1',
      last_post_seq: 2,
      last_post_preview: 'Parser tests green',
    }),
    member('impl-2', {
      option_hint: null,
      run_state: 'stopped',
      status: 'needs_attention',
      waiting_on: ['impl-1'],
      subagent_id: 'sa-2',
    }),
    member('verifier', {
      role: 'verifier',
      run_state: 'planned',
      status: 'queued',
    }),
  ]
  const runs = [
    run('impl-1', { subagent_id: 'sa-1', ended_at: 1_800_000_050, end_status: 'completed', ended_with_unread: true }),
    run('impl-1', { subagent_id: 'sa-1', ended_at: 1_800_000_100, end_status: 'completed', ended_with_unread: false }),
    run('impl-2', { subagent_id: 'sa-2', ended_at: 1_800_000_150, end_status: 'completed', ended_with_unread: true }),
  ]
  const plan = { tasks: { 'impl-1': 'Implement token parser', 'verifier': 'Audit edge cases' } }
  const posts = [
    { author: 'coordinator', text: 'Kick-off' },
    { author: 'impl-1', text: 'Parser tests green' },
  ]

  const { env, pane } = await openMembers({ swarm: { members, runs, plan, posts } })

  // Ant tile + status dots (working vs amber for waiting_on / ended_with_unread).
  const impl1Row = memberRow(pane, 'impl-1')
  const impl2Row = memberRow(pane, 'impl-2')
  const verifierRow = memberRow(pane, 'verifier')
  const leadRow = memberRow(pane, 'coordinator')

  const workDot = tileStatusDot(impl1Row)
  assert.equal(workDot !== null, true, 'working member tile has a status dot')
  assert.match(workDot.style.background, /--ui-(accent|success)/, 'working dot uses accent or success token')

  const amberDot = tileStatusDot(impl2Row)
  assert.equal(amberDot !== null, true, 'waiting/unread member tile has an amber status dot')
  assert.equal(amberDot.style.background, ATTENTION, 'amber dot uses attention token')

  // Bold @handle.
  const handleEl = exactBox(impl1Row, /^@impl-1$/)
  assert.equal(handleEl !== null, true, '@impl-1 handle element exists')
  assert.equal(isBold(handleEl), true, '@impl-1 handle is bold')

  // Faint mono stamp: `Route: not recorded yet · 2 Runs · #2` (no `Option:` prefix).
  const seqBtn = button(impl1Row, '#2')
  assert.equal(seqBtn.getAttribute('aria-label'), 'Last post #2')
  const stampText = textOf(seqBtn.parentElement)
  assert.equal(stampText.includes('Route: not recorded yet'), true, `stamp includes route in: ${stampText}`)
  assert.equal(stampText.includes('Option:'), false, `stamp is compact without "Option:" in: ${stampText}`)
  assert.equal(stampText.includes('2 Runs'), true, `stamp includes 2 Runs in: ${stampText}`)
  assert.equal(hasMonoFont(seqBtn.parentElement, impl1Row), true, 'stamp uses monospace font')

  // Member without option_hint or last_post_seq shows singular `1 Run` without stray separators.
  const impl2Text = textOf(impl2Row)
  assert.match(impl2Text, /\b1 Run\b/)
  assert.equal(impl2Text.includes('#'), false)

  // Ended with unread posts: amber line for impl-2 (latest finished Run has ended_with_unread: true),
  // absent for impl-1 (whose latest finished Run has ended_with_unread: false).
  const unreadEl = impl2Row.querySelector('[data-ended-unread]')
  assert.equal(unreadEl !== null, true, 'impl-2 carries [data-ended-unread]')
  assert.equal(textOf(unreadEl), 'Had unread Mentions when its last Run ended')
  assert.equal(absent(impl1Row, '[data-ended-unread]'), true, 'impl-1 latest finished Run had no unread')

  // Line 2: Plan task.
  assert.equal(textOf(impl1Row).includes('Implement token parser'), true, 'impl-1 shows its Plan task')
  assert.equal(textOf(verifierRow).includes('Audit edge cases'), true, 'verifier shows its Plan task')

  // Line 3: Quiet buttons (`Transcript` for every worker including planned; `Lead session` for Lead).
  const impl1Btn = button(impl1Row, 'Transcript')
  assert.equal(impl1Btn.getAttribute('aria-label'), 'Transcript for @impl-1')
  const verifierBtn = button(verifierRow, 'Transcript')
  assert.equal(verifierBtn.getAttribute('aria-label'), 'Transcript for @verifier')

  const leadBtn = button(leadRow, 'Lead session')
  await click(leadBtn)
  assert.deepEqual(env.fake.openedSessions.map((s) => s.sessionId), ['lead-session'])
})

test('pt-BR: row labels, Last post #N aria-label, Transcript aria-label, Lead session, and ended-with-unread are translated', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { option_hint: 'code', run_state: 'stopped', status: 'idle', last_post_seq: 1 }),
  ]
  const runs = [run('impl-1', { ended_at: 1_800_000_100, end_status: 'completed', ended_with_unread: true })]
  const posts = [{ author: 'impl-1', text: 'Progresso parcial' }]
  const { pane } = await openMembers({ language: 'pt-BR', swarm: { members, runs, posts } })

  const impl1Row = memberRow(pane, 'impl-1')
  assert.equal(button(impl1Row, '#1').getAttribute('aria-label'), 'Último post #1')
  assert.equal(button(impl1Row, 'Transcrição').getAttribute('aria-label'), 'Transcrição de @impl-1')
  assert.equal(textOf(impl1Row.querySelector('[data-ended-unread]')), 'Tinha Menções não lidas ao fim do último Run')
  assert.equal(hasButton(memberRow(pane, 'coordinator'), 'Sessão do Lead'), true)
})

test('without host.openSession the Lead row omits Lead session', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const saved = host.openSession
  host.openSession = undefined
  try {
    const { pane } = await openMembers({
      swarm: { members: [member('coordinator', { role: 'coordinator', status: 'working' })] },
    })
    assert.equal(hasButton(memberRow(pane, 'coordinator'), 'Lead session'), false)
  } finally {
    host.openSession = saved
  }
})

// -- 5. Latest Board post preview (Overview fact outside loaded window, fallback, empty) ----------

test('Line 3 uses status.last_post_preview even when outside the loaded Board window, falls back to detail.messages, else Run started · no post yet for a running worker', async () => {
  // 250 posts -> initial tail=200 loads only #51..#250, leaving #3 outside detail.messages.
  const posts = Array.from({ length: 250 }, (_, i) => ({
    author: i === 2 ? 'w-outside' : 'w-loaded',
    text: i === 249 ? 'Latest post inside window' : `post ${i + 1}`,
  }))
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('w-outside', { last_post_seq: 3, last_post_preview: 'Early schema design for parser' }),
    member('w-loaded', { last_post_seq: 250, last_post_preview: null }),
    member('w-none', { last_post_seq: null, last_post_preview: null }),
  ]

  const { pane } = await openMembers({ swarm: { members, posts } })
  assert.equal(textOf(memberRow(pane, 'w-outside')).includes('Early schema design for parser'), true)
  assert.equal(textOf(memberRow(pane, 'w-loaded')).includes('Latest post inside window'), true)
  assert.equal(textOf(memberRow(pane, 'w-none')).includes('Run started · no post yet'), true)
  await cleanup()

  const { pane: ptPane } = await openMembers({
    language: 'pt-BR',
    swarm: { members: [member('w-none', { last_post_seq: null, last_post_preview: null })] },
  })
  assert.equal(textOf(memberRow(ptPane, 'w-none')).includes('Run iniciado · ainda sem post'), true)
})

// -- 6. Clicking #seq opens Board AND moves focus onto that post ----------------------------------

test('clicking #seq opens Board on that post and focuses [data-seq] when the post is already loaded', async () => {
  const members = [member('impl-1', { last_post_seq: 2, last_post_preview: 'Draft ready' })]
  const posts = [
    { author: 'coordinator', text: 'Kick-off' },
    { author: 'impl-1', text: 'Draft ready' },
    { author: 'coordinator', text: 'Thanks' },
  ]
  const { pane } = await openMembers({ swarm: { members, posts } })
  const seqBtn = button(memberRow(pane, 'impl-1'), '#2')
  assert.equal(seqBtn.getAttribute('aria-label'), 'Last post #2')
  seqBtn.focus()
  await click(seqBtn)

  assert.equal(pane.querySelector('[role="tab"][aria-selected="true"] [data-tab-label]')?.textContent, 'Board')
  assert.equal(pane.querySelector('[data-seq="2"]')?.getAttribute('data-focused'), 'true')
  assert.equal(document.activeElement?.getAttribute('data-seq'), '2', 'focus lands on post #2')
})

test('clicking #seq focuses [data-seq] after jumpTo fetches earlier pages for an unloaded post', async () => {
  // 230 posts -> initial detail loads #31..#230; #3 requires jumpTo pagination.
  const posts = Array.from({ length: 230 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  const members = [member('impl-1', { last_post_seq: 3, last_post_preview: 'post 3' })]
  const { env, pane } = await openMembers({ swarm: { members, posts } })

  const seqBtn = button(memberRow(pane, 'impl-1'), '#3')
  seqBtn.focus()
  await click(seqBtn)
  await env.tick()
  await settle()

  assert.equal(pane.querySelector('[role="tab"][aria-selected="true"] [data-tab-label]')?.textContent, 'Board')
  assert.equal(pane.querySelector('[data-seq="3"]')?.getAttribute('data-focused'), 'true')
  assert.equal(document.activeElement?.getAttribute('data-seq'), '3', 'focus lands on fetched post #3')
})

// -- 7. Layout safety at 380 px and 360 px --------------------------------------------------------

for (const [language, leadExpected, waitingExpected] of [
  ['en', 'Lead · Needs attention', 'Waiting on @verifier-with-long-name'],
  ['pt-BR', 'Lead · Precisa de atenção', 'Aguardando @verifier-with-long-name'],
]) {
  test(`${language}: Line 1 wraps so state words never clip (Lead and Waiting on) and rows never hide overflow`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', run_state: 'running', status: 'needs_attention', rule: 'lead_attn' }),
      member('implementer-with-a-very', {
        option_hint: 'very-long-model-route-name',
        run_state: 'stopped',
        status: 'needs_attention',
        waiting_on: ['verifier-with-long-name'],
        rule: 'waiting_review',
        last_post_seq: 1,
        last_post_preview: 'x'.repeat(300),
      }),
    ]
    const plan = { tasks: { 'implementer-with-a-very': 'y'.repeat(200) } }
    const { pane } = await openMembers({ language, swarm: { members, plan } })

    assert.equal(textOf(memberRow(pane, 'coordinator')).includes(leadExpected), true, `Lead shows "${leadExpected}"`)
    assert.equal(textOf(memberRow(pane, 'implementer-with-a-very').querySelector('[data-status]')), waitingExpected)

    for (const name of ['coordinator', 'implementer-with-a-very']) {
      const row = memberRow(pane, name)
      assert.equal(row !== null, true)
      assert.equal(row.style.overflow === 'hidden', false, `${name}: row never hides overflow`)

      const statusEl = row.querySelector('[data-status]')
      assert.equal(statusEl !== null, true)
      assert.notEqual(statusEl.style.overflow, 'hidden', `${name}: state word never clips via overflow:hidden`)
      assert.notEqual(statusEl.style.textOverflow, 'ellipsis', `${name}: state word never clips with ellipsis`)

      // Nearest common ancestor of @handle and [data-status] (Line 1) allows wrapping.
      const handleEl = exactBox(row, new RegExp(`^@${name}$`))
      let line1 = statusEl.parentElement
      while (line1 && line1 !== row && (!handleEl || !line1.contains(handleEl))) line1 = line1.parentElement
      assert.equal(line1 !== null && line1 !== row, true, `${name}: Line 1 container holds handle and status`)
      assert.equal(line1.style.flexWrap, 'wrap', `${name}: Line 1 wraps instead of clipping state word`)
    }
  })
}

// -- 8. Round 3 fixes: multi-task search, search focus ring, group-move focus, late jump, 120-char ellipsis, invalid time

test('Search Members matches every task owned by a Member across map, task list, and threads Plan shapes while showing the first task', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working' }),
    member('impl-1', { role: 'worker', run_state: 'running', status: 'working' }),
    member('other-1', { role: 'worker', run_state: 'running', status: 'working' }),
  ]
  const cases = [
    ['map array', { tasks: { 'impl-1': ['Alpha', 'Beta'], 'other-1': 'Gamma' } }, '["Alpha","Beta"]'],
    [
      'map plus thread task',
      {
        tasks: { 'impl-1': 'Alpha', 'other-1': 'Gamma' },
        threads: [{ title: 'T', tasks: [{ owner: 'impl-1', title: 'Beta' }] }],
      },
      'Alpha',
    ],
    [
      'task list',
      {
        tasks: [
          { owner: 'impl-1', title: 'Alpha' },
          { owner: 'impl-1', title: 'Beta' },
          { owner: 'other-1', title: 'Gamma' },
        ],
      },
      'Alpha',
    ],
    [
      'threads tasks',
      {
        threads: [
          { title: 'T1', tasks: [{ owner: 'impl-1', title: 'Alpha' }, { owner: 'other-1', title: 'Gamma' }] },
          { title: 'T2', tasks: [{ owner: 'impl-1', title: 'Beta' }] },
        ],
      },
      'Alpha',
    ],
  ]

  for (const [label, plan, expectedTask] of cases) {
    const { pane } = await openMembers({ swarm: { members, plan } })
    const initialRow = memberRow(pane, 'impl-1')
    assert.equal(initialRow !== null, true, `${label}: @impl-1 row renders`)
    const initialTask = initialRow.querySelector('[data-member-task]')
    assert.equal(textOf(initialTask), expectedTask, `${label}: initially displays ${expectedTask}`)

    const input = searchInput(pane)
    assert.equal(input !== null, true, `${label}: Search Members input exists`)
    await typeInto(input, 'Beta')

    assert.deepEqual(rowsIn(pane), ['impl-1'], `${label}: searching Beta keeps @impl-1 and filters out other Members`)
    const matchedRow = memberRow(pane, 'impl-1')
    const matchedTask = matchedRow?.querySelector('[data-member-task]')
    assert.equal(textOf(matchedTask), expectedTask, `${label}: row still displays ${expectedTask}`)

    await cleanup()
  }
})

test('Search Members wrapper shows a visible theme-variable focus indicator on focus and restores on blur', async () => {
  const { pane } = await openMembers({
    swarm: {
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('impl-1', { run_state: 'running', status: 'working' }),
      ],
    },
  })

  const input = searchInput(pane)
  assert.equal(input !== null, true, 'Search Members input is rendered')
  const wrap = input.parentElement
  assert.equal(wrap !== null, true, 'Search Members input has a wrapper element')

  const before = `${wrap.style.outline}|${wrap.style.border}`

  await act(async () => {
    input.focus()
  })
  await settle()

  const focusedOutline = wrap.style.outline
  const after = `${wrap.style.outline}|${wrap.style.border}`
  assert.equal(document.activeElement === input, true, 'Search Members input holds focus')
  assert.notEqual(focusedOutline, '', 'focused wrapper sets an outline')
  assert.notEqual(focusedOutline, 'none', 'focused wrapper outline is not none')
  assert.match(focusedOutline, /var\(--/, 'focused wrapper outline uses a theme variable')
  assert.notEqual(after, before, 'focusing Search Members changes wrapper focus indicator')

  await act(async () => {
    input.blur()
  })
  await settle()

  const blurredOutline = wrap.style.outline
  const blurred = `${wrap.style.outline}|${wrap.style.border}`
  assert.equal(blurredOutline === 'none' || blurred === before, true, 'blurring returns wrapper to unfocused style')
  assert.equal(blurred, before, 'blurring restores exact unfocused outline and border')
})

test('focus on a Member Transcript button survives when the Member moves between groups, without stealing focus from Search Members', async () => {
  const initialMembers = [
    member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
    member('impl-2', { run_state: 'stopped', status: 'idle' }),
  ]
  const { env, pane } = await openMembers({ swarm: { state: 'active', members: initialMembers } })

  const activeBefore = groupEl(pane, 'active')
  assert.deepEqual(rowsIn(activeBefore), ['impl-1'], 'impl-1 starts inside ACTIVE group')

  const btn = button(memberRow(pane, 'impl-1'), 'Transcript')
  await act(async () => {
    btn.focus()
  })
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Transcript for @impl-1')

  // Move impl-1 from ACTIVE to STANDING BY.
  env.backend.setMembers('sw1', [
    member('impl-1', { run_state: 'stopped', status: 'idle', subagent_id: 'sa-1' }),
    member('impl-2', { run_state: 'stopped', status: 'idle' }),
  ])
  await env.tick()

  const standingAfter = groupEl(pane, 'standingBy')
  assert.equal(rowsIn(standingAfter).includes('impl-1'), true, 'impl-1 moved to STANDING BY group')
  assert.equal(document.activeElement?.tagName, 'BUTTON', 'focus stays on a button after group move')
  assert.equal(
    document.activeElement?.closest('[data-member-row]')?.getAttribute('data-member-row'),
    'impl-1',
    'focus stays on @impl-1 row',
  )
  assert.equal(
    document.activeElement?.getAttribute('aria-label'),
    'Transcript for @impl-1',
    'focus stays on @impl-1 Transcript button',
  )
  assert.equal(document.activeElement?.isConnected, true, 'focused button is connected to the DOM')

  // Negative guard: focusing Search Members must keep focus there when impl-1 moves back to ACTIVE.
  const input = searchInput(pane)
  assert.equal(input !== null, true, 'Search Members input is present')
  await act(async () => {
    input.focus()
  })
  assert.equal(document.activeElement?.tagName, 'INPUT', 'Search Members input holds focus before group change')

  env.backend.setMembers('sw1', [
    member('impl-1', { run_state: 'running', status: 'working', subagent_id: 'sa-1' }),
    member('impl-2', { run_state: 'stopped', status: 'idle' }),
  ])
  await env.tick()

  assert.deepEqual(rowsIn(groupEl(pane, 'active')), ['impl-1'], 'impl-1 moved back to ACTIVE group')
  assert.equal(document.activeElement?.tagName, 'INPUT', 'group change does not steal focus from Search Members')
  assert.equal(document.activeElement === input, true, 'exact Search Members input keeps focus')
})

test('a late jumpTo earlier-page fetch does not steal focus if the viewer moved focus, but focuses the post when untouched', async () => {
  const posts = Array.from({ length: 201 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  const members = [member('impl-1', { last_post_seq: 1, last_post_preview: 'post 1' })]

  const setupHeldJump = async () => {
    const { env, pane } = await openMembers({ swarm: { members, posts } })
    const origHandle = env.backend.handle.bind(env.backend)
    const held = []
    env.backend.handle = (requestPath, opts) => {
      if (requestPath.startsWith('/swarms/sw1/messages?')) {
        return new Promise((resolve, reject) => {
          held.push(() => {
            Promise.resolve()
              .then(() => origHandle(requestPath, opts))
              .then(resolve, reject)
          })
        })
      }
      return origHandle(requestPath, opts)
    }
    const release = () => {
      for (const go of held.splice(0)) go()
    }
    return { env, pane, held, release }
  }

  // Case A: viewer moves focus to Board's Search posts while #1 fetch is still in flight.
  {
    const { pane, held, release } = await setupHeldJump()
    const seqBtn = button(memberRow(pane, 'impl-1'), '#1')
    await act(async () => {
      seqBtn.focus()
    })
    await click(seqBtn)

    const activeTab = pane.querySelector('[role="tab"][aria-selected="true"] [data-tab-label]')
    assert.equal(textOf(activeTab), 'Board', 'Case A: clicking #1 switches to Board')
    assert.equal(held.length > 0, true, 'Case A: earlier-page fetch for #1 is held')
    assert.equal(absent(pane, '[data-seq="1"]'), true, 'Case A: post #1 not yet rendered while fetch is held')

    const boardSearch = pane.querySelector('[data-board-search]')
    assert.equal(boardSearch !== null, true, 'Case A: Board Search posts input exists')
    await act(async () => {
      boardSearch.focus()
    })
    assert.equal(document.activeElement?.hasAttribute('data-board-search'), true, 'Case A: focus is on Search posts')

    await act(async () => {
      release()
    })
    await settle()

    const post1 = pane.querySelector('[data-seq="1"]')
    assert.equal(post1 !== null, true, 'Case A: post #1 rendered after release')
    assert.equal(post1.getAttribute('data-focused'), 'true', 'Case A: post #1 is marked data-focused="true"')
    assert.equal(
      document.activeElement?.hasAttribute('data-board-search'),
      true,
      'Case A: late jump does not steal focus from Search posts',
    )
    assert.notEqual(document.activeElement?.getAttribute('data-seq'), '1', 'Case A: focus did not jump onto [data-seq="1"]')
  }

  await cleanup()

  // Case B: focus untouched while #1 fetch is in flight -> focus lands on post #1 when it arrives.
  {
    const { pane, held, release } = await setupHeldJump()
    const seqBtn = button(memberRow(pane, 'impl-1'), '#1')
    await act(async () => {
      seqBtn.focus()
    })
    await click(seqBtn)

    assert.equal(held.length > 0, true, 'Case B: earlier-page fetch for #1 is held')
    assert.equal(absent(pane, '[data-seq="1"]'), true, 'Case B: post #1 not yet rendered while fetch is held')

    await act(async () => {
      release()
    })
    await settle()

    const post1 = pane.querySelector('[data-seq="1"]')
    assert.equal(post1 !== null, true, 'Case B: post #1 rendered after release')
    assert.equal(post1.getAttribute('data-focused'), 'true', 'Case B: post #1 is marked data-focused="true"')
    assert.equal(document.activeElement?.getAttribute('data-seq'), '1', 'Case B: untouched focus lands on [data-seq="1"]')
  }
})

test('120-character last_post_preview shows an ellipsis when cut or unloaded, none when loaded post is exactly 120 chars, and preserves shorter facts', async () => {
  // Case A: 121-char post NOT loaded (201 posts -> #1 is outside initial 200-post window).
  {
    const posts = Array.from({ length: 201 }, (_, i) => ({
      author: 'impl-1',
      text: i === 0 ? 'a'.repeat(121) : `post ${i + 1}`,
    }))
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: 'a'.repeat(120) })]
    const { pane } = await openMembers({ swarm: { members, posts } })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), `${'a'.repeat(120)}…`, 'Case A: unloaded 120-char fact shows ellipsis')
    await cleanup()
  }

  // Case B: 121-char post LOADED.
  {
    const posts = [{ author: 'impl-1', text: 'b'.repeat(121) }]
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: 'b'.repeat(120) })]
    const { pane } = await openMembers({ swarm: { members, posts } })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), `${'b'.repeat(120)}…`, 'Case B: loaded 121-char post shows ellipsis')
    await cleanup()
  }

  // Case C: 120-char post LOADED (exact fit -> NO ellipsis).
  {
    const posts = [{ author: 'impl-1', text: 'c'.repeat(120) }]
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: 'c'.repeat(120) })]
    const { pane } = await openMembers({ swarm: { members, posts } })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), 'c'.repeat(120), 'Case C: loaded exact 120-char post has no ellipsis')
    await cleanup()
  }

  // Case D: shorter 50-char fact -> preserved as-is even when a different post #1 is loaded.
  {
    const posts = [{ author: 'impl-1', text: 'x'.repeat(200) }]
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: 'd'.repeat(50) })]
    const { pane } = await openMembers({ swarm: { members, posts } })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), 'd'.repeat(50), 'Case D: shorter 50-char fact stays untouched without lookup override')
    await cleanup()
  }
})

test('formatTime returns empty string for out-of-range or non-finite times and Board renders a post with an out-of-range created_at without crashing', async () => {
  const { PLUGIN_PATH, openPane, setup } = await import('./harness.mjs')
  const { pathToFileURL } = await import('node:url')
  const { formatTime } = await import(pathToFileURL(PLUGIN_PATH).href)

  assert.equal(formatTime(8_640_000_000_001, 'en'), '')
  assert.equal(formatTime(-8_640_000_000_001, 'en'), '')
  assert.equal(formatTime(Number.NaN, 'en'), '')
  assert.equal(formatTime(Infinity, 'en'), '')

  const env = await setup({
    swarms: [
      {
        id: 'sw1',
        title: 'Ship',
        members: [member('coordinator', { role: 'coordinator', status: 'working' })],
        posts: [{ author: 'coordinator', text: 'Out-of-range timestamp post' }],
      },
    ],
  })
  env.backend.swarm('sw1').posts[0].created_at = 8_640_000_000_001

  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))

  const post1 = pane.querySelector('[data-seq="1"]')
  assert.equal(post1 !== null, true, 'Board renders post #1 without throwing')
  assert.equal(textOf(post1).includes('Out-of-range timestamp post'), true, 'post #1 shows its text')
  const stamp = post1.querySelector('[data-post-stamp]')
  assert.equal(textOf(stamp), '#1', 'out-of-range created_at renders bare #1 without separator or Invalid Date')
  assert.equal(stamp?.hasAttribute('title'), false, 'out-of-range created_at omits title attribute')
})

test('120-code-point last_post_preview handles astral characters accurately and shorter facts perform zero detail.messages lookups', async () => {
  const openMembersTrackingReads = async ({ members, posts }) => {
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
    const origRest = env.ctx.rest.bind(env.ctx)
    let armed = false
    let reads = 0
    env.ctx.rest = async (requestPath, opts) => {
      const res = await origRest(requestPath, opts)
      if (res && Array.isArray(res.messages) && res.messages.length > 0) {
        res.messages = new Proxy(res.messages, {
          get(target, prop, receiver) {
            if (armed && typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
            return Reflect.get(target, prop, receiver)
          },
        })
      }
      return res
    }
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    armed = true
    await click(button(pane, 'Members'))
    return { env, pane, getReads: () => reads }
  }

  const text119 = `🚀${'x'.repeat(118)}`
  const text120 = `🚀${'x'.repeat(119)}`
  assert.equal(text119.length, 120)
  assert.equal([...text119].length, 119)
  assert.equal(text120.length, 121)
  assert.equal([...text120].length, 120)

  // Case A: unloaded 119-code-point post with emoji (120 UTF-16 units) -> no ellipsis and zero lookups.
  {
    const posts = Array.from({ length: 201 }, (_, i) => ({
      author: 'impl-1',
      text: i === 0 ? text119 : `post ${i + 1}`,
    }))
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: text119 })]
    const { pane, getReads } = await openMembersTrackingReads({ members, posts })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), text119, 'Case A: unloaded 119-code-point emoji post shows no ellipsis')
    assert.equal(getReads(), 0, 'Case A: 119-code-point fact performs zero detail.messages lookups')
    await cleanup()
  }

  // Case B: unloaded 120-code-point cut post with emoji (121 UTF-16 units) -> shows ellipsis.
  {
    const posts = Array.from({ length: 201 }, (_, i) => ({
      author: 'impl-1',
      text: i === 0 ? `${text120}z` : `post ${i + 1}`,
    }))
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: text120 })]
    const { pane } = await openMembersTrackingReads({ members, posts })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), `${text120}…`, 'Case B: unloaded 120-code-point cut emoji post shows ellipsis')
    await cleanup()
  }

  // Case C: loaded 120-code-point exact post with emoji -> no ellipsis and positive-control lookup.
  {
    const posts = [{ author: 'impl-1', text: text120 }]
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: text120 })]
    const { pane, getReads } = await openMembersTrackingReads({ members, posts })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), text120, 'Case C: loaded exact 120-code-point emoji post shows no ellipsis')
    assert.equal(getReads() > 0, true, 'Case C: 120-code-point fact looks up loaded post in detail.messages')
    await cleanup()
  }

  // Case D: loaded post with shorter fact -> preserved as-is with zero detail.messages lookups.
  {
    const posts = [{ author: 'impl-1', text: 'y'.repeat(200) }]
    const members = [member('impl-1', { last_post_seq: 1, last_post_preview: 'short fact' })]
    const { pane, getReads } = await openMembersTrackingReads({ members, posts })
    const previewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]')
    assert.equal(textOf(previewEl), 'short fact', 'Case D: shorter fact stays untouched')
    assert.equal(getReads(), 0, 'Case D: shorter fact performs zero detail.messages lookups')
    await cleanup()
  }
})
