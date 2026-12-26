// Per-Member route (sent, recorded dispatch, settled no-route, unknown, planned)
// paired with the Run's recorded model (reported result > child's first API request > nothing; planned,
// dispatch-only rows show route only, a pre-request row says that its model is unknown), provider + reasoning_effort tooltip, long model id
// ellipsis truncation & searchability, Lead row unchanged, and en/pt-BR catalog parity.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, cleanup, member, memberRow, run, textOf, type } from './harness.mjs'
import { modelsHealth, openRouteMembers } from './members-route.mjs'

const { MESSAGES } = await import(pathToFileURL(PLUGIN_PATH).href)

afterEach(cleanup)

const routeText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-route]'))
const modelEl = (pane, name) => memberRow(pane, name)?.querySelector('[data-member-model]') ?? null
const modelText = (pane, name) => textOf(modelEl(pane, name))
const modelTip = (pane, name) => modelEl(pane, name)?.closest('[data-tip]')?.getAttribute('data-tip') ?? null
/** What stands in place of the model while a Run has none. */
const UNKNOWN = { en: 'Model: unknown', 'pt-BR': 'Modelo: desconhecido' }
/** How the hover starts when the host reported the model of a Run. */
const SAID = { en: 'Hermes reported', 'pt-BR': 'O Hermes informou' }
const stampText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-stamp]'))
const visibleRows = (pane) =>
  [...pane.querySelectorAll('[data-member-row]')].map((el) => el.getAttribute('data-member-row'))

for (const [language, routePrefix, provLabel, effortLabel, ruleRe] of [
  ['en', 'Route:', 'Provider:', 'Effort:', /^Rule:/],
  ['pt-BR', 'Rota:', 'Provedor:', 'Esforço:', /^Regra:/],
]) {
  test(`${language}: reported Run model formats tooltip without mixing metadata, shows route only on resumed subagent before new model, and keeps status tip first`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
      member('ran-full', {
        option: 'research',
        subagent_id: 'sa-full',
        dispatch_recorded: true,
        dispatch_option: 'research',
        last_post_seq: 5,
      }),
      member('ran-model-only', {
        option: 'research',
        subagent_id: 'sa-only',
        dispatch_recorded: true,
        dispatch_option: 'research',
      }),
      member('ran-prov-only', {
        subagent_id: 'sa-prov',
        dispatch_recorded: true,
        dispatch_option: 'fast',
      }),
      member('ran-effort-only', {
        subagent_id: 'sa-eff',
        dispatch_recorded: true,
        dispatch_option: 'fast',
      }),
      member('resumed-reported', {
        option: 'other',
        subagent_id: 'sa-res',
        dispatch_recorded: true,
        dispatch_option: 'research',
      }),
    ]
    const runs = [
      run('ran-full', {
        subagent_id: 'sa-full',
        requested_option: 'research',
        model: 'gpt-6.3-astra',
        provider: 'openrouter',
        reasoning_effort: 'high',
      }),
      run('ran-model-only', {
        subagent_id: 'sa-only',
        requested_option: 'research',
        model: 'gpt-6.3-astra',
        provider: null,
        reasoning_effort: null,
      }),
      run('ran-prov-only', {
        subagent_id: 'sa-prov',
        requested_option: 'fast',
        model: 'm-prov',
        provider: 'openai',
        reasoning_effort: null,
      }),
      run('ran-effort-only', {
        subagent_id: 'sa-eff',
        requested_option: 'fast',
        model: 'm-eff',
        provider: null,
        reasoning_effort: 'medium',
      }),
      run('resumed-reported', {
        subagent_id: 'sa-res',
        requested_option: 'research',
        model: 'gpt-6.3-astra',
        provider: 'openrouter',
        reasoning_effort: 'high',
        ended_at: 1_800_000_050,
        end_status: 'completed',
      }),
      run('resumed-reported', {
        subagent_id: 'sa-res',
        requested_option: null,
        model: null,
        provider: null,
        reasoning_effort: null,
      }),
    ]
    const posts = Array.from({ length: 5 }, (_, i) => ({
      author: i === 4 ? 'ran-full' : 'coordinator',
      text: `post ${i + 1}`,
    }))
    const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
    const { env, pane } = await openRouteMembers({ language, health, swarm: { members, runs, posts } })
    try {
      // Lead row unchanged: neither route nor model appears.
      assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-route]'), true, 'Lead omits route')
      assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-model]'), true, 'Lead omits model')

      // Reported model shown as-is next to route.
      assert.equal(
        stampText(pane, 'ran-full'),
        `${routePrefix} research · gpt-6.3-astra · high · 1 Run · #5`,
      )
      assert.equal(modelText(pane, 'ran-full'), 'gpt-6.3-astra')
      assert.equal(
        modelTip(pane, 'ran-full'),
        `${SAID[language]} gpt-6.3-astra · ${provLabel} openrouter · ${effortLabel} high`,
      )

      // Model-only reported Run omits provider/effort cleanly.
      assert.equal(modelText(pane, 'ran-model-only'), 'gpt-6.3-astra')
      assert.equal(modelTip(pane, 'ran-model-only'), `${SAID[language]} gpt-6.3-astra`)

      // Partial metadata tooltips omit missing pieces cleanly.
      assert.equal(modelTip(pane, 'ran-prov-only'), `${SAID[language]} m-prov · ${provLabel} openai`)
      assert.equal(modelTip(pane, 'ran-effort-only'), `${SAID[language]} m-eff · ${effortLabel} medium`)

      // Resumed subagent keeps earlier Run's route, but shows route only until the latest Run records a model.
      assert.equal(routeText(pane, 'resumed-reported'), `${routePrefix} research`)
      assert.equal(stampText(pane, 'resumed-reported'), `${routePrefix} research · ${UNKNOWN[language]} · 2 Runs`)
      assert.equal(absent(memberRow(pane, 'resumed-reported'), '[data-member-model]'), true)
      assert.equal(modelTip(pane, 'resumed-reported'), null)

      // Status [data-tip] stays first in row DOM order.
      const firstTip = memberRow(pane, 'ran-full')?.querySelector('[data-tip]')?.getAttribute('data-tip') ?? ''
      assert.match(firstTip, ruleRe, 'status tip remains first [data-tip] in row')
    } finally {
      await cleanup()
      env.unload()
    }
  })
}

