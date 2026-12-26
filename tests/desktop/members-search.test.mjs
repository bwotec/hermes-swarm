// Members search also matches the status, cleaned preview, and route label each row shows
// (en + pt-BR), reveals collapsed Retired matches, preserves existing handle/role/task/route/model
// controls, excludes unshown metadata and cross-field joins, and makes zero extra requests.
// Never pass a DOM node, document, or window as an operand to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  absent,
  act,
  cleanup,
  click,
  fakeGateway,
  member,
  memberRow,
  openMembers,
  run,
  settle,
  textOf,
  type,
} from './harness.mjs'
import { modelsHealth, routeBackend } from './members-route.mjs'

afterEach(cleanup)

const EXTRA_MEMBER_FIELDS = ['workspace_policy', 'owned_paths', 'workspace', 'live_activity', 'activity']
const EXTRA_OVERVIEW_FIELDS = ['live_activity', 'activity']

function searchBackend({ language = 'en', hermesLanguage = null, swarms = [], health = {}, options = {} } = {}) {
  const backend = routeBackend({ language, hermesLanguage, swarms, health, options })
  const origHandle = backend.handle.bind(backend)
  backend.handle = (requestPath, opts) => {
    const res = origHandle(requestPath, opts)
    const parts = new URL(requestPath, 'http://plugin.invalid').pathname.split('/').filter(Boolean)
    if (parts.length === 2 && parts[0] === 'swarms' && Array.isArray(res?.members)) {
      const swarm = backend.swarm(decodeURIComponent(parts[1]))
      const byName = new Map((swarm?.members ?? []).map((m) => [m.name, m]))
      const patchRow = (row, fields) => {
        const spec = byName.get(row.name)
        if (!spec) return row
        const extra = {}
        for (const key of fields) {
          if (spec[key] !== undefined) extra[key] = spec[key]
        }
        return Object.keys(extra).length ? { ...row, ...extra } : row
      }
      return {
        ...res,
        members: res.members.map((row) => patchRow(row, EXTRA_MEMBER_FIELDS)),
        overview: res.overview
          ? {
              ...res.overview,
              members: (res.overview.members ?? []).map((row) => patchRow(row, EXTRA_OVERVIEW_FIELDS)),
            }
          : res.overview,
      }
    }
    return res
  }
  return backend
}

async function openSearchMembers({ language = 'en', hermesLanguage = null, swarm = {}, health = {}, options = {}, gateway } = {}) {
  const backend = searchBackend({
    language,
    hermesLanguage,
    swarms: [{ id: 'sw1', title: 'Ship', ...swarm }],
    health,
    options,
  })
  return openMembers({ language, backend, gateway })
}

async function withMembers(opts, fn) {
  const { env, pane } = await openSearchMembers(opts)
  try {
    await fn({ env, pane })
  } finally {
    await cleanup()
    env.unload()
  }
}

const visibleRows = (pane) =>
  [...pane.querySelectorAll('[data-member-row]')].map((el) => el.getAttribute('data-member-row'))
const groupNames = (pane) =>
  [...pane.querySelectorAll('[data-member-group]')].map((el) => el.getAttribute('data-member-group'))
const searchInput = (pane) => pane.querySelector('[data-members-search] input')
const retiredToggle = (pane) => pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
const retiredExpanded = (pane) => retiredToggle(pane)?.getAttribute('aria-expanded') ?? null
const statusText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-status]'))
const previewText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-last-post]'))
const previewTitle = (pane, name) => memberRow(pane, name)?.querySelector('[data-last-post]')?.getAttribute('title') ?? null
const routeText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-route]'))
const modelText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-model]'))
const modelTip = (pane, name) =>
  memberRow(pane, name)?.querySelector('[data-member-model]')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null
const hasExactLeafText = (pane, expected) =>
  [...pane.querySelectorAll('div, span')].some((el) => el.children.length === 0 && textOf(el) === expected)

function padToChars(prefix, fillChar, suffix, total = 120) {
  const fillCount = total - Array.from(prefix).length - Array.from(suffix).length
  assert.equal(fillCount > 0, true, `padToChars overflow for ${prefix} + ${suffix}`)
  const out = `${prefix}${fillChar.repeat(fillCount)}${suffix}`
  assert.equal(Array.from(out).length, total, 'exact code-point length')
  return out
}

function listenerSignatures(env) {
  return env
    .liveListeners()
    .map((entry) => {
      const targetKind =
        entry.target === document
          ? 'document'
          : entry.target === window
            ? 'window'
            : typeof entry.target?.tagName === 'string'
              ? entry.target.tagName.toLowerCase()
              : 'other'
      return `${targetKind}:${entry.type}`
    })
    .sort()
}

function installResizeObserverTracker() {
  const origRO = globalThis.ResizeObserver
  const origWinRO = window.ResizeObserver
  const observers = []
  const describeTarget = (el) => {
    if (!el || typeof el.getAttribute !== 'function') return 'unknown'
    for (const attr of ['data-member-row', 'data-member-group', 'data-members-search', 'data-board-feed']) {
      if (el.hasAttribute(attr)) return `${attr}=${el.getAttribute(attr)}`
    }
    return String(el.tagName ?? 'node').toLowerCase()
  }
  class TrackingResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.targets = new Set()
      observers.push(this)
    }
    observe(target) {
      if (!this.disconnected) this.targets.add(describeTarget(target))
    }
    unobserve(target) {
      this.targets.delete(describeTarget(target))
    }
    disconnect() {
      this.disconnected = true
      this.targets.clear()
    }
  }
  globalThis.ResizeObserver = TrackingResizeObserver
  window.ResizeObserver = TrackingResizeObserver
  return {
    liveCount: () => observers.filter((o) => !o.disconnected).length,
    liveTargets: () =>
      observers
        .filter((o) => !o.disconnected)
        .flatMap((o) => [...o.targets])
        .sort(),
    restore() {
      if (origRO === undefined) delete globalThis.ResizeObserver
      else globalThis.ResizeObserver = origRO
      if (origWinRO === undefined) delete window.ResizeObserver
      else window.ResizeObserver = origWinRO
    },
  }
}

// -- 1. Status matching (en + pt-BR) -------------------------------------------------------------

