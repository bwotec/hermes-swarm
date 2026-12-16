// An unannounced scope switch through host.state.focusedSessionOwner resets the pane cleanly.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  act,
  button,
  cleanup,
  click,
  hasButton,
  loadFakeSdk,
  loadPlugin,
  makeCtx,
  member,
  memberRow,
  openPane,
  run,
  textOf,
} from './harness.mjs'
import { modelsHealth, routeBackend } from './members-route.mjs'

afterEach(cleanup)

const MSG_A =
  "Member models is 'routes', but delegation.backend is 'default'. Members run on the subagent model. Turn on model routes (hermes delegation config) and start a new session."
const MSG_B_EN =
  "Member models is 'main', but no model route runs the main model (lead-b). Members run on the default route 'general'. Add a route with the main model or pick another setting."
const MSG_B_PT =
  "Member models está em 'main', mas nenhuma rota de modelo roda o modelo principal (lead-b). Os Membros rodam na rota padrão 'general'. Adicione uma rota com o modelo principal ou escolha outra opção."

const HEALTH_A = modelsHealth('routes', {
  member_models_available: false,
  member_models_reason: 'routes_backend',
  member_models_message: MSG_A,
  member_models_values: { backend: 'default' },
  default_route: null,
  model_routes: false,
})

const HEALTH_B = modelsHealth('main', {
  member_models_available: false,
  member_models_reason: 'main_no_route',
  member_models_message: MSG_B_EN,
  member_models_values: { model: 'lead-b', default_route: 'general' },
  default_route: 'general',
  model_routes: true,
})