for (const [language, routePrefix, plannedPrefix, notRecorded, noRouteDefault, provLabel, effortLabel] of [
  [
    'en',
    'Route:',
    'Planned route:',
    'Route: not recorded yet',
    'Route: default (general)',
    'Provider:',
    'Effort:',
  ],
  [
    'pt-BR',
    'Rota:',
    'Rota prevista:',
    'Rota: ainda não registrada',
    'Rota: padrão (general)',
    'Provedor:',
    'Esforço:',
  ],
]) {
  test(`${language}: first-request Run shows model; pre-request, dispatch-only, planned, and unknown-route rows omit model`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
      member('sent-first-req', {
        option: 'deep',
        subagent_id: 'sa-open',
        dispatch_recorded: false,
      }),
      member('sent-before-req', {
        option: 'deep',
        subagent_id: 'sa-pre',
        dispatch_recorded: true,
        dispatch_option: 'fast',
        configured_model: 'must-not-appear',
      }),
      member('disp-fast', {
        option: 'deep',
        run_state: 'planned',
        status: 'queued',
        rule: 'awaiting_start',
        dispatch_recorded: true,
        dispatch_option: 'fast',
        configured_model: 'must-not-appear',
      }),
      member('disp-none', {
        option: 'deep',
        run_state: 'planned',
        status: 'queued',
        rule: 'awaiting_start',
        dispatch_recorded: true,
        dispatch_option: null,
      }),
      member('planned-named', {
        option: 'research',
        run_state: 'planned',
        status: 'queued',
        rule: 'awaiting_start',
        dispatch_recorded: false,
        configured_model: 'must-not-appear',
        configured_provider: 'openrouter',
        configured_reasoning_effort: 'high',
      }),
      member('run-unknown', {
        option: 'deep',
        subagent_id: 'sa-unk',
        dispatch_recorded: false,
      }),
      member('run-settled-none', {
        option: 'deep',
        subagent_id: 'sa-set',
        dispatch_recorded: false,
      }),
      member('run-recorded-none', {
        option: 'deep',
        subagent_id: 'sa-rec',
        dispatch_recorded: true,
        dispatch_option: null,
      }),
    ]
    const runs = [
      run('sent-first-req', {
        subagent_id: 'sa-open',
        requested_option: 'fast',
        route_settled: true,
        model: 'cheap-m',
        provider: 'openrouter',
        reasoning_effort: 'low',
      }),
      run('sent-before-req', {
        subagent_id: 'sa-pre',
        requested_option: 'fast',
        route_settled: true,
        model: null,
        provider: null,
        reasoning_effort: null,
      }),
      run('run-unknown', { subagent_id: 'sa-unk', requested_option: null, route_settled: false }),
      run('run-settled-none', {
        subagent_id: 'sa-set',
        requested_option: null,
        route_settled: true,
        model: 'lead-m',
        provider: 'openrouter',
        reasoning_effort: 'medium',
      }),
      run('run-recorded-none', {
        subagent_id: 'sa-rec',
        requested_option: null,
        route_settled: false,
        model: null,
        provider: null,
        reasoning_effort: null,
      }),
    ]
    const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
    const { env, pane } = await openRouteMembers({ language, health, swarm: { members, runs } })
    try {
      // Sent Run after child's first API request shows route + actual model + tooltip.
      assert.equal(stampText(pane, 'sent-first-req'), `${routePrefix} fast · cheap-m · low · 1 Run`)
      assert.equal(modelTip(pane, 'sent-first-req'), `${SAID[language]} cheap-m · ${provLabel} openrouter · ${effortLabel} low`)

      // Sent Run before child's first API request shows route only, ignoring any stale configured_model.
      assert.equal(stampText(pane, 'sent-before-req'), `${routePrefix} fast · ${UNKNOWN[language]} · 1 Run`)
      assert.equal(absent(memberRow(pane, 'sent-before-req'), '[data-member-model]'), true)

      // Dispatch-only (0 Runs) shows Route: fast · 0 Runs without a guessed model.
      assert.equal(routeText(pane, 'disp-fast'), `${routePrefix} fast`)
      assert.equal(stampText(pane, 'disp-fast'), `${routePrefix} fast · 0 Runs`)
      assert.equal(absent(memberRow(pane, 'disp-fast'), '[data-member-model]'), true)

      // Dispatch recorded with no route, 0 Runs -> no-route form without model.
      assert.equal(routeText(pane, 'disp-none'), noRouteDefault)
      assert.equal(absent(memberRow(pane, 'disp-none'), '[data-member-model]'), true)

      // Planned member shows planned prefix only, ignoring any stale configured_model.
      assert.equal(stampText(pane, 'planned-named'), `${plannedPrefix} research · 0 Runs`)
      assert.equal(absent(memberRow(pane, 'planned-named'), '[data-member-model]'), true)

      // Run with no route and no recorded dispatch reads not recorded yet + omits model.
      assert.equal(routeText(pane, 'run-unknown'), notRecorded)
      assert.equal(absent(memberRow(pane, 'run-unknown'), '[data-member-model]'), true)

      // Settled no-route Run shows model once first request lands; pre-request recorded no-route omits model.
      assert.equal(routeText(pane, 'run-settled-none'), noRouteDefault)
      assert.equal(modelText(pane, 'run-settled-none'), 'lead-m')
      assert.equal(routeText(pane, 'run-recorded-none'), noRouteDefault)
      assert.equal(absent(memberRow(pane, 'run-recorded-none'), '[data-member-model]'), true)
    } finally {
      await cleanup()
      env.unload()
    }
  })
}