test('status (en): mixed-case padded "waiting" and full "Waiting on @verifier" match only the waiting Member', async () => {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: 'Reviewing release checklist',
    }),
    member('amber', {
      role: 'worker',
      run_state: 'stopped',
      status: 'needs_attention',
      waiting_on: ['verifier'],
      rule: 'waiting_review',
      option: 'atlas',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
      last_post_seq: 2,
      last_post_preview: 'Submitted batch ledger',
    }),
    member('verifier', {
      role: 'verifier',
      run_state: 'running',
      status: 'working',
      option: 'atlas',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
      last_post_seq: 3,
      last_post_preview: 'Checking ledger math',
    }),
    member('birch', {
      role: 'worker',
      run_state: 'planned',
      status: 'queued',
      option: 'zephyr',
      dispatch_recorded: false,
    }),
  ]
  const plan = { tasks: { amber: 'Audit billing retries', verifier: 'Verify arithmetic totals' } }
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })

  await withMembers({ language: 'en', health, swarm: { members, plan } }, async ({ pane }) => {
    assert.equal(statusText(pane, 'amber'), 'Waiting on @verifier')
    assert.equal(statusText(pane, 'verifier'), 'Working')

    const input = searchInput(pane)
    assert.equal(input !== null, true, 'Search Members input is rendered')

    await type(input, '  WaItInG  ')
    assert.deepEqual(visibleRows(pane), ['amber'])
    assert.deepEqual(groupNames(pane), ['standingBy'])

    await type(input, 'Waiting on @verifier')
    assert.deepEqual(visibleRows(pane), ['amber'])

    await type(input, 'waiting on @VERIFIER')
    assert.deepEqual(visibleRows(pane), ['amber'])
  })
})

test('status (en): "retired" finds and reveals a collapsed killed Member, and clearing restores collapsed and manually expanded states', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('amber', { role: 'worker', run_state: 'running', status: 'working' }),
    member('birch', { role: 'worker', run_state: 'stopped', status: 'idle' }),
    member('fossil', {
      role: 'worker',
      run_state: 'killed',
      killed_at: 1_800_000_090,
      status: 'working',
      rule: 'killed_member',
      last_post_seq: 1,
      last_post_preview: 'Archived migration draft',
    }),
  ]
  const plan = { tasks: { amber: 'Build invoice table', birch: 'Verify summary', fossil: 'Legacy schema cleanup' } }

  await withMembers({ language: 'en', swarm: { members, plan } }, async ({ pane }) => {
    const input = searchInput(pane)
    assert.equal(input !== null, true)

    // Starts collapsed.
    assert.equal(retiredExpanded(pane), 'false')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'amber', 'birch'])

    await type(input, 'retired')
    assert.deepEqual(visibleRows(pane), ['fossil'])
    assert.deepEqual(groupNames(pane), ['retired'])
    assert.equal(retiredExpanded(pane), 'true')
    assert.equal(statusText(pane, 'fossil'), 'Retired')

    // Clearing restores collapsed state and unfiltered list.
    await type(input, '')
    assert.equal(retiredExpanded(pane), 'false')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'amber', 'birch'])
    assert.deepEqual(groupNames(pane), ['active', 'standingBy', 'retired'])

    // Manually expanding Retired before searching keeps Retired expanded after clearing.
    const toggle = retiredToggle(pane)
    assert.equal(toggle !== null, true)
    await click(toggle)
    assert.equal(retiredExpanded(pane), 'true')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'amber', 'birch', 'fossil'])

    await type(input, '  ReTiReD  ')
    assert.deepEqual(visibleRows(pane), ['fossil'])
    assert.equal(retiredExpanded(pane), 'true')

    await type(input, '')
    assert.equal(retiredExpanded(pane), 'true')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'amber', 'birch', 'fossil'])
  })
})

test('status (en): standard status labels and Lead "Lead · <state>" prefix/separator match while hiding underlying waiting/retired statuses', async () => {
  const routeOpts = { option: 'atlas', dispatch_recorded: true, dispatch_option: 'atlas' }
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('amber', { ...routeOpts, role: 'worker', run_state: 'running', status: 'working' }),
    member('birch', { ...routeOpts, role: 'worker', run_state: 'stopped', status: 'review' }),
    member('cedar', { ...routeOpts, role: 'worker', run_state: 'stopped', status: 'needs_attention', waiting_on: [] }),
    member('dusk', { ...routeOpts, role: 'worker', run_state: 'stopped', status: 'done' }),
    member('elm', { ...routeOpts, role: 'worker', run_state: 'stopped', status: 'idle' }),
    member('fern', { ...routeOpts, role: 'worker', run_state: 'planned', status: 'queued' }),
    // Waiting Member with hidden underlying status "working" and multi-target waiting_on.
    member('grove', {
      ...routeOpts,
      role: 'worker',
      run_state: 'running',
      status: 'working',
      waiting_on: ['editor', 'auditor'],
    }),
    // Waiting Member with hidden underlying status "needs_attention".
    member('hazel', {
      ...routeOpts,
      role: 'worker',
      run_state: 'stopped',
      status: 'needs_attention',
      waiting_on: ['auditor'],
    }),
    // Killed Members with hidden underlying statuses "working" and "done".
    member('iris', { ...routeOpts, role: 'worker', run_state: 'killed', killed_at: 1_800_000_080, status: 'working' }),
    member('jade', { ...routeOpts, role: 'worker', run_state: 'stopped', killed_at: 1_800_000_085, status: 'done' }),
  ]

  await withMembers({ language: 'en', swarm: { members } }, async ({ pane }) => {
    assert.equal(statusText(pane, 'coordinator'), 'Lead · Working')
    assert.equal(statusText(pane, 'amber'), 'Working')
    assert.equal(statusText(pane, 'birch'), 'In review')
    assert.equal(statusText(pane, 'cedar'), 'Needs attention')
    assert.equal(statusText(pane, 'dusk'), 'Done')
    assert.equal(statusText(pane, 'elm'), 'Standing by after a Run')
    assert.equal(statusText(pane, 'fern'), 'Not started')
    assert.equal(statusText(pane, 'grove'), 'Waiting on @editor, @auditor')
    assert.equal(statusText(pane, 'hazel'), 'Waiting on @auditor')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    // Standard statuses exclude waiting/retired Members whose hidden underlying status matches.
    await type(input, 'Working')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'amber'])

    await type(input, 'In review')
    assert.deepEqual(visibleRows(pane), ['birch'])

    await type(input, 'Needs attention')
    assert.deepEqual(visibleRows(pane), ['cedar'])

    // Tone word "attention" matches only "Needs attention", never waiting Members whose dot tone is attention.
    await type(input, 'attention')
    assert.deepEqual(visibleRows(pane), ['cedar'])

    await type(input, 'Done')
    assert.deepEqual(visibleRows(pane), ['dusk'])

    await type(input, 'Standing by after a Run')
    assert.deepEqual(visibleRows(pane), ['elm'])
    await type(input, 'Stopped')
    assert.deepEqual(visibleRows(pane), [])

    await type(input, 'Not started')
    assert.deepEqual(visibleRows(pane), ['fern'])
    await type(input, 'Queued')
    assert.deepEqual(visibleRows(pane), [])

    // Multi-target waiting label matches specifically.
    await type(input, 'Waiting on @editor, @auditor')
    assert.deepEqual(visibleRows(pane), ['grove'])

    // Killed via run_state or killed_at both match "Retired".
    await type(input, 'Retired')
    assert.deepEqual(visibleRows(pane), ['iris', 'jade'])

    // Lead prefix and separator match Lead only.
    await type(input, 'Lead · Working')
    assert.deepEqual(visibleRows(pane), ['coordinator'])

    await type(input, 'Lead ·')
    assert.deepEqual(visibleRows(pane), ['coordinator'])
  })
})