const makeSwarmA = () => ({
  id: 'sw-a',
  title: 'Alpha',
  members: [
    member('coordinator', { role: 'coordinator' }),
    member('impl-a', { option: null, run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
    member('sent-a', { option: 'deep', subagent_id: 'sa-a' }),
  ],
  runs: [run('sent-a', { subagent_id: 'sa-a', requested_option: null, route_settled: true })],
  posts: [{ author: 'sent-a', text: 'alpha-only post' }],
})

const makeSwarmB = () => ({
  id: 'sw-b',
  title: 'Beta',
  members: [
    member('coordinator', { role: 'coordinator' }),
    member('impl-b', { option: null, run_state: 'planned', status: 'queued', rule: 'awaiting_start' }),
    member('sent-b', { option: 'deep', subagent_id: 'sa-b' }),
  ],
  runs: [run('sent-b', { subagent_id: 'sa-b', requested_option: null, route_settled: true })],
  posts: [{ author: 'sent-b', text: 'beta-only post' }],
})

const healthReads = (env) => env.paths().filter((p) => p === '/health').length
const chipMode = (pane) => pane.querySelector('[data-models-chip]')?.getAttribute('data-models-mode') ?? null
const chipText = (pane) => textOf(pane.querySelector('[data-models-chip]'))
const noticeText = (pane) => textOf(pane.querySelector('[data-models-notice]'))
const routeText = (pane, name) => textOf(memberRow(pane, name)?.querySelector('[data-member-route]'))
const liveText = (pane) => textOf(pane.querySelector('[data-live-state]'))

async function setupWithHost({
  backend,
  connectionId = null,
  profile = 'default',
  focusedSessionOwner = null,
  omitFocusedOwner = false,
}) {
  const { fake, host } = await loadFakeSdk()
  fake.reset()
  if (profile !== 'default') fake.profile.set(profile)
  if (connectionId !== null) fake.connectionId.set(connectionId)
  if (focusedSessionOwner !== null) fake.focusedSessionOwner.set(focusedSessionOwner)
  const savedDescriptor = Object.getOwnPropertyDescriptor(host.state, 'focusedSessionOwner')
  const restore = () => {
    if (omitFocusedOwner && savedDescriptor) {
      Object.defineProperty(host.state, 'focusedSessionOwner', savedDescriptor)
    }
  }
  if (omitFocusedOwner) delete host.state.focusedSessionOwner
  const fakeCtx = makeCtx(backend)
  const plugin = await loadPlugin()
  let registered = false
  try {
    plugin.register(fakeCtx.ctx)
    registered = true
  } catch (error) {
    restore()
    throw error
  }
  return {
    plugin,
    backend,
    fake,
    host,
    ...fakeCtx,
    teardown: async () => {
      try {
        await cleanup()
      } finally {
        try {
          if (registered) fakeCtx.unload()
        } finally {
          restore()
        }
      }
    },
  }
}

test('unannounced owner switch with a Swarm selected refreshes chip, notice, no-route form, and language with one new /health read', async () => {
  const backendA = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: HEALTH_A })
  const backendB = routeBackend({ language: 'pt-BR', swarms: [makeSwarmB()], health: HEALTH_B })
  const env = await setupWithHost({
    backend: backendA,
    connectionId: 'conn-a',
    profile: 'default',
    focusedSessionOwner: { connectionId: 'conn-a', profile: 'default' },
  })
  try {
    const pane = await openPane(env)
    await click(button(pane, /Alpha/))
    await env.tick()
    await click(button(pane, 'Members'))

    assert.equal(chipMode(pane), 'routes', 'starts on profile A chip mode')
    assert.equal(chipText(pane), 'Models: model routes', 'starts on profile A chip text')
    assert.equal(noticeText(pane), MSG_A, 'starts on profile A notice')
    assert.equal(routeText(pane, 'impl-a'), 'Planned route: subagent model', 'starts on profile A unplanned no-route form')
    assert.equal(routeText(pane, 'sent-a'), 'Route: subagent model', 'starts on profile A dispatched no-route form')
    assert.equal(liveText(pane), 'Live', 'starts in English')
    assert.equal(hasButton(pane, 'Members'), true, 'starts with English Members tab')

    const healthBefore = healthReads(env)
    env.backend.handle = backendB.handle
    await act(async () => {
      env.fake.focusedSessionOwner.set({ connectionId: 'conn-b', profile: 'default' })
    })
    assert.equal(env.fake.connectionId.get(), 'conn-a', 'window connectionId stayed unchanged')
    assert.equal(env.fake.profile.get(), 'default', 'window profile stayed unchanged')

    await env.tick()

    assert.equal(healthReads(env) - healthBefore, 1, 'exactly one new /health read after unannounced owner switch')
    assert.equal(chipMode(pane), 'main', 'chip mode updated to profile B')
    assert.equal(chipText(pane), 'Modelos: modelo principal', 'chip text and language updated to profile B')
    assert.equal(liveText(pane), 'Ao vivo', 'header language updated to profile B')
    assert.equal(textOf(pane).includes('alpha-only post'), false, 'old Swarm content is gone')
    assert.equal(hasButton(pane, /Alpha/), false, 'old Swarm is gone from list')
    assert.equal(hasButton(pane, /Beta/), true, 'new profile Swarm is shown on the list')

    await click(button(pane, /Beta/))
    await env.tick()
    assert.equal(hasButton(pane, 'Membros'), true, 'Swarm tabs use profile B language')
    assert.equal(hasButton(pane, 'Members'), false, 'old English tab label is gone')
    await click(button(pane, 'Membros'))

    assert.equal(chipMode(pane), 'main', 'Swarm view keeps profile B chip mode')
    assert.equal(chipText(pane), 'Modelos: modelo principal', 'Swarm view keeps profile B chip text')
    assert.equal(noticeText(pane), MSG_B_PT, 'notice matches profile B and language')
    assert.equal(routeText(pane, 'impl-b'), 'Rota prevista: padrão (general)', 'unplanned no-route form matches profile B')
    assert.equal(routeText(pane, 'sent-b'), 'Rota: padrão (general)', 'dispatched no-route form matches profile B')
    assert.equal(healthReads(env) - healthBefore, 1, 'opening profile B Swarm does not re-read /health')
  } finally {
    await env.teardown()
  }
})