test('no-route forms in main/subagents/default show model only from recorded Runs and omit it before first request or when planned', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('sent-known', {
      option: null,
      subagent_id: 'sa-known',
      dispatch_recorded: true,
      dispatch_option: null,
    }),
    member('sent-pending', {
      option: null,
      subagent_id: 'sa-pend',
      dispatch_recorded: true,
      dispatch_option: null,
    }),
    member('planned-none', {
      option: null,
      run_state: 'planned',
      status: 'queued',
      rule: 'awaiting_start',
    }),
  ]
  const runs = [
    run('sent-known', {
      subagent_id: 'sa-known',
      requested_option: null,
      route_settled: true,
      model: 'lead-or-sub-m',
    }),
    run('sent-pending', {
      subagent_id: 'sa-pend',
      requested_option: null,
      route_settled: true,
      model: null,
    }),
  ]
  const cases = [
    [
      modelsHealth('routes', { default_route: 'general', model_routes: true }),
      'Route: default (general)',
      'Planned route: default (general)',
    ],
    [
      modelsHealth('routes', { default_route: null, model_routes: true }),
      "Route: Lead's model",
      "Planned route: Lead's model",
    ],
    [
      modelsHealth('subagents', { default_route: null, model_routes: false }),
      'Route: subagent model',
      'Planned route: subagent model',
    ],
    [{}, 'Route: default', 'Planned route: default'],
  ]
  for (const [health, expectedSent, expectedPlanned] of cases) {
    const { env, pane } = await openRouteMembers({ language: 'en', health, swarm: { members, runs } })
    try {
      assert.equal(routeText(pane, 'sent-known'), expectedSent)
      assert.equal(modelText(pane, 'sent-known'), 'lead-or-sub-m')
      assert.equal(routeText(pane, 'sent-pending'), expectedSent)
      assert.equal(absent(memberRow(pane, 'sent-pending'), '[data-member-model]'), true)
      assert.equal(routeText(pane, 'planned-none'), expectedPlanned)
      assert.equal(absent(memberRow(pane, 'planned-none'), '[data-member-model]'), true)
    } finally {
      await cleanup()
      env.unload()
    }
  }
})