test('pt-BR: "aguardando", "encerrado" (revealing collapsed Retired), standard pt-BR statuses, and translated route labels match', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('alfa', {
      role: 'worker',
      run_state: 'stopped',
      status: 'needs_attention',
      waiting_on: ['fiscal'],
      option: 'atlas',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
    }),
    member('bravo', {
      role: 'worker',
      run_state: 'planned',
      status: 'queued',
      option: 'zenite',
      dispatch_recorded: false,
    }),
    member('charlie', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      subagent_id: 'sa-ch',
      dispatch_recorded: true,
      dispatch_option: null,
    }),
    member('delta', {
      role: 'worker',
      run_state: 'stopped',
      status: 'review',
      option: 'plano-obsoleto',
      subagent_id: 'sa-de',
      dispatch_recorded: false,
    }),
    member('eco', {
      role: 'worker',
      run_state: 'killed',
      killed_at: 1_800_000_090,
      status: 'done',
      option: 'atlas',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
    }),
  ]
  const runs = [
    run('charlie', { subagent_id: 'sa-ch', requested_option: null, route_settled: true }),
    run('delta', { subagent_id: 'sa-de', requested_option: null, route_settled: false }),
  ]
  const health = modelsHealth('routes', { default_route: 'geral', model_routes: true })

  await withMembers({ language: 'pt-BR', health, swarm: { members, runs } }, async ({ pane }) => {
    assert.equal(statusText(pane, 'coordinator'), 'Lead · Trabalhando')
    assert.equal(statusText(pane, 'alfa'), 'Aguardando @fiscal')
    assert.equal(statusText(pane, 'bravo'), 'Não iniciado')
    assert.equal(statusText(pane, 'charlie'), 'Trabalhando')
    assert.equal(statusText(pane, 'delta'), 'Em revisão')
    assert.equal(routeText(pane, 'alfa'), 'Rota: atlas')
    assert.equal(routeText(pane, 'bravo'), 'Rota prevista: zenite')
    assert.equal(routeText(pane, 'charlie'), 'Rota: padrão (geral)')
    assert.equal(routeText(pane, 'delta'), 'Rota: ainda não registrada')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    await type(input, '  AgUaRdAnDo  ')
    assert.deepEqual(visibleRows(pane), ['alfa'])

    await type(input, 'Aguardando @fiscal')
    assert.deepEqual(visibleRows(pane), ['alfa'])

    await type(input, '')
    assert.equal(retiredExpanded(pane), 'false')
    await type(input, 'encerrado')
    assert.deepEqual(visibleRows(pane), ['eco'])
    assert.equal(retiredExpanded(pane), 'true')
    assert.equal(statusText(pane, 'eco'), 'Encerrado')

    await type(input, '')
    assert.equal(retiredExpanded(pane), 'false')

    await type(input, 'Em revisão')
    assert.deepEqual(visibleRows(pane), ['delta'])

    // Exact substring match without accent folding: unaccented "revisao" misses "Em revisão".
    await type(input, 'revisao')
    assert.deepEqual(visibleRows(pane), [])

    await type(input, 'Não iniciado')
    assert.deepEqual(visibleRows(pane), ['bravo'])
    await type(input, 'Na fila')
    assert.deepEqual(visibleRows(pane), [])

    await type(input, 'Lead · Trabalhando')
    assert.deepEqual(visibleRows(pane), ['coordinator'])

    await type(input, 'rota prevista:')
    assert.deepEqual(visibleRows(pane), ['bravo'])

    await type(input, 'padrão')
    assert.deepEqual(visibleRows(pane), ['charlie'])

    await type(input, 'ainda não registrada')
    assert.deepEqual(visibleRows(pane), ['delta'])

    // A stale planned route is not shown as the route when unknown history is shown; the head
    // still shows it as the job label (#460 precedence), so the search finds the row by its job.
    await type(input, 'plano-obsoleto')
    assert.deepEqual(visibleRows(pane), ['delta'])

    // "Rota: " matches sent/unknown workers (active, standingBy, revealed retired), not planned "Rota prevista:" or Lead.
    await type(input, 'Rota: ')
    assert.deepEqual(visibleRows(pane), ['charlie', 'alfa', 'delta', 'eco'])
  })
})

test('pt-BR: English "waiting" and "retired" miss translated statuses while displayed English preview text still matches', async () => {
  const baseMembers = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: 'Resumo geral do lote',
    }),
    member('alfa', {
      role: 'worker',
      run_state: 'stopped',
      status: 'needs_attention',
      waiting_on: ['fiscal'],
      last_post_seq: 2,
      last_post_preview: 'Enviado para conferencia',
    }),
    member('eco', {
      role: 'worker',
      run_state: 'killed',
      killed_at: 1_800_000_090,
      status: 'done',
      last_post_seq: 3,
      last_post_preview: 'Registro encerrado',
    }),
  ]

  // Part A: without English words in any displayed field, English status/route words must miss.
  await withMembers({ language: 'pt-BR', swarm: { members: baseMembers } }, async ({ pane }) => {
    const input = searchInput(pane)
    assert.equal(input !== null, true)

    for (const englishWord of ['waiting', 'retired', 'route:', 'planned route']) {
      await type(input, englishWord)
      assert.deepEqual(visibleRows(pane), [], `pt-BR must miss English "${englishWord}"`)
      assert.equal(hasExactLeafText(pane, 'Nenhum Membro encontrado.'), true, `pt-BR no-match feedback for "${englishWord}"`)
    }
  })

  // Part B: positive control with literal English words inside displayed previews.
  const withEnglishPreviews = [
    ...baseMembers,
    member('lima', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 4,
      last_post_preview: 'Upstream note mentions waiting queue',
    }),
    member('oscar', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 5,
      last_post_preview: 'Old endpoint retired last sprint',
    }),
  ]

  await withMembers({ language: 'pt-BR', swarm: { members: withEnglishPreviews } }, async ({ pane }) => {
    assert.equal(statusText(pane, 'alfa'), 'Aguardando @fiscal')
    assert.equal(previewText(pane, 'lima'), 'Upstream note mentions waiting queue')
    assert.equal(previewText(pane, 'oscar'), 'Old endpoint retired last sprint')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    await type(input, 'waiting')
    assert.deepEqual(visibleRows(pane), ['lima'], '"waiting" matches only preview literal, not Aguardando status')

    await type(input, 'retired')
    assert.deepEqual(visibleRows(pane), ['oscar'], '"retired" matches only preview literal, not Encerrado status')
  })
})

// -- 2. Preview matching (resolvePreview cleaning semantics) --------------------------------------