test('unannounced owner switch on the Swarm list with no Swarm selected refreshes chip, notice, no-route form, and language with one new /health read', async () => {
  const backendA = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: HEALTH_A })
  const backendB = routeBackend({ language: 'auto', hermesLanguage: 'pt', swarms: [makeSwarmB()], health: HEALTH_B })
  const env = await setupWithHost({
    backend: backendA,
    connectionId: 'conn-a',
    profile: 'default',
    focusedSessionOwner: { connectionId: 'conn-a', profile: 'default' },
  })
  try {
    const pane = await openPane(env)

    assert.equal(hasButton(pane, /Alpha/), true, 'starts on the Swarm list with Alpha')
    assert.equal(hasButton(pane, 'Members'), false, 'no Swarm is selected')
    assert.equal(chipMode(pane), 'routes', 'list starts on profile A chip mode')
    assert.equal(chipText(pane), 'Models: model routes', 'list starts on profile A chip text')
    assert.equal(liveText(pane), 'Live', 'list starts in English')

    const healthBefore = healthReads(env)
    env.backend.handle = backendB.handle
    await act(async () => {
      env.fake.focusedSessionOwner.set({ connectionId: 'conn-b', profile: 'default' })
    })
    assert.equal(env.fake.connectionId.get(), 'conn-a', 'window connectionId stayed unchanged')
    assert.equal(env.fake.profile.get(), 'default', 'window profile stayed unchanged')

    await env.tick()

    assert.equal(healthReads(env) - healthBefore, 1, 'exactly one new /health read after unannounced owner switch on list')
    assert.equal(chipMode(pane), 'main', 'list chip mode updated to profile B')
    assert.equal(chipText(pane), 'Modelos: modelo principal', 'list chip text and language updated to profile B')
    assert.equal(liveText(pane), 'Ao vivo', 'list header language updated via hermes_language')
    assert.equal(hasButton(pane, /Beta/), true, 'profile B Swarm is on the list')
    assert.equal(hasButton(pane, /Alpha/), false, 'profile A Swarm left the list')

    await click(button(pane, /Beta/))
    await env.tick()
    assert.equal(hasButton(pane, 'Membros'), true, 'opened Swarm uses profile B language')
    assert.equal(hasButton(pane, 'Members'), false, 'old English tab label is gone')
    await click(button(pane, 'Membros'))

    assert.equal(noticeText(pane), MSG_B_PT, 'notice matches profile B and language')
    assert.equal(routeText(pane, 'impl-b'), 'Rota prevista: padrão (general)', 'unplanned no-route form matches profile B')
    assert.equal(routeText(pane, 'sent-b'), 'Rota: padrão (general)', 'dispatched no-route form matches profile B')
    assert.equal(healthReads(env) - healthBefore, 1, 'opening profile B Swarm does not re-read /health')
  } finally {
    await env.teardown()
  }
})

test('unannounced owner switch changing only focusedSessionOwner.profile resets and reads /health once', async () => {
  const backendA = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: HEALTH_A })
  const backendB = routeBackend({ language: 'pt-BR', swarms: [makeSwarmB()], health: HEALTH_B })
  const env = await setupWithHost({
    backend: backendA,
    connectionId: 'conn-a',
    profile: 'default',
    focusedSessionOwner: { connectionId: 'conn-a', profile: 'default' },
  })
  try {
    const pane = await openPane(env)
    assert.equal(chipMode(pane), 'routes')

    const healthBefore = healthReads(env)
    env.backend.handle = backendB.handle
    await act(async () => {
      env.fake.focusedSessionOwner.set({ connectionId: 'conn-a', profile: 'work' })
    })
    assert.equal(env.fake.connectionId.get(), 'conn-a', 'window connectionId stayed unchanged')
    assert.equal(env.fake.profile.get(), 'default', 'window profile stayed unchanged')

    await env.tick()

    assert.equal(healthReads(env) - healthBefore, 1, 'exactly one new /health read when owner profile changes')
    assert.equal(chipMode(pane), 'main', 'chip mode updated when owner profile changed')
    assert.equal(chipText(pane), 'Modelos: modelo principal', 'chip language updated when owner profile changed')
    assert.equal(hasButton(pane, /Beta/), true, 'new owner profile Swarm is shown')
  } finally {
    await env.teardown()
  }
})

test('with focusedSessionOwner unchanged, mount and subsequent list polls read /health no more often than base', async () => {
  for (const [label, owner] of [
    ['set owner', { connectionId: 'conn-a', profile: 'default' }],
    ['null owner', null],
  ]) {
    const backendA = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: HEALTH_A })
    const env = await setupWithHost({
      backend: backendA,
      connectionId: 'conn-a',
      profile: 'default',
      focusedSessionOwner: owner,
    })
    try {
      const pane = await openPane(env)
      const afterMount = healthReads(env)
      // Base 46bbadb performs 2 /health reads during register + mountPane, and 0 on subsequent polls.
      assert.equal(afterMount, 2, `${label}: mount reads /health exactly twice (register + pane mount)`)

      await env.tick()
      await env.tick()
      backendA.addPost('sw-a', { author: 'sent-a', text: 'new post on same owner' })
      await env.tick()
      assert.equal(healthReads(env), afterMount, `${label}: unchanged-owner list polls perform 0 extra /health reads`)

      await click(button(pane, /Alpha/))
      await env.tick()
      await env.tick()
      assert.equal(healthReads(env), afterMount, `${label}: selecting and polling Swarm performs 0 extra /health reads`)
    } finally {
      await env.teardown()
    }
  }
})

