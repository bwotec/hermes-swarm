// Member models header chip, unavailable notices (en, pt-BR, fallback, noText),
// and main_route information line in the Members tab.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, textOf } from './harness.mjs'
import { modelsHealth, openRouteList, openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

// Exact English sentences from swarm_board/core/member_models.py.
const MSG = {
  pinModel: "Member models is 'main', but delegation.model pins every subagent to sub-m. Members run on the subagent model. Clear delegation.model and delegation.provider (Settings \u25b8 Model \u25b8 Subagents) to follow the main model.",
  pinProvider: "Member models is 'main', but delegation.provider pins every subagent to provider 'openrouter'. Members run on the subagent model. Clear delegation.model and delegation.provider (Settings \u25b8 Model \u25b8 Subagents) to follow the main model.",
  pinBaseUrl: "Member models is 'main', but delegation.base_url pins every subagent to a custom endpoint. Members run on the subagent model. Clear delegation.base_url to follow the main model.",
  noRouteDefault: "Member models is 'main', but no model route runs the main model (lead-m). Members run on the default route 'general'. Add a route with the main model or pick another setting.",
  noRouteLead: "Member models is 'main', but no model route runs the main model (lead-m). Members run on the Lead's model. Add a route with the main model or pick another setting.",
  routesBackend: "Member models is 'routes', but delegation.backend is 'default'. Members run on the subagent model. Turn on model routes (hermes delegation config) and start a new session.",
  mainRouteHigh: "Members run on route 'general' (lead-m, effort high); the effort comes from the route, not the main model.",
  mainRouteNull: "Members run on route 'general' (lead-m, effort not set); the effort comes from the route, not the main model.",
}

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1')]

const assertBanner = (pane, selector, label) => {
  const el = pane.querySelector(selector)
  const search = pane.querySelector('[data-members-search]')
  assert.equal(el !== null, true, `${label}: ${selector} exists`)
  assert.equal(search !== null, true, `${label}: [data-members-search] exists`)
  assert.equal(Boolean(el.compareDocumentPosition(search) & 4), true, `${label}: sits above search`)
  assert.equal(el.hasAttribute('role') || el.hasAttribute('aria-live'), false, `${label}: static text`)
  return el
}

const withMembers = async (opts, fn) => {
  const { env, pane } = await openRouteMembers({ ...opts, swarm: { members: roster } })
  try { await fn(pane) } finally { await cleanup(); env.unload() }
}

test('header chip shows every mode on list and active/ended Swarms in en and pt-BR, with no notice for healthy modes', async () => {
  const modes = [
    ['subagents', 'subagents', 'subagents', 'Models: subagent model', 'Modelos: modelo dos subagentes'],
    ['main', 'main', 'main_inherit', 'Models: main model', 'Modelos: modelo principal'],
    ['routes', 'routes', 'routes', 'Models: model routes', 'Modelos: rotas de modelo'],
    ['auto', 'routes', 'routes', 'Models: model routes (auto)', 'Modelos: rotas de modelo (auto)'],
    ['auto', 'subagents', 'subagents', 'Models: subagent model (auto)', 'Modelos: modelo dos subagentes (auto)'],
  ]
  const swarms = [
    { id: 'sw1', title: 'Ship', state: 'active', members: roster },
    { id: 'sw2', title: 'Done', state: 'closed', members: roster },
  ]
  for (const [mode, effective, reason, enChip, ptChip] of modes) {
    for (const [language, expected] of [['en', enChip], ['pt-BR', ptChip]]) {
      const health = modelsHealth(mode, {
        member_models_effective: effective,
        member_models_reason: reason,
        model_routes: effective === 'routes',
      })
      const { env, pane, selectSwarm } = await openRouteList({ language, swarms, health })
      try {
        const checkChip = (where) => {
          const header = pane.querySelector('[data-swarm-header]')
          const live = header?.querySelector('[data-live-state]')
          const chip = header?.querySelector('[data-models-chip]')
          assert.equal(chip !== null, true, `${mode}/${effective}/${language}/${where}: chip exists`)
          assert.equal(chip.getAttribute('data-models-mode'), mode)
          assert.equal(textOf(chip), expected)
          assert.equal(Boolean(live && live.compareDocumentPosition(chip) & 4), true, `${where}: chip after live`)
        }
        checkChip('list')
        await selectSwarm(/Ship/)
        checkChip('active')
        await click(button(pane, language === 'pt-BR' ? 'Membros' : 'Members'))
        assert.equal(absent(pane, '[data-models-notice]'), true, `${mode}/${effective}/${reason}: no notice`)
        assert.equal(absent(pane, '[data-models-info]'), true, `${mode}/${effective}/${reason}: no info line`)
        await click(button(pane, 'Swarms'))
        await selectSwarm(/Done/)
        checkChip('closed')
      } finally { await cleanup(); env.unload() }
    }
  }
})

test('explicit modes keep byte-identical chip labels on old health payloads without member_models_effective', async () => {
  const modes = [
    ['subagents', 'subagents', 'Models: subagent model', 'Modelos: modelo dos subagentes'],
    ['main', 'main_inherit', 'Models: main model', 'Modelos: modelo principal'],
    ['routes', 'routes', 'Models: model routes', 'Modelos: rotas de modelo'],
  ]
  for (const [mode, reason, enChip, ptChip] of modes) {
    for (const [payloadLabel, extra] of [
      ['absent', {}],
      ['null', { member_models_effective: null }],
    ]) {
      for (const [language, expected] of [['en', enChip], ['pt-BR', ptChip]]) {
        const health = modelsHealth(mode, { member_models_reason: reason, model_routes: mode === 'routes', ...extra })
        const { env, pane, selectSwarm } = await openRouteList({ language, health })
        try {
          const checkChip = (where) => {
            const chip = pane.querySelector('[data-models-chip]')
            assert.equal(chip !== null, true, `${mode}/${payloadLabel}/${language}/${where}: chip exists`)
            assert.equal(chip.getAttribute('data-models-mode'), mode)
            assert.equal(textOf(chip), expected)
          }
          checkChip('list')
          await selectSwarm(/Ship/)
          checkChip('active')
        } finally { await cleanup(); env.unload() }
      }
    }
  }
})

test('no chip appears when /health Member models fields are null, unknown, or auto has an unusable effective mode', async () => {
  const nullHealth = {
    config: { member_models: null }, member_models_available: null, member_models_reason: null,
    member_models_message: null, member_models_values: null, default_route: null, model_routes: null,
  }
  const cases = [
    ['all null', nullHealth],
    ['all null with null effective', { ...nullHealth, member_models_effective: null }],
    ['unknown configured mode', { config: { member_models: 'bogus' } }],
    ['unknown configured mode with valid effective', { config: { member_models: 'bogus' }, member_models_effective: 'routes', model_routes: true }],
    ['auto with missing effective', { config: { member_models: 'auto' }, model_routes: true }],
    ['auto with null effective and model_routes true', modelsHealth('auto', { member_models_effective: null, model_routes: true })],
    ['auto with main effective', modelsHealth('auto', { member_models_effective: 'main', model_routes: true })],
    ['auto with unknown effective', modelsHealth('auto', { member_models_effective: 'bogus', model_routes: true })],
    ['auto with auto effective', modelsHealth('auto', { member_models_effective: 'auto', model_routes: true })],
    ['auto with empty effective', modelsHealth('auto', { member_models_effective: '', model_routes: true })],
    ['auto with numeric effective', modelsHealth('auto', { member_models_effective: 42, model_routes: true })],
    ['auto with array effective', modelsHealth('auto', { member_models_effective: ['routes'], model_routes: true })],
  ]
  for (const [label, health] of cases) {
    const { env, pane, selectSwarm } = await openRouteList({ health })
    try {
      assert.equal(absent(pane, '[data-models-chip]'), true, `${label}: no chip on list`)
      await selectSwarm(/Ship/)
      assert.equal(absent(pane, '[data-models-chip]'), true, `${label}: no chip on Swarm`)
      await click(button(pane, 'Members'))
      assert.equal(absent(pane, '[data-models-notice]'), true, `${label}: no notice`)
      assert.equal(absent(pane, '[data-models-info]'), true, `${label}: no info line`)
    } finally { await cleanup(); env.unload() }
  }
})

test('unavailable notices render exact English and constructed pt-BR text, plus noText when message is null', async () => {
  const cases = [
    ['main', 'main_pinned', MSG.pinModel, { pin: 'model', model: 'sub-m' },
      "Member models está em 'main', mas delegation.model fixa todo subagente em sub-m. Os Membros rodam no modelo dos subagentes. Limpe delegation.model e delegation.provider (Settings \u25b8 Model \u25b8 Subagents) para seguir o modelo principal."],
    ['main', 'main_pinned', MSG.pinProvider, { pin: 'provider', provider: 'openrouter' },
      "Member models está em 'main', mas delegation.provider fixa todo subagente no provedor 'openrouter'. Os Membros rodam no modelo dos subagentes. Limpe delegation.model e delegation.provider (Settings \u25b8 Model \u25b8 Subagents) para seguir o modelo principal."],
    ['main', 'main_pinned', MSG.pinBaseUrl, { pin: 'base_url' },
      "Member models está em 'main', mas delegation.base_url fixa todo subagente num endpoint próprio. Os Membros rodam no modelo dos subagentes. Limpe delegation.base_url para seguir o modelo principal."],
    ['main', 'main_no_route', MSG.noRouteDefault, { model: 'lead-m', default_route: 'general' },
      "Member models está em 'main', mas nenhuma rota de modelo roda o modelo principal (lead-m). Os Membros rodam na rota padrão 'general'. Adicione uma rota com o modelo principal ou escolha outra opção."],
    ['main', 'main_no_route', MSG.noRouteLead, { model: 'lead-m', default_route: null },
      "Member models está em 'main', mas nenhuma rota de modelo roda o modelo principal (lead-m). Os Membros rodam no modelo do Lead. Adicione uma rota com o modelo principal ou escolha outra opção."],
    ['routes', 'routes_backend', MSG.routesBackend, { backend: 'default' },
      "Member models está em 'routes', mas delegation.backend é 'default'. Os Membros rodam no modelo dos subagentes. Ative as rotas de modelo (hermes delegation config) e comece uma nova sessão."],
    ['main', 'main_backend_unsupported', null, null,
      "Member models está em 'main', mas não está disponível com esta configuração de subagentes. Os Membros são enviados sem rota."],
  ]
  const enNoText = "Member models is 'main', but it is not available with this subagent setup. Members are sent with no route."
  for (const [mode, reason, message, values, ptText] of cases) {
    const health = modelsHealth(mode, { member_models_available: false, member_models_reason: reason, member_models_message: message, member_models_values: values })
    for (const [language, expected] of [['en', message ?? enNoText], ['pt-BR', ptText]]) {
      await withMembers({ language, health }, (pane) => {
        const notice = assertBanner(pane, '[data-models-notice]', `${reason}/${language}`)
        assert.equal(textOf(notice), expected)
        assert.equal(absent(pane, '[data-models-info]'), true)
      })
    }
  }
})

test('pt-BR falls back to the English message inside [lang="en"] when values are missing, unknown, or incomplete', async () => {
  for (const [label, values] of [['null values', null], ['unknown pin', { pin: 'other' }], ['missing model', { pin: 'model' }]]) {
    const health = modelsHealth('main', { member_models_available: false, member_models_reason: 'main_pinned', member_models_message: MSG.pinModel, member_models_values: values })
    await withMembers({ language: 'pt-BR', health }, (pane) => {
      const notice = assertBanner(pane, '[data-models-notice]', label)
      const fallback = notice.querySelector('[lang="en"]')
      assert.equal(fallback !== null, true, `${label}: [lang="en"] wrapper exists`)
      assert.equal(textOf(fallback), MSG.pinModel)
    })
  }
})

test('main_route renders the quiet information line in en and pt-BR, including null effort', async () => {
  const cases = [
    ['high', MSG.mainRouteHigh, "Os Membros rodam na rota 'general' (lead-m, esforço high); o esforço vem da rota, não do modelo principal."],
    [null, MSG.mainRouteNull, "Os Membros rodam na rota 'general' (lead-m, esforço não definido); o esforço vem da rota, não do modelo principal."],
  ]
  for (const [effort, enText, ptText] of cases) {
    const health = modelsHealth('main', { member_models_reason: 'main_route', member_models_message: enText, member_models_values: { route: 'general', model: 'lead-m', effort }, default_route: 'general', model_routes: true })
    for (const [language, expected] of [['en', enText], ['pt-BR', ptText]]) {
      await withMembers({ language, health }, (pane) => {
        const info = assertBanner(pane, '[data-models-info]', `main_route/${effort}/${language}`)
        assert.equal(textOf(info), expected)
        assert.equal(absent(pane, '[data-models-notice]'), true)
      })
    }
  }
})