test('preview: word appearing only in displayed preview matches worker and Lead', async () => {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: 'Coordinating cobalt-ledger handoff',
    }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 2,
      last_post_preview: 'Verified quartz-checksum totals',
    }),
    member('birch', {
      role: 'worker',
      run_state: 'stopped',
      status: 'done',
      last_post_seq: 3,
      last_post_preview: 'Closed ordinary backlog',
    }),
  ]
  const posts = [
    { author: 'coordinator', text: 'Coordinating cobalt-ledger handoff' },
    { author: 'amber', text: 'Verified quartz-checksum totals' },
    { author: 'birch', text: 'Closed ordinary backlog' },
  ]

  await withMembers({ language: 'en', swarm: { members, posts } }, async ({ pane }) => {
    assert.equal(previewText(pane, 'coordinator'), 'Coordinating cobalt-ledger handoff')
    assert.equal(previewText(pane, 'amber'), 'Verified quartz-checksum totals')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    await type(input, 'quartz-checksum')
    assert.deepEqual(visibleRows(pane), ['amber'])

    await type(input, 'COBALT-LEDGER')
    assert.deepEqual(visibleRows(pane), ['coordinator'])
  })
})

test('preview: absent or blank last_post_preview falls back to cleaned loaded message matching last_post_seq', async () => {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: null,
    }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 2,
      last_post_preview: null,
    }),
    member('birch', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 3,
      last_post_preview: '    ',
    }),
  ]
  const posts = [
    { author: 'coordinator', text: '@all [checkpoint] Lead fallback amber-beacon ready' },
    { author: 'amber', text: '@phantom-peer [done] ## Fallback `saffron-token` verified' },
    { author: 'birch', text: '- Blank-fact fallback indigo-signal complete' },
  ]

  await withMembers({ language: 'en', swarm: { members, posts } }, async ({ pane }) => {
    assert.equal(previewText(pane, 'coordinator'), 'Lead fallback amber-beacon ready')
    assert.equal(previewText(pane, 'amber'), 'Fallback saffron-token verified')
    assert.equal(previewText(pane, 'birch'), 'Blank-fact fallback indigo-signal complete')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    await type(input, 'amber-beacon')
    assert.deepEqual(visibleRows(pane), ['coordinator'])

    await type(input, 'saffron-token')
    assert.deepEqual(visibleRows(pane), ['amber'])

    await type(input, 'indigo-signal')
    assert.deepEqual(visibleRows(pane), ['birch'])

    // Stripped leading noise from loaded fallback posts must not match.
    await type(input, '@phantom-peer')
    assert.deepEqual(visibleRows(pane), [])

    await type(input, '[checkpoint]')
    assert.deepEqual(visibleRows(pane), [])
  })
})

test('preview: unloaded exact-120-char fact adds trailing ellipsis matching [data-last-post] (worker and Lead) while loaded long post hides suffix beyond 120-char cut', async () => {
  const leadUnloadedFact = padToChars('Lead unloaded ', 'a', ' leadcut120', 120)
  const workerUnloadedFact = padToChars('Worker unloaded ', 'b', ' workcut120', 120)
  const betaVisiblePrefix = padToChars('Loaded long ', 'c', ' vismark120', 120)
  const betaFullPost = `${betaVisiblePrefix} HIDDEN_TAIL_OMEGA`
  const gammaCleanedPrefix = padToChars('Cleaned body ', 'd', ' keptclean9', 120)
  const gammaFullPost = `@phantom-peer [done] ${gammaCleanedPrefix} BEYOND_CLEAN_CUT_ZZZ`
  const deltaExactLoaded = padToChars('Exact loaded ', 'e', ' exactfit12', 120)

  // 205 posts -> initial tail=200 loads #6..#205, leaving #1 and #2 unloaded.
  const posts = Array.from({ length: 205 }, (_, i) => {
    const seq = i + 1
    if (seq === 1) return { author: 'coordinator', text: `${leadUnloadedFact} UNLOADED_LEAD_EXTRA` }
    if (seq === 2) return { author: 'amber', text: `${workerUnloadedFact} UNLOADED_WORKER_EXTRA` }
    if (seq === 203) return { author: 'delta', text: deltaExactLoaded }
    if (seq === 204) return { author: 'gamma', text: gammaFullPost }
    if (seq === 205) return { author: 'beta', text: betaFullPost }
    return { author: 'coordinator', text: `filler post ${seq}` }
  })

  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: leadUnloadedFact,
    }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 2,
      last_post_preview: workerUnloadedFact,
    }),
    member('beta', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 205,
      last_post_preview: betaFullPost.slice(0, 120),
    }),
    member('gamma', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 204,
      last_post_preview: gammaFullPost.slice(0, 120),
    }),
    member('delta', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 203,
      last_post_preview: deltaExactLoaded,
    }),
  ]

  await withMembers({ language: 'en', swarm: { members, posts } }, async ({ pane }) => {
    const renderedLead = previewText(pane, 'coordinator')
    const renderedAmber = previewText(pane, 'amber')
    const renderedBeta = previewText(pane, 'beta')
    const renderedGamma = previewText(pane, 'gamma')
    const renderedDelta = previewText(pane, 'delta')

    assert.equal(renderedLead, `${leadUnloadedFact}…`)
    assert.equal(renderedAmber, `${workerUnloadedFact}…`)
    assert.equal(renderedBeta, `${betaVisiblePrefix}…`)
    assert.equal(renderedGamma, `${gammaCleanedPrefix}…`)
    assert.equal(renderedDelta, deltaExactLoaded)

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    // Parity with exact rendered [data-last-post] text (including trailing ellipsis on unloaded 120-char facts).
    await type(input, 'leadcut120…')
    assert.deepEqual(visibleRows(pane), ['coordinator'])

    await type(input, renderedLead)
    assert.deepEqual(visibleRows(pane), ['coordinator'])

    await type(input, 'workcut120…')
    assert.deepEqual(visibleRows(pane), ['amber'])

    await type(input, renderedAmber)
    assert.deepEqual(visibleRows(pane), ['amber'])

    await type(input, 'vismark120…')
    assert.deepEqual(visibleRows(pane), ['beta'])

    // Token past raw 120-char prefix still matches because resolvePreview cleans before clipping loaded posts.
    await type(input, 'keptclean9…')
    assert.deepEqual(visibleRows(pane), ['gamma'])

    // Exact 120-char loaded post has no ellipsis.
    await type(input, 'exactfit12')
    assert.deepEqual(visibleRows(pane), ['delta'])

    await type(input, 'exactfit12…')
    assert.deepEqual(visibleRows(pane), [])

    // Hidden suffixes beyond 120-char cut must NOT match.
    await type(input, 'HIDDEN_TAIL_OMEGA')
    assert.deepEqual(visibleRows(pane), [])

    await type(input, 'BEYOND_CLEAN_CUT_ZZZ')
    assert.deepEqual(visibleRows(pane), [])
  })
})