test('changing focusedSessionOwner to an equal value (new object with same fields or null to null) does nothing', async () => {
  const cases = [
    [
      'new object with equal connectionId and profile',
      'conn-a',
      { connectionId: 'conn-a', profile: 'default' },
      () => ({ connectionId: 'conn-a', profile: 'default' }),
    ],
    ['null to null', null, null, () => null],
  ]

  for (const [label, conn, initialOwner, nextOwner] of cases) {
    const backendA = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: HEALTH_A })
    const env = await setupWithHost({
      backend: backendA,
      connectionId: conn,
      profile: 'default',
      focusedSessionOwner: initialOwner,
    })
    try {
      const pane = await openPane(env)
      await click(button(pane, /Alpha/))
      await env.tick()
      await click(button(pane, 'Board'))
      assert.equal(textOf(pane).includes('alpha-only post'), true, `${label}: selected Swarm Board is open`)

      const healthBefore = healthReads(env)
      const timeoutsBefore = env.liveTimeouts().length

      await act(async () => {
        env.fake.focusedSessionOwner.set(nextOwner())
      })

      assert.equal(env.liveTimeouts().length, timeoutsBefore, `${label}: no reset refresh timer scheduled`)
      assert.equal(hasButton(pane, 'Board'), true, `${label}: selected Swarm stays open immediately`)
      assert.equal(textOf(pane).includes('alpha-only post'), true, `${label}: Board post stays intact immediately`)
      assert.equal(chipMode(pane), 'routes', `${label}: chip stays intact immediately`)

      await env.tick()

      assert.equal(healthReads(env), healthBefore, `${label}: 0 new /health reads on next poll`)
      assert.equal(hasButton(pane, 'Board'), true, `${label}: selected Swarm stays open after poll`)
      assert.equal(textOf(pane).includes('alpha-only post'), true, `${label}: Board post stays intact after poll`)
      assert.equal(chipText(pane), 'Models: model routes', `${label}: chip stays intact after poll`)
    } finally {
      await env.teardown()
    }
  }
})

test('a host without host.state.focusedSessionOwner mounts, polls, and resets on profile and connection switches as today', async () => {
  const backendA = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: HEALTH_A })
  const backendB = routeBackend({ language: 'pt-BR', swarms: [makeSwarmB()], health: HEALTH_B })
  const handleA = backendA.handle
  const handleB = backendB.handle
  const { host } = await loadFakeSdk()
  const env = await setupWithHost({
    backend: backendA,
    connectionId: 'conn-a',
    profile: 'default',
    omitFocusedOwner: true,
  })
  try {
    assert.equal(Object.hasOwn(env.host.state, 'focusedSessionOwner'), false, 'host omits focusedSessionOwner')

    const pane = await openPane(env)
    const afterMount = healthReads(env)
    assert.equal(afterMount, 2, 'mount reads /health twice without focusedSessionOwner')
    assert.equal(hasButton(pane, /Alpha/), true, 'list loads on host without focusedSessionOwner')
    assert.equal(chipMode(pane), 'routes')
    assert.equal(chipText(pane), 'Models: model routes')

    await env.tick()
    assert.equal(healthReads(env), afterMount, 'unchanged list poll reads /health 0 extra times')

    await click(button(pane, /Alpha/))
    await env.tick()
    await click(button(pane, 'Members'))
    assert.equal(noticeText(pane), MSG_A)
    assert.equal(routeText(pane, 'impl-a'), 'Planned route: subagent model')

    const beforeProfileSwitch = healthReads(env)
    env.backend.handle = handleB
    await act(async () => {
      env.fake.profile.set('work')
    })
    assert.equal(hasButton(pane, 'Members'), false, 'profile switch clears selected Swarm immediately')
    await env.tick()
    assert.equal(healthReads(env) - beforeProfileSwitch, 1, 'profile switch reads /health once')
    assert.equal(hasButton(pane, /Beta/), true, 'profile switch loads new profile list')
    assert.equal(chipMode(pane), 'main')
    assert.equal(chipText(pane), 'Modelos: modelo principal')

    await click(button(pane, /Beta/))
    await env.tick()
    assert.equal(hasButton(pane, 'Membros'), true)

    const beforeConnSwitch = healthReads(env)
    env.backend.handle = handleA
    await act(async () => {
      env.fake.connectionId.set('conn-b')
    })
    assert.equal(hasButton(pane, 'Membros'), false, 'connection switch clears selected Swarm immediately')
    await env.tick()
    assert.equal(healthReads(env) - beforeConnSwitch, 1, 'connection switch reads /health once')
    assert.equal(hasButton(pane, /Alpha/), true, 'connection switch loads new connection list')
    assert.equal(chipMode(pane), 'routes')
    assert.equal(chipText(pane), 'Models: model routes')
  } finally {
    await env.teardown()
  }
  assert.equal(Object.hasOwn(host.state, 'focusedSessionOwner'), true, 'host.state.focusedSessionOwner restored')
})