test('long model ids truncate with ellipsis cleanly, keep full tooltip, and stay searchable (never matching Lead or option_hint)', async () => {
  const longReported = 'anthropic/claude-opus-4-6-20261213-extended-thinking-preview-v2'
  const longFirstReq = 'openai/gpt-6.3-astra-long-candidate-001'
  const retiredModel = 'google/gemini-4-pro-retired-marker'
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('long-worker', {
      option_hint: 'secret-hint-only',
      option: 'research',
      subagent_id: 'sa-long',
      dispatch_recorded: true,
      dispatch_option: 'research',
    }),
    member('req-worker', {
      option_hint: 'secret-hint-only',
      option: 'fast',
      subagent_id: 'sa-req',
      dispatch_recorded: true,
      dispatch_option: 'fast',
    }),
    member('old-worker', {
      option_hint: 'secret-hint-only',
      run_state: 'killed',
      status: 'done',
      killed_at: 1_800_000_060,
      subagent_id: 'sa-old',
      dispatch_recorded: true,
      dispatch_option: 'deep',
    }),
  ]
  const runs = [
    run('long-worker', {
      subagent_id: 'sa-long',
      requested_option: 'research',
      model: longReported,
      provider: 'anthropic',
      reasoning_effort: 'high',
    }),
    run('req-worker', {
      subagent_id: 'sa-req',
      requested_option: 'fast',
      model: longFirstReq,
      provider: 'openai',
    }),
    run('old-worker', {
      subagent_id: 'sa-old',
      requested_option: 'deep',
      model: retiredModel,
      provider: 'google',
      ended_at: 1_800_000_060,
      end_status: 'completed',
    }),
  ]
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
  const { env, pane } = await openRouteMembers({ language: 'en', health, swarm: { members, runs } })
  try {
    const row = memberRow(pane, 'long-worker')
    const el = modelEl(pane, 'long-worker')
    assert.equal(row !== null, true, 'long-worker row rendered')
    assert.equal(el !== null, true, 'long-worker model span rendered')

    // Ellipsis truncation CSS on model span, shrinkable Tip wrapper, row never hides overflow.
    assert.equal(el.style.whiteSpace, 'nowrap', 'model text stays single-line')
    assert.equal(el.style.overflow, 'hidden', 'model span clips with overflow: hidden')
    assert.equal(el.style.textOverflow, 'ellipsis', 'model span truncates with ellipsis')
    assert.equal(el.style.minWidth === '0' || el.style.minWidth === '0px', true, 'model span can shrink')
    assert.equal(el.style.maxWidth !== '' && el.style.maxWidth !== 'none', true, 'model span bounds maxWidth')
    assert.equal(el.getAttribute('tabindex'), '0', 'model span is keyboard focusable for its tooltip')
    assert.equal(row.style.overflow === 'hidden', false, 'row itself never hides overflow')

    // Full untruncated model id stays in text and tooltip.
    assert.equal(modelText(pane, 'long-worker'), longReported)
    assert.equal(modelTip(pane, 'long-worker'), `Hermes reported ${longReported} · Provider: anthropic · Effort: high`)

    const search = pane.querySelector('[data-members-search] input')
    assert.equal(search !== null, true, 'Search Members input exists')

    // Tail of long reported model matches only long-worker (never Lead).
    await type(search, 'preview-v2')
    assert.deepEqual(visibleRows(pane), ['long-worker'])

    // Tail of first-request Run model matches only req-worker.
    await type(search, 'candidate-001')
    assert.deepEqual(visibleRows(pane), ['req-worker'])

    // Model of collapsed Retired worker reveals and matches old-worker.
    await type(search, 'retired-marker')
    assert.deepEqual(visibleRows(pane), ['old-worker'])

    // Displayed route name is searchable and never matches Lead.
    await type(search, 'research')
    assert.deepEqual(visibleRows(pane), ['long-worker'])

    // option_hint is never searchable.
    await type(search, 'secret-hint-only')
    assert.deepEqual(visibleRows(pane), [])
  } finally {
    await cleanup()
    env.unload()
  }
})

test('en and pt-BR catalogs define all Member route and model keys with exact copy', () => {
  const expected = {
    'members.route.notRecorded': ['Route: not recorded yet', 'Rota: ainda não registrada'],
    'members.route.planned': ['Planned route: {route}', 'Rota prevista: {route}'],
    'members.route.planned.default': ['Planned route: default ({name})', 'Rota prevista: padrão ({name})'],
    'members.route.planned.lead': ["Planned route: Lead's model", 'Rota prevista: modelo do Lead'],
    'members.route.planned.subagent': ['Planned route: subagent model', 'Rota prevista: modelo dos subagentes'],
    'members.route.planned.unknown': ['Planned route: default', 'Rota prevista: padrão'],
    'members.model.provider': ['Provider: {provider}', 'Provedor: {provider}'],
    'members.model.effort': ['Effort: {effort}', 'Esforço: {effort}'],
  }
  for (const [key, [enText, ptText]] of Object.entries(expected)) {
    assert.equal(MESSAGES.en[key], enText, `en ${key}`)
    assert.equal(MESSAGES['pt-BR'][key], ptText, `pt-BR ${key}`)
  }
})