test('preview: cleaning preserves literal file paths and opening **bold** while excluding stripped leading noise and backtick delimiters', async () => {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: '@phantom-lead [checkpoint] **bold-lead** reviewed /home/dev/app/ledger.js',
    }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 2,
      last_post_preview: '@all [done] ## - Fixed `/home/dev/app/retry.js` and `code-span-val`',
    }),
    member('birch', {
      role: 'worker',
      run_state: 'stopped',
      status: 'done',
      last_post_seq: 3,
      last_post_preview: '* **bold-worker** verified patch',
    }),
    member('cedar', {
      role: 'worker',
      run_state: 'stopped',
      status: 'idle',
      last_post_seq: 4,
      last_post_preview: '@ghost-mention — Plain follow-up note',
    }),
  ]

  await withMembers({ language: 'en', swarm: { members } }, async ({ pane }) => {
    assert.equal(previewText(pane, 'coordinator'), '**bold-lead** reviewed /home/dev/app/ledger.js')
    assert.equal(previewText(pane, 'amber'), 'Fixed /home/dev/app/retry.js and code-span-val')
    assert.equal(previewText(pane, 'birch'), '**bold-worker** verified patch')
    assert.equal(previewText(pane, 'cedar'), 'Plain follow-up note')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    // Positive controls: literal paths, literal opening **bold**, and unwrapped code text.
    await type(input, '/home/dev/app/retry.js')
    assert.deepEqual(visibleRows(pane), ['amber'])

    await type(input, '/home/dev/app/ledger.js')
    assert.deepEqual(visibleRows(pane), ['coordinator'])

    await type(input, '**bold-lead**')
    assert.deepEqual(visibleRows(pane), ['coordinator'])

    await type(input, '**bold-worker**')
    assert.deepEqual(visibleRows(pane), ['birch'])

    await type(input, 'code-span-val')
    assert.deepEqual(visibleRows(pane), ['amber'])

    // Negative controls: stripped leading noise and backtick delimiters must NOT match.
    for (const stripped of [
      '@phantom-lead',
      '@ghost-mention',
      '@all',
      '[done]',
      '[checkpoint]',
      '##',
      '- Fixed',
      '* **bold-worker**',
      '`code-span-val`',
      '`',
      '— Plain',
    ]) {
      await type(input, stripped)
      assert.deepEqual(visibleRows(pane), [], `stripped token ${JSON.stringify(stripped)} must not match`)
    }
  })
})

// -- 3. Route matching (non-Lead only) -----------------------------------------------------------

test('route (en): full sent, planned, default, and not-recorded route labels match only the selected case and never Lead', async () => {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      option: 'lead-stale-opt',
      dispatch_recorded: true,
      dispatch_option: 'lead-stale-opt',
    }),
    member('sent-named', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      option: 'planned-ignored',
      subagent_id: 'sa-sn',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
    }),
    member('sent-def', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      option: null,
      subagent_id: 'sa-sd',
      dispatch_recorded: true,
      dispatch_option: null,
    }),
    member('hist-unk', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      option: 'stale-planned-only',
      subagent_id: 'sa-uk',
      dispatch_recorded: false,
    }),
    member('plan-named', {
      role: 'worker',
      run_state: 'planned',
      status: 'queued',
      option: 'zephyr',
      dispatch_recorded: false,
    }),
    member('plan-def', {
      role: 'worker',
      run_state: 'planned',
      status: 'queued',
      option: null,
      dispatch_recorded: false,
    }),
  ]
  const runs = [
    run('sent-named', { subagent_id: 'sa-sn', requested_option: 'atlas', route_settled: true }),
    run('sent-def', { subagent_id: 'sa-sd', requested_option: null, route_settled: true }),
    run('hist-unk', { subagent_id: 'sa-uk', requested_option: null, route_settled: false }),
  ]
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })

  await withMembers({ language: 'en', health, swarm: { members, runs } }, async ({ pane }) => {
    assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-route]'), true, 'Lead has no route')
    assert.equal(routeText(pane, 'sent-named'), 'Route: atlas')
    assert.equal(routeText(pane, 'sent-def'), 'Route: default (general)')
    assert.equal(routeText(pane, 'hist-unk'), 'Route: not recorded yet')
    assert.equal(routeText(pane, 'plan-named'), 'Planned route: zephyr')
    assert.equal(routeText(pane, 'plan-def'), 'Planned route: default (general)')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    await type(input, 'Route: atlas')
    assert.deepEqual(visibleRows(pane), ['sent-named'])

    await type(input, 'Planned route: zephyr')
    assert.deepEqual(visibleRows(pane), ['plan-named'])

    await type(input, 'Planned route: default (general)')
    assert.deepEqual(visibleRows(pane), ['plan-def'])

    // "Route: default (general)" is a case-insensitive substring of "Planned route: default (general)" too.
    await type(input, 'Route: default (general)')
    assert.deepEqual(visibleRows(pane), ['sent-def', 'plan-def'])

    await type(input, 'Planned route:')
    assert.deepEqual(visibleRows(pane), ['plan-named', 'plan-def'])

    await type(input, 'Route: not recorded yet')
    assert.deepEqual(visibleRows(pane), ['hist-unk'])

    await type(input, 'not recorded')
    assert.deepEqual(visibleRows(pane), ['hist-unk'])

    // "route:" matches all five workers (including Planned route: in English) and never Lead.
    await type(input, 'route:')
    assert.deepEqual(visibleRows(pane), ['sent-named', 'sent-def', 'hist-unk', 'plan-named', 'plan-def'])

    // Unselected variants and Lead options must not match. A stale planned route is not the route
    // shown, but the head shows it as the job label (#460 precedence), so it finds that row.
    for (const [miss, want] of [
      ['stale-planned-only', ['hist-unk']],
      ['planned-ignored', []],
      ['lead-stale-opt', []],
      ["Lead's model", []],
      ['subagent model', []],
    ]) {
      await type(input, miss)
      assert.deepEqual(visibleRows(pane), want, `${JSON.stringify(miss)} must not match`)
    }
  })
})