test('focusedSessionOwner switches reset and refresh auto member_models_effective cleanly across profiles and languages', async () => {
  const healthAutoRoutes = modelsHealth('auto', {
    member_models_effective: 'routes',
    member_models_reason: 'routes',
    default_route: 'general',
    model_routes: true,
  })
  const healthAutoSubagents = modelsHealth('auto', {
    member_models_effective: 'subagents',
    member_models_reason: 'subagents',
    default_route: null,
    model_routes: false,
  })
  const healthAutoUnknown = modelsHealth('auto', {
    member_models_effective: null,
    member_models_reason: null,
    default_route: null,
    model_routes: true,
  })
  const backendAutoEn = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: healthAutoRoutes })
  const backendAutoPt = routeBackend({ language: 'pt-BR', swarms: [makeSwarmB()], health: healthAutoSubagents })
  const backendAutoUnknown = routeBackend({ language: 'en', swarms: [makeSwarmA()], health: healthAutoUnknown })
  const backendExplicitOld = routeBackend({ language: 'en', swarms: [makeSwarmB()], health: HEALTH_A })

  const env = await setupWithHost({
    backend: backendAutoEn,
    connectionId: 'conn-a',
    profile: 'default',
    focusedSessionOwner: { connectionId: 'conn-a', profile: 'default' },
  })
  try {
    const pane = await openPane(env)
    assert.equal(chipMode(pane), 'auto', 'starts in auto mode on list')
    assert.equal(chipText(pane), 'Models: model routes (auto)', 'starts with English auto routes chip')

    await click(button(pane, /Alpha/))
    await env.tick()
    assert.equal(chipMode(pane), 'auto', 'Swarm view keeps auto mode')
    assert.equal(chipText(pane), 'Models: model routes (auto)', 'Swarm view keeps auto routes chip')

    const beforeSwitchToPt = healthReads(env)
    env.backend.handle = backendAutoPt.handle
    await act(async () => {
      env.fake.focusedSessionOwner.set({ connectionId: 'conn-b', profile: 'default' })
    })
    assert.equal(pane.querySelector('[data-models-chip]') === null, true, 'owner switch clears stale auto chip before refresh')
    await env.tick()

    assert.equal(healthReads(env) - beforeSwitchToPt, 1, 'exactly one /health read after switch to auto subagents profile')
    assert.equal(chipMode(pane), 'auto', 'chip mode stays auto on profile B')
    assert.equal(chipText(pane), 'Modelos: modelo dos subagentes (auto)', 'chip updates to pt-BR auto subagents')

    await click(button(pane, /Beta/))
    await env.tick()
    assert.equal(chipMode(pane), 'auto', 'Swarm view keeps auto mode on profile B')
    assert.equal(chipText(pane), 'Modelos: modelo dos subagentes (auto)', 'Swarm view keeps pt-BR auto subagents chip')

    const beforeSwitchToUnknown = healthReads(env)
    env.backend.handle = backendAutoUnknown.handle
    await act(async () => {
      env.fake.focusedSessionOwner.set({ connectionId: 'conn-b', profile: 'work' })
    })
    assert.equal(pane.querySelector('[data-models-chip]') === null, true, 'switch clears auto chip before refresh')
    await env.tick()

    assert.equal(healthReads(env) - beforeSwitchToUnknown, 1, 'exactly one /health read after switch to null effective auto')
    assert.equal(pane.querySelector('[data-models-chip]') === null, true, 'null effectiveMode with model_routes=true renders no chip')
    assert.equal(chipMode(pane), null, 'no stale effectiveMode survives owner reset')

    const beforeSwitchToExplicit = healthReads(env)
    env.backend.handle = backendExplicitOld.handle
    await act(async () => {
      env.fake.focusedSessionOwner.set({ connectionId: 'conn-a', profile: 'explicit' })
    })
    await env.tick()

    assert.equal(healthReads(env) - beforeSwitchToExplicit, 1, 'exactly one /health read after switch to explicit profile')
    assert.equal(chipMode(pane), 'routes', 'explicit mode without member_models_effective renders chip')
    assert.equal(chipText(pane), 'Models: model routes', 'explicit chip label stays byte-identical on old health payload')
  } finally {
    await env.teardown()
  }
})