for (const [language, provLabel, effortLabel] of [
  ['en', 'Provider:', 'Effort:'],
  ['pt-BR', 'Provedor:', 'Esforço:'],
]) {
  test(`${language}: tooltip renders recorded effort (high/low/none) on Runs without mixing metadata and omits model on planned/dispatch-only rows`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
      member('sent-fast', {
        option: 'fast',
        subagent_id: 'sa-fast',
        dispatch_recorded: true,
        dispatch_option: 'fast',
      }),
      member('disp-fast', {
        option: 'fast',
        run_state: 'planned',
        status: 'queued',
        rule: 'awaiting_start',
        dispatch_recorded: true,
        dispatch_option: 'fast',
      }),
      member('sent-default', {
        option: null,
        subagent_id: 'sa-def',
        dispatch_recorded: true,
        dispatch_option: null,
      }),
      member('plan-fast', {
        option: 'fast',
        run_state: 'planned',
        status: 'queued',
        rule: 'awaiting_start',
        dispatch_recorded: false,
      }),
      member('sent-deep', {
        option: 'deep',
        subagent_id: 'sa-deep',
        dispatch_recorded: true,
        dispatch_option: 'deep',
      }),
      member('sent-off', {
        option: 'off',
        subagent_id: 'sa-off',
        dispatch_recorded: true,
        dispatch_option: 'off',
      }),
      member('reported-model-only', {
        option: 'fast',
        subagent_id: 'sa-rep',
        dispatch_recorded: true,
        dispatch_option: 'fast',
      }),
    ]
    const runs = [
      run('sent-fast', {
        subagent_id: 'sa-fast',
        requested_option: 'fast',
        route_settled: true,
        model: 'cheap-m',
        provider: 'openrouter',
        reasoning_effort: 'high',
      }),
      run('sent-default', {
        subagent_id: 'sa-def',
        requested_option: null,
        route_settled: true,
        model: 'cheap-m',
        provider: 'openrouter',
        reasoning_effort: 'high',
      }),
      run('sent-deep', {
        subagent_id: 'sa-deep',
        requested_option: 'deep',
        route_settled: true,
        model: 'deep-m',
        provider: 'anthropic',
        reasoning_effort: 'low',
      }),
      run('sent-off', {
        subagent_id: 'sa-off',
        requested_option: 'off',
        route_settled: true,
        model: 'off-m',
        provider: 'openrouter',
        reasoning_effort: 'none',
      }),
      run('reported-model-only', {
        subagent_id: 'sa-rep',
        requested_option: 'fast',
        route_settled: true,
        model: 'reported-only-m',
        provider: null,
        reasoning_effort: null,
      }),
    ]
    const health = modelsHealth('routes', { default_route: 'fast', model_routes: true })
    const { env, pane } = await openRouteMembers({ language, health, swarm: { members, runs } })
    try {
      const highTip = `${SAID[language]} cheap-m · ${provLabel} openrouter · ${effortLabel} high`
      assert.equal(modelTip(pane, 'sent-fast'), highTip)
      assert.equal(absent(memberRow(pane, 'disp-fast'), '[data-member-model]'), true)
      assert.equal(modelTip(pane, 'sent-default'), highTip)
      assert.equal(absent(memberRow(pane, 'plan-fast'), '[data-member-model]'), true)
      assert.equal(modelTip(pane, 'sent-deep'), `${SAID[language]} deep-m · ${provLabel} anthropic · ${effortLabel} low`)
      assert.equal(modelTip(pane, 'sent-off'), `${SAID[language]} off-m · ${provLabel} openrouter · ${effortLabel} none`)
      assert.equal(modelText(pane, 'reported-model-only'), 'reported-only-m')
      assert.equal(modelTip(pane, 'reported-model-only'), `${SAID[language]} reported-only-m`)
    } finally {
      await cleanup()
      env.unload()
    }
  })
}

test('multiple Runs show the most recent Run model (continue update, new subagent report/first-request, and pre-request new subagent never leaking older Run)', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('same-sa-updated', {
      option: 'fast',
      subagent_id: 'sa-same',
      dispatch_recorded: true,
      dispatch_option: 'fast',
    }),
    member('diff-sa-reported', {
      option: 'deep',
      subagent_id: 'sa-2',
      dispatch_recorded: true,
      dispatch_option: 'deep',
    }),
    member('diff-sa-first-req', {
      option: 'deep',
      subagent_id: 'sa-b',
      dispatch_recorded: true,
      dispatch_option: 'deep',
    }),
    member('diff-sa-pre-req', {
      option: 'deep',
      subagent_id: 'sa-p2',
      dispatch_recorded: true,
      dispatch_option: 'deep',
    }),
    member('diff-sa-unknown', {
      option: 'deep',
      subagent_id: 'sa-y',
      dispatch_recorded: false,
    }),
  ]
  const runs = [
    run('same-sa-updated', {
      subagent_id: 'sa-same',
      requested_option: 'fast',
      model: 'model-old',
      provider: 'p1',
      reasoning_effort: 'low',
      ended_at: 1_800_000_050,
      end_status: 'completed',
    }),
    run('same-sa-updated', {
      subagent_id: 'sa-same',
      requested_option: null,
      model: 'model-new',
      provider: 'p2',
      reasoning_effort: 'high',
    }),
    run('diff-sa-reported', {
      subagent_id: 'sa-1',
      requested_option: 'fast',
      model: 'model-old',
      provider: 'p1',
      reasoning_effort: 'low',
      ended_at: 1_800_000_050,
      end_status: 'completed',
    }),
    run('diff-sa-reported', {
      subagent_id: 'sa-2',
      requested_option: 'deep',
      model: 'model-new',
      provider: 'p2',
      reasoning_effort: 'high',
    }),
    run('diff-sa-first-req', {
      subagent_id: 'sa-a',
      requested_option: 'fast',
      model: 'model-old',
      provider: 'p1',
      reasoning_effort: 'low',
      ended_at: 1_800_000_050,
      end_status: 'completed',
    }),
    run('diff-sa-first-req', {
      subagent_id: 'sa-b',
      requested_option: 'deep',
      route_settled: true,
      model: 'model-new-req',
      provider: 'anthropic',
      reasoning_effort: 'high',
    }),
    run('diff-sa-pre-req', {
      subagent_id: 'sa-p1',
      requested_option: 'fast',
      model: 'model-old',
      provider: 'p1',
      reasoning_effort: 'low',
      ended_at: 1_800_000_050,
      end_status: 'completed',
    }),
    run('diff-sa-pre-req', {
      subagent_id: 'sa-p2',
      requested_option: 'deep',
      route_settled: true,
      model: null,
      provider: null,
      reasoning_effort: null,
    }),
    run('diff-sa-unknown', {
      subagent_id: 'sa-x',
      requested_option: 'fast',
      model: 'model-old',
      provider: 'p1',
      reasoning_effort: 'low',
      ended_at: 1_800_000_050,
      end_status: 'completed',
    }),
    run('diff-sa-unknown', {
      subagent_id: 'sa-y',
      requested_option: null,
      route_settled: false,
      model: null,
      provider: null,
      reasoning_effort: null,
    }),
  ]
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
  const { env, pane } = await openRouteMembers({ language: 'en', health, swarm: { members, runs } })
  try {
    assert.equal(modelText(pane, 'same-sa-updated'), 'model-new')
    assert.equal(modelTip(pane, 'same-sa-updated'), 'Hermes reported model-new · Provider: p2 · Effort: high')

    assert.equal(modelText(pane, 'diff-sa-reported'), 'model-new')
    assert.equal(modelTip(pane, 'diff-sa-reported'), 'Hermes reported model-new · Provider: p2 · Effort: high')

    assert.equal(modelText(pane, 'diff-sa-first-req'), 'model-new-req')
    assert.equal(modelTip(pane, 'diff-sa-first-req'), 'Hermes reported model-new-req · Provider: anthropic · Effort: high')

    assert.equal(routeText(pane, 'diff-sa-pre-req'), 'Route: deep')
    assert.equal(absent(memberRow(pane, 'diff-sa-pre-req'), '[data-member-model]'), true)

    assert.equal(routeText(pane, 'diff-sa-unknown'), 'Route: not recorded yet')
    assert.equal(absent(memberRow(pane, 'diff-sa-unknown'), '[data-member-model]'), true)
  } finally {
    await cleanup()
    env.unload()
  }
})