test("route (en): default fallback variants (Lead's model, subagent model, unknown default) match only the active variant and never Lead", async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      option: null,
      subagent_id: 'sa-a',
      dispatch_recorded: true,
      dispatch_option: null,
    }),
    member('birch', {
      role: 'worker',
      run_state: 'planned',
      status: 'queued',
      option: null,
      dispatch_recorded: false,
    }),
  ]
  const runs = [run('amber', { subagent_id: 'sa-a', requested_option: null, route_settled: true })]

  const cases = [
    {
      label: "Lead's model",
      health: modelsHealth('routes', { default_route: null, model_routes: true }),
      sent: "Route: Lead's model",
      planned: "Planned route: Lead's model",
      phrase: "Lead's model",
      misses: ['subagent model', 'Route: default', 'not recorded'],
    },
    {
      label: 'subagent model',
      health: modelsHealth('subagents', { default_route: null, model_routes: false }),
      sent: 'Route: subagent model',
      planned: 'Planned route: subagent model',
      phrase: 'subagent model',
      misses: ["Lead's model", 'Route: default', 'not recorded'],
    },
    {
      label: 'unknown default',
      health: {},
      sent: 'Route: default',
      planned: 'Planned route: default',
      phrase: 'default',
      misses: ["Lead's model", 'subagent model', 'not recorded'],
    },
  ]

  for (const spec of cases) {
    await withMembers({ language: 'en', health: spec.health, swarm: { members, runs } }, async ({ pane }) => {
      assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-route]'), true, `${spec.label}: Lead omits route`)
      assert.equal(routeText(pane, 'amber'), spec.sent, `${spec.label}: sent label`)
      assert.equal(routeText(pane, 'birch'), spec.planned, `${spec.label}: planned label`)

      const input = searchInput(pane)
      assert.equal(input !== null, true)

      await type(input, spec.sent)
      assert.deepEqual(visibleRows(pane), ['amber', 'birch'], `${spec.label}: sent label never matches Lead`)

      await type(input, spec.planned)
      assert.deepEqual(visibleRows(pane), ['birch'], `${spec.label}: planned label matches planned worker only`)

      await type(input, spec.phrase)
      assert.deepEqual(visibleRows(pane), ['amber', 'birch'], `${spec.label}: phrase matches workers only`)

      for (const miss of spec.misses) {
        await type(input, miss)
        assert.deepEqual(visibleRows(pane), [], `${spec.label}: unselected ${JSON.stringify(miss)} misses`)
      }
    })
  }
})

test('reactivity: status, preview, and host-locale changes update search matches without stale caching', async () => {
  const initialMembers = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: 'Initial cedar-note',
    }),
  ]

  await withMembers({ language: 'auto', swarm: { members: initialMembers } }, async ({ env, pane }) => {
    const input = searchInput(pane)
    assert.equal(input !== null, true)

    await type(input, 'cedar-note')
    assert.deepEqual(visibleRows(pane), ['amber'])

    // Poll updates preview and status -> stale preview stops matching, fresh preview and status match.
    env.backend.setMembers('sw1', [
      member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
      member('amber', {
        role: 'worker',
        run_state: 'stopped',
        status: 'needs_attention',
        waiting_on: ['auditor'],
        last_post_seq: 2,
        last_post_preview: 'Updated jade-note',
      }),
    ])
    await env.tick()
    assert.deepEqual(visibleRows(pane), [], 'stale preview query stops matching after refresh')

    await type(input, 'jade-note')
    assert.deepEqual(visibleRows(pane), ['amber'])

    await type(input, 'waiting')
    assert.deepEqual(visibleRows(pane), ['amber'])

    // Host locale switches from en to pt-BR -> English status stops matching, Portuguese status matches.
    await act(async () => {
      env.fake.locale = 'pt-BR'
    })
    await settle()
    assert.deepEqual(visibleRows(pane), [], 'English "waiting" stops matching after host locale switches to pt-BR')

    await type(input, 'aguardando')
    assert.deepEqual(visibleRows(pane), ['amber'])
  })
})

// -- 4. Negative controls, existing controls, and zero extra requests ----------------------------

test('status negative controls: raw status codes, rule IDs, internal tones, hover tooltips, and absent-value literals never match', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'rule_lead_xyz' }),
    member('amber', {
      role: 'worker',
      run_state: 'stopped',
      status: 'needs_attention',
      waiting_on: [],
      rule: 'rule_attn_xyz',
    }),
    member('birch', {
      role: 'worker',
      run_state: 'stopped',
      status: 'idle',
      rule: 'rule_idle_xyz',
    }),
    member('cedar', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      waiting_on: ['birch'],
      rule: 'rule_wait_xyz',
    }),
    member('fossil', {
      role: 'worker',
      run_state: 'killed',
      killed_at: 1_800_000_090,
      status: 'working',
      rule: 'rule_killed_xyz',
    }),
    member('bare', {
      role: null,
      run_state: 'planned',
      status: 'queued',
      rule: 'rule_bare_xyz',
      last_post_seq: null,
      last_post_preview: null,
    }),
  ]

  await withMembers({ language: 'en', swarm: { members } }, async ({ pane }) => {
    const input = searchInput(pane)
    assert.equal(input !== null, true)

    for (const forbidden of [
      'needs_attention',
      'idle',
      'rule_lead_xyz',
      'rule_attn_xyz',
      'rule_idle_xyz',
      'rule_wait_xyz',
      'rule_killed_xyz',
      'Rule:',
      'Run: stopped',
      'Run: killed',
      'quiet',
      'null',
      'undefined',
    ]) {
      await type(input, forbidden)
      assert.deepEqual(visibleRows(pane), [], `forbidden status metadata ${JSON.stringify(forbidden)} must not match`)
    }
  })
})

test('no-match feedback shows "No matching Members." (en) and "Nenhum Membro encontrado." (pt-BR), and clearing restores everyone', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('amber', { role: 'worker', run_state: 'running', status: 'working' }),
    member('birch', { role: 'worker', run_state: 'stopped', status: 'idle' }),
  ]

  for (const [language, emptyCopy] of [
    ['en', 'No matching Members.'],
    ['pt-BR', 'Nenhum Membro encontrado.'],
  ]) {
    await withMembers({ language, swarm: { members } }, async ({ pane }) => {
      const input = searchInput(pane)
      assert.equal(input !== null, true)

      await type(input, 'zzz-no-member-matches')
      assert.deepEqual(visibleRows(pane), [], `${language}: no rows shown on miss`)
      assert.deepEqual(groupNames(pane), [], `${language}: no groups shown on miss`)
      assert.equal(hasExactLeafText(pane, emptyCopy), true, `${language}: renders "${emptyCopy}"`)

      await type(input, '')
      assert.deepEqual(visibleRows(pane), ['coordinator', 'amber', 'birch'], `${language}: clearing restores everyone`)
      assert.equal(hasExactLeafText(pane, emptyCopy), false, `${language}: no-match copy clears`)
    })
  }
})

