// Helper for Member models / Route desktop tests: wraps fakeBackend without editing harness.mjs.
import { button, click, fakeBackend, member, openMembers, openPane, setup } from './harness.mjs'

export function routeBackend({ language = 'en', hermesLanguage = null, swarms = [], health = {}, options = {} } = {}) {
  const backend = fakeBackend({ language, hermesLanguage, swarms })
  const origHandle = backend.handle.bind(backend)
  backend.handle = (requestPath, opts) => {
    const res = origHandle(requestPath, opts)
    const parts = new URL(requestPath, 'http://plugin.invalid').pathname.split('/').filter(Boolean)
    if (parts.length === 1 && parts[0] === 'health') {
      const { config, ...top } = health
      return { ...res, ...top, config: { ...res.config, ...(config ?? {}) } }
    }
    if (parts.length === 2 && parts[0] === 'swarms' && Array.isArray(res?.members)) {
      const swarm = backend.swarm(decodeURIComponent(parts[1]))
      const byName = new Map((swarm?.members ?? []).map((m) => [m.name, m]))
      return {
        ...res,
        members: res.members.map((m) => {
          const spec = byName.get(m.name)
          return {
            ...m,
            option: Object.hasOwn(options, m.name) ? options[m.name] : (spec?.option ?? null),
            dispatch_recorded: Boolean(spec?.dispatch_recorded),
            dispatch_option: spec?.dispatch_option ?? null,
            ...(spec?.configured_model !== undefined ? { configured_model: spec.configured_model } : {}),
            ...(spec?.configured_provider !== undefined ? { configured_provider: spec.configured_provider } : {}),
            ...(spec?.configured_reasoning_effort !== undefined
              ? { configured_reasoning_effort: spec.configured_reasoning_effort }
              : {}),
          }
        }),
      }
    }
    return res
  }
  return backend
}

export const modelsHealth = (mode, extra = {}) => ({
  config: { member_models: mode },
  member_models_available: true,
  member_models_reason: mode === 'main' ? 'main_inherit' : mode,
  member_models_message: null,
  member_models_values: null,
  default_route: null,
  model_routes: false,
  ...extra,
})

export async function openRouteMembers({ language = 'en', swarm = {}, health = {}, options = {} } = {}) {
  const backend = routeBackend({ language, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }], health, options })
  return openMembers({ language, backend })
}

export async function openRouteList({ language = 'en', swarms, health = {}, options = {} } = {}) {
  const list = swarms ?? [{ id: 'sw1', title: 'Ship', members: [member('coordinator', { role: 'coordinator' })] }]
  const backend = routeBackend({ language, swarms: list, health, options })
  const env = await setup({ language, backend })
  const pane = await openPane(env)
  return {
    env,
    pane,
    selectSwarm: async (label) => {
      await click(button(pane, label))
      await env.tick()
    },
  }
}