test('model ids preserve -high and -xhigh suffixes verbatim across reported and first-request Runs, truncate only via CSS, and stay searchable', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('rep-xhigh', {
      option: 'neon',
      subagent_id: 'sa-rep',
      dispatch_recorded: true,
      dispatch_option: 'neon',
    }),
    member('req-high', {
      option: 'opus',
      subagent_id: 'sa-req-high',
      dispatch_recorded: true,
      dispatch_option: 'opus',
    }),
    member('req-xhigh', {
      option: 'neon',
      subagent_id: 'sa-req-xhigh',
      dispatch_recorded: true,
      dispatch_option: 'neon',
    }),
    member('plan-neon', {
      option: 'neon',
      run_state: 'planned',
      status: 'queued',
      rule: 'awaiting_start',
      dispatch_recorded: false,
    }),
  ]
  const runs = [
    run('rep-xhigh', {
      subagent_id: 'sa-rep',
      requested_option: 'neon',
      route_settled: true,
      model: 'gemini-4-neon-xhigh',
      provider: 'google',
      reasoning_effort: 'xhigh',
    }),
    run('req-high', {
      subagent_id: 'sa-req-high',
      requested_option: 'opus',
      route_settled: true,
      model: 'claude-opus-4-6-high',
      provider: 'anthropic',
      reasoning_effort: 'high',
    }),
    run('req-xhigh', {
      subagent_id: 'sa-req-xhigh',
      requested_option: 'neon',
      route_settled: true,
      model: 'openai/gpt-6-preview-xhigh',
      provider: 'openai',
      reasoning_effort: 'xhigh',
    }),
  ]
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
  const { env, pane } = await openRouteMembers({ language: 'en', health, swarm: { members, runs } })
  try {
    assert.equal(modelText(pane, 'rep-xhigh'), 'gemini-4-neon-xhigh')
    assert.equal(modelTip(pane, 'rep-xhigh'), 'Hermes reported gemini-4-neon-xhigh · Provider: google · Effort: xhigh')

    assert.equal(modelText(pane, 'req-high'), 'claude-opus-4-6-high')
    assert.equal(modelTip(pane, 'req-high'), 'Hermes reported claude-opus-4-6-high · Provider: anthropic · Effort: high')

    assert.equal(modelText(pane, 'req-xhigh'), 'openai/gpt-6-preview-xhigh')
    assert.equal(modelTip(pane, 'req-xhigh'), 'Hermes reported openai/gpt-6-preview-xhigh · Provider: openai · Effort: xhigh')

    assert.equal(routeText(pane, 'plan-neon'), 'Planned route: neon')
    assert.equal(absent(memberRow(pane, 'plan-neon'), '[data-member-model]'), true)

    for (const name of ['rep-xhigh', 'req-high', 'req-xhigh']) {
      const el = modelEl(pane, name)
      assert.equal(el !== null, true, `${name} model span exists`)
      assert.equal(el.style.whiteSpace, 'nowrap', `${name} single-line`)
      assert.equal(el.style.overflow, 'hidden', `${name} CSS overflow hidden`)
      assert.equal(el.style.textOverflow, 'ellipsis', `${name} CSS ellipsis`)
      assert.equal(el.style.minWidth === '0' || el.style.minWidth === '0px', true, `${name} shrinkable`)
      assert.equal(el.style.maxWidth !== '' && el.style.maxWidth !== 'none', true, `${name} bounded maxWidth`)
    }

    const search = pane.querySelector('[data-members-search] input')
    assert.equal(search !== null, true, 'Search Members input exists')

    await type(search, '-xhigh')
    assert.deepEqual(visibleRows(pane), ['rep-xhigh', 'req-xhigh'])

    await type(search, '-high')
    assert.deepEqual(visibleRows(pane), ['req-high'])

    await type(search, 'gemini-4-neon-xhigh')
    assert.deepEqual(visibleRows(pane), ['rep-xhigh'])
  } finally {
    await cleanup()
    env.unload()
  }
})