test('preview negative controls: unrelated/older Board posts, hover-only raw text, sequence badges, and empty-preview placeholders never match', async () => {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: null,
      last_post_preview: null,
    }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      last_post_seq: 7,
      last_post_preview: '@phantom-hover [done] Current visible summary',
    }),
    member('birch', {
      role: 'worker',
      run_state: 'stopped',
      status: 'idle',
      last_post_seq: null,
      last_post_preview: null,
    }),
  ]
  const posts = [
    { author: 'amber', text: 'Older amber post with ancient-relic-token' },
    { author: 'birch', text: 'Unreferenced birch post with orphan-echo-token' },
    { author: 'coordinator', text: 'Earlier lead post with stale-lead-token' },
    { author: 'coordinator', text: 'filler 4' },
    { author: 'coordinator', text: 'filler 5' },
    { author: 'coordinator', text: 'filler 6' },
    { author: 'amber', text: '@phantom-hover [done] Current visible summary' },
  ]

  await withMembers({ language: 'en', swarm: { members, posts } }, async ({ pane }) => {
    assert.equal(previewText(pane, 'amber'), 'Current visible summary')
    assert.equal(previewTitle(pane, 'amber')?.includes('@phantom-hover'), true, 'hover title carries raw text')
    assert.equal(textOf(memberRow(pane, 'birch')).includes('No posts yet'), true)

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    for (const forbidden of [
      'ancient-relic-token',
      'orphan-echo-token',
      'stale-lead-token',
      '@phantom-hover',
      '#7',
      'No posts yet',
    ]) {
      await type(input, forbidden)
      assert.deepEqual(visibleRows(pane), [], `forbidden preview term ${JSON.stringify(forbidden)} must not match`)
    }
  })

  await withMembers(
    {
      language: 'pt-BR',
      swarm: { members: [member('birch', { role: 'worker', run_state: 'stopped', status: 'idle', last_post_seq: null })] },
    },
    async ({ pane }) => {
      assert.equal(textOf(memberRow(pane, 'birch')).includes('Nenhum post ainda'), true)
      const input = searchInput(pane)
      assert.equal(input !== null, true)
      await type(input, 'Nenhum post ainda')
      assert.deepEqual(visibleRows(pane), [], 'pt-BR empty-preview placeholder must not match')
    },
  )
})

test('metadata negative controls: hidden model tooltip metadata, older/configured models, live activity, workspace fields, and cross-field joins never match', async () => {
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      workspace_policy: 'worktree',
      owned_paths: ['/home/dev/app/ws-lead-dir'],
      workspace: 'ws-lead-branch',
      live_activity: 'reading-lead-tool',
    }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      option: 'atlas',
      option_hint: 'secret-hint-xyz',
      subagent_id: 'sa-a',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
      configured_model: 'cfg-model-hidden',
      configured_provider: 'cfg-prov-hidden',
      configured_reasoning_effort: 'cfg-eff-hidden',
      workspace_policy: 'worktree',
      owned_paths: ['/home/dev/app/ws-amber-dir'],
      workspace: 'ws-amber-branch',
      live_activity: 'running-tool-hidden',
      activity: 'editing-file-hidden',
      last_post_seq: 1,
      last_post_preview: 'Drafting ledger',
    }),
    member('birch', {
      role: 'worker',
      run_state: 'stopped',
      status: 'done',
      subagent_id: 'sa-b',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
    }),
  ]
  const runs = [
    run('amber', {
      subagent_id: 'sa-a',
      requested_option: 'atlas',
      model: 'older-run-model-hidden',
      provider: 'older-prov-hidden',
      reasoning_effort: 'minimal',
      ended_at: 1_800_000_050,
      end_status: 'completed',
    }),
    run('amber', {
      subagent_id: 'sa-a',
      requested_option: 'atlas',
      model: 'example/model-deep-2',
      provider: 'acme-cloud-prov',
      reasoning_effort: 'xhigh-effort-hidden',
    }),
    run('birch', {
      subagent_id: 'sa-b',
      requested_option: 'atlas',
      model: 'birch-old-model-hidden',
      ended_at: 1_800_000_050,
      end_status: 'completed',
    }),
    run('birch', {
      subagent_id: 'sa-b',
      requested_option: null,
      model: null,
      provider: null,
      reasoning_effort: null,
    }),
  ]
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })

  await withMembers({ language: 'en', health, swarm: { members, runs } }, async ({ pane }) => {
    assert.equal(modelText(pane, 'amber'), 'example/model-deep-2')
    assert.equal(modelTip(pane, 'amber'), 'Hermes reported example/model-deep-2 · Provider: acme-cloud-prov · Effort: xhigh-effort-hidden')

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    for (const forbidden of [
      'acme-cloud-prov',
      'Provider:',
      'xhigh-effort-hidden',
      'Effort:',
      'older-run-model-hidden',
      'older-prov-hidden',
      'birch-old-model-hidden',
      'cfg-model-hidden',
      'cfg-prov-hidden',
      'cfg-eff-hidden',
      'secret-hint-xyz',
      'worktree',
      'ws-amber-dir',
      'ws-amber-branch',
      'ws-lead-dir',
      'ws-lead-branch',
      'running-tool-hidden',
      'editing-file-hidden',
      'reading-lead-tool',
      // Cross-field joined strings must never match.
      'amber working',
      '@amber working',
      'amber route: atlas',
      'working drafting',
      'coordinator lead',
      'atlas example/model-deep-2',
    ]) {
      await type(input, forbidden)
      assert.deepEqual(visibleRows(pane), [], `forbidden metadata/join ${JSON.stringify(forbidden)} must not match`)
    }
  })
})

test('existing controls: handle, @handle, role code, translated role label, multiple Plan tasks, named route, full recorded latest Run model ID, and empty/whitespace queries', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('impl-1', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      subagent_id: 'sa-1',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
    }),
    member('ver-1', {
      role: 'verifier',
      run_state: 'stopped',
      status: 'idle',
      option: 'zephyr',
      dispatch_recorded: false,
    }),
    member('sc-1', {
      role: 'scout',
      run_state: 'planned',
      status: 'queued',
      option: 'horizon',
      dispatch_recorded: false,
    }),
  ]
  const runs = [
    run('impl-1', {
      subagent_id: 'sa-1',
      requested_option: 'atlas',
      route_settled: true,
      model: 'example/model-deep-2-extended-suffix-xhigh',
      provider: 'acme-cloud',
      reasoning_effort: 'xhigh',
    }),
  ]
  const plan = {
    tasks: {
      'impl-1': 'Primary billing ledger',
      'ver-1': 'Verify receipt schema',
    },
    threads: [
      {
        title: 'Core thread',
        tasks: [
          { owner: 'impl-1', title: 'Secondary reconciliation check' },
          { owner: 'sc-1', title: 'Map retry paths' },
        ],
      },
    ],
  }
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })

  await withMembers({ language: 'en', health, swarm: { members, runs, plan } }, async ({ pane }) => {
    const input = searchInput(pane)
    assert.equal(input !== null, true)

    // Empty and whitespace-only queries show everyone.
    assert.deepEqual(visibleRows(pane), ['coordinator', 'impl-1', 'ver-1', 'sc-1'])
    await type(input, '     ')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'impl-1', 'ver-1', 'sc-1'])

    // Handle and @handle.
    await type(input, 'impl-1')
    assert.deepEqual(visibleRows(pane), ['impl-1'])
    await type(input, '@ver-1')
    assert.deepEqual(visibleRows(pane), ['ver-1'])

    // Role code and translated role label.
    await type(input, 'scout')
    assert.deepEqual(visibleRows(pane), ['sc-1'])
    await type(input, 'Verifier')
    assert.deepEqual(visibleRows(pane), ['ver-1'])

    // Multiple Plan tasks (both first visible task and second non-displayed task).
    await type(input, 'billing ledger')
    assert.deepEqual(visibleRows(pane), ['impl-1'])
    await type(input, 'reconciliation check')
    assert.deepEqual(visibleRows(pane), ['impl-1'])
    assert.equal(textOf(memberRow(pane, 'impl-1')?.querySelector('[data-member-task]')), 'Primary billing ledger')

    // Named routes (sent and planned).
    await type(input, 'atlas')
    assert.deepEqual(visibleRows(pane), ['impl-1'])
    await type(input, 'horizon')
    assert.deepEqual(visibleRows(pane), ['sc-1'])

    // Preserved full recorded latest Run model ID including long suffix.
    await type(input, 'example/model-deep-2-extended-suffix-xhigh')
    assert.deepEqual(visibleRows(pane), ['impl-1'])
    await type(input, '-extended-suffix-xhigh')
    assert.deepEqual(visibleRows(pane), ['impl-1'])

    await type(input, '')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'impl-1', 'ver-1', 'sc-1'])
  })

  await withMembers({ language: 'pt-BR', health, swarm: { members, runs, plan } }, async ({ pane }) => {
    const input = searchInput(pane)
    assert.equal(input !== null, true)

    await type(input, 'Verificador')
    assert.deepEqual(visibleRows(pane), ['ver-1'])
    await type(input, 'Explorador')
    assert.deepEqual(visibleRows(pane), ['sc-1'])
    await type(input, 'Executor')
    assert.deepEqual(visibleRows(pane), ['impl-1'])
    await type(input, 'scout')
    assert.deepEqual(visibleRows(pane), ['sc-1'])
  })
})