const rowTips = (pane, name) =>
  [...(memberRow(pane, name)?.querySelectorAll('[data-tip]') ?? [])].map((el) => el.getAttribute('data-tip') ?? '')

for (const [language, routePrefix, provLabel, effortLabel] of [
  ['en', 'Route:', 'Provider:', 'Effort:'],
  ['pt-BR', 'Rota:', 'Provedor:', 'Esforço:'],
]) {
  test(`${language}: continued subagent model, provider, and effort come only from the latest Run (D1/D2/D3 probe)`, async (t) => {
    const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
    const lead = member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' })
    const makeWorker = (overrides = {}) =>
      member('deep-worker', {
        option: 'deep',
        subagent_id: 'sa-deep-cont',
        dispatch_recorded: true,
        dispatch_option: 'deep',
        ...overrides,
      })
    const d1Open = run('deep-worker', {
      subagent_id: 'sa-deep-cont',
      child_session_id: 'cs-deep-cont',
      requested_option: 'deep',
      route_settled: true,
      model: 'deep-m-xhigh',
      provider: 'custom',
      reasoning_effort: 'high',
    })
    const d1Done = { ...d1Open, ended_at: 1_800_000_050, end_status: 'completed' }
    const d2BeforeReq = run('deep-worker', {
      subagent_id: 'sa-deep-cont',
      child_session_id: 'cs-deep-cont',
      requested_option: null,
      route_settled: false,
      model: null,
      provider: null,
      reasoning_effort: null,
    })
    const d2AfterReq = run('deep-worker', {
      subagent_id: 'sa-deep-cont',
      child_session_id: 'cs-deep-cont',
      requested_option: null,
      route_settled: false,
      model: 'deep-m-xhigh',
      provider: 'custom',
      reasoning_effort: 'low',
    })
    const d2Done = { ...d2AfterReq, ended_at: 1_800_000_080, end_status: 'completed' }
    const d3Interrupted = run('deep-worker', {
      subagent_id: 'sa-deep-cont',
      child_session_id: 'cs-deep-cont',
      requested_option: null,
      route_settled: false,
      model: null,
      provider: null,
      reasoning_effort: null,
      ended_at: 1_800_000_090,
      end_status: 'interrupted',
    })

    await t.test('D1 first request shows deep-m-xhigh with provider custom and effort high', async () => {
      const { env, pane } = await openRouteMembers({
        language,
        health,
        swarm: { members: [lead, makeWorker()], runs: [d1Open] },
      })
      try {
        assert.equal(stampText(pane, 'deep-worker'), `${routePrefix} deep · deep-m-xhigh · high · 1 Run`)
        assert.equal(modelText(pane, 'deep-worker'), 'deep-m-xhigh')
        assert.equal(
          modelTip(pane, 'deep-worker'),
          `${SAID[language]} deep-m-xhigh · ${provLabel} custom · ${effortLabel} high`,
        )
        const search = pane.querySelector('[data-members-search] input')
        assert.equal(search !== null, true, 'D1 search input exists')
        await type(search, 'deep-m-xhigh')
        assert.deepEqual(visibleRows(pane), ['deep-worker'])
      } finally {
        await cleanup()
        env.unload()
      }
    })

    await t.test('D2 before first request shows route only without D1 model, tooltip, or search match', async () => {
      const { env, pane } = await openRouteMembers({
        language,
        health,
        swarm: { members: [lead, makeWorker()], runs: [d1Done, d2BeforeReq] },
      })
      try {
        assert.equal(routeText(pane, 'deep-worker'), `${routePrefix} deep`)
        assert.equal(stampText(pane, 'deep-worker'), `${routePrefix} deep · ${UNKNOWN[language]} · 2 Runs`)
        assert.equal(absent(memberRow(pane, 'deep-worker'), '[data-member-model]'), true)
        assert.equal(modelTip(pane, 'deep-worker'), null)
        const allText = `${textOf(memberRow(pane, 'deep-worker'))} ${rowTips(pane, 'deep-worker').join(' ')}`
        for (const forbidden of ['deep-m-xhigh', 'custom', 'high', provLabel, effortLabel]) {
          assert.equal(allText.includes(forbidden), false, `D2 pre-request must omit ${forbidden}`)
        }
        const search = pane.querySelector('[data-members-search] input')
        assert.equal(search !== null, true, 'D2 pre-request search input exists')
        await type(search, 'deep-m-xhigh')
        assert.deepEqual(visibleRows(pane), [])
        await type(search, 'deep')
        assert.deepEqual(visibleRows(pane), ['deep-worker'])
      } finally {
        await cleanup()
        env.unload()
      }
    })

    await t.test('D2 after first request shows D2 effort low instead of D1 high', async () => {
      const { env, pane } = await openRouteMembers({
        language,
        health,
        swarm: { members: [lead, makeWorker()], runs: [d1Done, d2AfterReq] },
      })
      try {
        assert.equal(stampText(pane, 'deep-worker'), `${routePrefix} deep · deep-m-xhigh · low · 2 Runs`)
        assert.equal(modelText(pane, 'deep-worker'), 'deep-m-xhigh')
        const tip = modelTip(pane, 'deep-worker')
        assert.equal(tip, `${SAID[language]} deep-m-xhigh · ${provLabel} custom · ${effortLabel} low`)
        assert.equal(tip?.includes(`${effortLabel} high`) ?? false, false)
        const search = pane.querySelector('[data-members-search] input')
        assert.equal(search !== null, true, 'D2 post-request search input exists')
        await type(search, 'deep-m-xhigh')
        assert.deepEqual(visibleRows(pane), ['deep-worker'])
      } finally {
        await cleanup()
        env.unload()
      }
    })

    await t.test('D3 interrupted before any request shows route only without D2 model, effort low, or search match', async () => {
      const { env, pane } = await openRouteMembers({
        language,
        health,
        swarm: {
          members: [
            lead,
            makeWorker({
              run_state: 'idle',
              status: 'needs_attention',
              rule: 'end_status == interrupted',
            }),
          ],
          runs: [d1Done, d2Done, d3Interrupted],
        },
      })
      try {
        assert.equal(routeText(pane, 'deep-worker'), `${routePrefix} deep`)
        assert.equal(stampText(pane, 'deep-worker'), `${routePrefix} deep · 3 Runs`)
        assert.equal(absent(memberRow(pane, 'deep-worker'), '[data-member-model]'), true)
        assert.equal(modelTip(pane, 'deep-worker'), null)
        const allText = `${textOf(memberRow(pane, 'deep-worker'))} ${rowTips(pane, 'deep-worker').join(' ')}`
        for (const forbidden of ['deep-m-xhigh', 'custom', 'low', 'high', provLabel, effortLabel]) {
          assert.equal(allText.includes(forbidden), false, `D3 interrupted must omit ${forbidden}`)
        }
        const search = pane.querySelector('[data-members-search] input')
        assert.equal(search !== null, true, 'D3 interrupted search input exists')
        await type(search, 'deep-m-xhigh')
        assert.deepEqual(visibleRows(pane), [])
      } finally {
        await cleanup()
        env.unload()
      }
    })
  })
}