test('zero extra network/SDK requests and no leaked live timers, observers, or listeners while typing, replacing, missing, and clearing', async () => {
  const gateway = fakeGateway({ sessionId: 'lead-session' })
    .child('sa-amber', { rows: [{ role: 'assistant', content: 'working on retries' }] })
    .child('sa-birch', { rows: [{ role: 'assistant', content: 'waiting for review' }] })
  const members = [
    member('coordinator', {
      role: 'coordinator',
      run_state: 'running',
      status: 'working',
      last_post_seq: 1,
      last_post_preview: 'Release checklist active',
    }),
    member('amber', {
      role: 'worker',
      run_state: 'running',
      status: 'working',
      subagent_id: 'sa-amber',
      dispatch_recorded: true,
      dispatch_option: 'atlas',
      last_post_seq: 2,
      last_post_preview: 'Billing retries verified',
    }),
    member('birch', {
      role: 'worker',
      run_state: 'stopped',
      status: 'needs_attention',
      waiting_on: ['auditor'],
      subagent_id: 'sa-birch',
      dispatch_recorded: true,
      dispatch_option: 'zephyr',
    }),
    member('fossil', {
      role: 'worker',
      run_state: 'killed',
      killed_at: 1_800_000_090,
      status: 'done',
    }),
  ]
  const runs = [
    run('amber', { subagent_id: 'sa-amber', requested_option: 'atlas', route_settled: true, model: 'example/model-deep-2' }),
    run('birch', { subagent_id: 'sa-birch', requested_option: 'zephyr', route_settled: true }),
  ]
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
  const ro = installResizeObserverTracker()

  let envRef = null
  try {
    const { env, pane } = await openSearchMembers({ language: 'en', health, gateway, swarm: { members, runs } })
    envRef = env
    await settle()

    // Record totals and endpoints without resetting counters.
    const callsBefore = env.calls.length
    const pathsBefore = [...env.paths()]
    const rpcBefore = env.fake.requests.length
    const rpcMethodsBefore = env.fake.requests.map((r) => r.method)
    const liveIntervalsBefore = env.liveIntervals().map((item) => item.ms).sort((a, b) => a - b)
    const liveTimeoutsBefore = env.liveTimeouts().length
    const liveListenersBefore = listenerSignatures(env)
    const liveObserversBefore = ro.liveCount()
    const liveObserverTargetsBefore = ro.liveTargets()

    assert.equal(callsBefore > 0, true, 'initial load performed REST calls before snapshot')
    assert.equal(rpcBefore, 0, 'no gateway RPC requests before search')

    const assertNoExtraCalls = (step) => {
      assert.equal(env.calls.length, callsBefore, `${step}: zero extra REST calls`)
      assert.deepEqual(env.paths(), pathsBefore, `${step}: REST call log unchanged`)
      assert.equal(env.fake.requests.length, rpcBefore, `${step}: zero extra gateway/transcript RPCs`)
      assert.deepEqual(
        env.fake.requests.map((r) => r.method),
        rpcMethodsBefore,
        `${step}: RPC method log unchanged`,
      )
    }

    const input = searchInput(pane)
    assert.equal(input !== null, true)

    // 1. Matching query.
    await type(input, 'amber')
    assert.deepEqual(visibleRows(pane), ['amber'])
    assertNoExtraCalls('matching query')

    // 2. Replacing with another matching query.
    await type(input, 'zephyr')
    assert.deepEqual(visibleRows(pane), ['birch'])
    assertNoExtraCalls('replacement query')

    // 3. Exercising status/preview/route queries.
    await type(input, 'waiting')
    assertNoExtraCalls('status query')
    await type(input, 'Route: atlas')
    assertNoExtraCalls('route query')
    await type(input, 'Billing retries')
    assertNoExtraCalls('preview query')

    // 4. Non-matching query.
    await type(input, 'zzz-no-match')
    assert.deepEqual(visibleRows(pane), [])
    assertNoExtraCalls('non-matching query')

    // 5. Clearing back to full roster.
    await type(input, '')
    assert.deepEqual(visibleRows(pane), ['coordinator', 'birch', 'amber'])
    assertNoExtraCalls('cleared query')

    // Live timers, observers, and listeners match pre-search baseline with zero leaks.
    assert.deepEqual(
      env.liveIntervals().map((item) => item.ms).sort((a, b) => a - b),
      liveIntervalsBefore,
      'live intervals match pre-search baseline',
    )
    assert.equal(env.liveTimeouts().length, liveTimeoutsBefore, 'live timeouts match pre-search baseline')
    assert.deepEqual(listenerSignatures(env), liveListenersBefore, 'live listeners by target match baseline')
    assert.equal(ro.liveCount(), liveObserversBefore, 'live ResizeObserver count unchanged')
    assert.deepEqual(ro.liveTargets(), liveObserverTargetsBefore, 'live ResizeObserver targets unchanged')
  } finally {
    await cleanup()
    if (envRef) envRef.unload()
    ro.restore()
  }

  if (envRef) {
    assert.equal(envRef.liveIntervals().length, 0, 'unload clears all live intervals')
    assert.equal(envRef.liveTimeouts().length, 0, 'unload clears all live timeouts')
    assert.equal(envRef.liveListeners().length, 0, 'unload clears all live listeners')
  }
  assert.equal(ro.liveCount(), 0, 'cleanup disconnects all live ResizeObservers')
})