test('bracketed model ids render verbatim in Members rows, tooltips, and search', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working' }),
    member('code-worker', {
      option: 'code',
      subagent_id: 'sa-code',
      dispatch_recorded: true,
      dispatch_option: 'code',
    }),
    member('req-worker', {
      option: 'code',
      subagent_id: 'sa-req',
      dispatch_recorded: true,
      dispatch_option: 'code',
    }),
  ]
  const runs = [
    run('code-worker', {
      subagent_id: 'sa-code',
      requested_option: 'code',
      route_settled: true,
      model: 'claude-opus-5-5[1m]',
      provider: null,
      reasoning_effort: 'high',
    }),
    run('req-worker', {
      subagent_id: 'sa-req',
      requested_option: 'code',
      route_settled: true,
      model: 'claude-opus-5-5[1m]',
      provider: 'anthropic',
      reasoning_effort: 'high',
    }),
  ]
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
  const { env, pane } = await openRouteMembers({ language: 'en', health, swarm: { members, runs } })
  try {
    assert.equal(stampText(pane, 'code-worker'), 'Route: code · claude-opus-5-5[1m] · high · 1 Run')
    assert.equal(modelText(pane, 'code-worker'), 'claude-opus-5-5[1m]')
    assert.equal(modelTip(pane, 'code-worker'), 'Hermes reported claude-opus-5-5[1m] · Effort: high')

    assert.equal(stampText(pane, 'req-worker'), 'Route: code · claude-opus-5-5[1m] · high · 1 Run')
    assert.equal(modelText(pane, 'req-worker'), 'claude-opus-5-5[1m]')
    assert.equal(modelTip(pane, 'req-worker'), 'Hermes reported claude-opus-5-5[1m] · Provider: anthropic · Effort: high')

    const search = pane.querySelector('[data-members-search] input')
    assert.equal(search !== null, true, 'Search Members input exists')
    await type(search, '[1m]')
    assert.deepEqual(visibleRows(pane), ['code-worker', 'req-worker'])
  } finally {
    await cleanup()
    env.unload()
  }
})
