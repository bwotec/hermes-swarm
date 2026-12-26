import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  React,
  absent,
  act,
  button,
  cleanup,
  click,
  hasButton,
  loadFakeSdk,
  member,
  mount,
  openPane,
  setDocumentHidden,
  settle,
  setup,
  textOf,
  unmount,
} from './harness.mjs'

afterEach(cleanup)

const isListPath = (p) => p === '/swarms' || p.startsWith('/swarms?')
const bodyStatuses = (pane) => [...pane.querySelectorAll('[role="status"]')].filter((el) => !el.closest('[data-swarm-header]'))

/** Run only currently live timeouts (e.g. registration prefetch), without triggering intervals. */
async function flushLiveTimeouts(env) {
  await act(async () => {
    for (const timer of env.liveTimeouts()) {
      timer.live = false
      await timer.fn()
    }
  })
  await settle()
}

/** Mount the pane without running `env.tick()`, so the caller controls the first `/swarms` response. */
async function mountPaneDirect(env) {
  const row = env.contribution('palette').data
  await mount(React.createElement(row.icon))
  await act(async () => {
    row.run()
  })
  return mount(env.fake.lastWorkspace().options.render())
}

/** Hold the first backend request matching `match` until `release(inFlight)` is called. */
function holdFirstRequest(env, match, { failWith = null } = {}) {
  const orig = env.backend.handle
  let settleHeld = null
  let heldCount = 0
  let lastAnswer = null
  env.backend.handle = (requestPath, opts) => {
    if (match(requestPath) && heldCount === 0) {
      heldCount += 1
      if (failWith) {
        return new Promise((_, reject) => {
          settleHeld = () => reject(failWith)
        })
      }
      const answer = orig(requestPath, opts)
      lastAnswer = answer
      return new Promise((resolve) => {
        settleHeld = () => resolve(answer)
      })
    }
    return orig(requestPath, opts)
  }
  return {
    held: () => heldCount,
    answer: () => lastAnswer,
    async release(inFlight = []) {
      env.backend.handle = orig
      const go = settleHeld
      settleHeld = null
      await act(async () => {
        go?.()
        await Promise.allSettled(inFlight)
      })
      await settle()
    },
  }
}

function assertNoCssAnimation(root, label) {
  for (const el of root.querySelectorAll('*')) {
    assert.equal(el.style.animation || '', '', `${label}: no inline CSS animation`)
    assert.equal(el.style.animationName || '', '', `${label}: no inline CSS animationName`)
  }
}

test('with no Swarms the pane shows a compact empty state, never a setup form', async () => {
  const env = await setup()
  const pane = await openPane(env)
  assert.match(textOf(pane), /No Swarms in this profile yet/)
  assert.match(textOf(pane), /Describe a goal in chat\. Its board and team will appear here\./)
  assert.ok(hasButton(pane, 'Draft a Swarm in chat'))
  assert.equal(pane.querySelectorAll('input, textarea, select, form').length, 0)
})

test('the empty-state button prefills the composer with a starter prompt and never sends it', async () => {
  const env = await setup()
  const pane = await openPane(env)
  await click(button(pane, 'Draft a Swarm in chat'))
  assert.equal(env.fake.composerInserts.length, 1)
  const insert = env.fake.composerInserts[0]
  assert.match(insert.text, /swarm-board:coordinator/)
  assert.equal(env.fake.submits.length, 0)
  assert.ok(env.calls.every((c) => !c.opts || !c.opts.method), 'no write request')
})

test('when no composer takes the starter prompt it is copied to the clipboard instead', async () => {
  const env = await setup()
  env.fake.composerAccepts = false
  const pane = await openPane(env)
  await click(button(pane, 'Draft a Swarm in chat'))
  assert.equal(env.fake.clipboard.length, 1)
  assert.match(env.fake.clipboard[0], /swarm-board:coordinator/)
  assert.match(textOf(pane), /Copied to the clipboard/)
})

test('existing Swarms are listed at once, newest state and counts visible', async () => {
  const env = await setup({
    swarms: [
      { id: 'sw1', title: 'Ship the parser', members: [member('impl-1'), member('impl-2')] },
      { id: 'sw2', title: 'Old cleanup', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] },
    ],
  })
  const pane = await openPane(env)
  const text = textOf(pane)
  assert.match(text, /Ship the parser/)
  assert.match(text, /Old cleanup/)
  assert.match(textOf(button(pane, /Ship the parser/)), /2 running/)
  assert.match(textOf(button(pane, /Old cleanup/)), /Closed/)
})

test('when the backend cannot be reached the first screen says so and recovers on a later poll', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }] })
  const handle = env.backend.handle
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.startsWith('/swarms')) throw Object.assign(new Error('503'), { body: { detail: { code: 'db_unavailable' } } })
    return handle(requestPath, opts)
  }
  const pane = await openPane(env)
  assert.match(textOf(pane), /busy or unavailable/)
  env.backend.handle = handle
  await env.tick()
  assert.ok(hasButton(pane, /Ship the parser/))
})

test('opening the pane re-reads config.language', async () => {
  const env = await setup()
  let pane = await openPane(env)
  assert.ok(hasButton(pane, 'Draft a Swarm in chat'))
  await cleanup()
  env.backend.language = 'pt-BR'
  pane = await openPane(env)
  assert.ok(hasButton(pane, 'Rascunhar um Swarm no chat'))
})

test('the Members tab is the fourth of the six tabs; Board and Members carry their counts', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship the parser/))
  await env.tick()
  const tabs = [...pane.querySelectorAll('[role="tab"]')].map(textOf)
  assert.deepEqual(tabs, ['Overview', 'Board 0', 'Decisions', 'Members 1', 'Graph', 'Raw'])
})

test('a directive for an unknown Swarm shows a not-found message instead of crashing', async () => {
  const env = await setup()
  const directive = env.contribution('transcript.directives').data
  const card = await mount(directive.render({ attrs: { id: 'nope' }, sessionId: null, streaming: false }))
  await click(button(card, '🐜 Open the Swarm UI'))
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  assert.match(textOf(pane), /was not found/)
})

test('picking a Swarm opens its view with the tab bar, and Back returns to the list', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship the parser/))
  await env.tick()
  for (const label of ['Overview', 'Board', 'Members', 'Raw']) assert.ok(hasButton(pane, label), label)
  await click(button(pane, 'Swarms'))
  assert.ok(hasButton(pane, /Ship the parser/))
  assert.equal(hasButton(pane, 'Overview'), false)
})

test('while the Swarm list load is pending, the pane shows Checking for Swarms… as status and never shows the empty state (en and pt-BR)', async () => {
  for (const [language, expected] of [
    ['en', 'Checking for Swarms…'],
    ['pt-BR', 'Procurando Swarms…'],
  ]) {
    const env = await setup({ language, swarms: [] })
    const held = holdFirstRequest(env, isListPath)
    let inFlight = []
    try {
      const pane = await mountPaneDirect(env)
      inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(held.held(), 1, `${language}: initial /swarms request is pending`)
      const bodyStatuses = [...pane.querySelectorAll('[role="status"]')].filter((el) => !el.hasAttribute('data-live-state'))
      assert.equal(bodyStatuses.length, 1, `${language}: one loading status outside header`)
      assert.equal(textOf(bodyStatuses[0]), expected, `${language}: list loading text`)
      assert.equal(bodyStatuses[0].getAttribute('aria-live'), null, `${language}: omits explicit aria-live`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language}: no empty scene while pending`)
      assert.equal(absent(pane, '[data-empty-waiting]'), true, `${language}: no waiting line while pending`)
      assert.equal(hasButton(pane, /Draft a Swarm in chat|Rascunhar um Swarm no chat/), false, `${language}: no Draft a Swarm in chat button while pending`)
      assert.doesNotMatch(
        textOf(pane),
        /No Swarms|Ainda não há Swarms|Waiting for a Swarm|Aguardando um Swarm/,
        `${language}: no empty-state copy while pending`,
      )
      await held.release(inFlight)
      assert.equal(textOf(pane).includes(expected), false, `${language}: list loading text cleared after load`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${language}: empty state appears only after list settles`)
    } finally {
      await held.release(inFlight)
      await cleanup()
      env.unload()
    }
  }
})

test('while a selected Swarm loads, the pane shows Opening this Swarm…, counts the tabs from the list, renders a quiet placeholder, and never shows the empty state (en and pt-BR)', async () => {
  for (const [language, loadingText, facts, expectedTabs, expectedNames, expectedLoadedBoard, expectedLoadedMembers] of [
    ['en', 'Opening this Swarm…', '2 members · 3 posts · 2 running', ['Overview', 'Board 3', 'Decisions', 'Members 2', 'Graph', 'Raw'], ['Overview', 'Board, 3 posts', 'Decisions', 'Members, 2 slots, Lead excluded', 'Graph', 'Raw'], 'Board 3', 'Members 2'],
    ['pt-BR', 'Abrindo este Swarm…', '2 membros · 3 posts · 2 em execução', ['Visão geral', 'Board 3', 'Decisões', 'Membros 2', 'Grafo', 'Raw'], ['Visão geral', 'Board, 3 posts', 'Decisões', 'Membros, 2 vagas, sem contar o Lead', 'Grafo', 'Raw'], 'Board 3', 'Membros 2'],
  ]) {
    const env = await setup({
      language,
      swarms: [
        {
          id: 'sw1',
          title: 'Ship the parser',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('impl-2')],
          posts: [{ text: 'first' }, { text: 'second' }, { text: 'third' }],
        },
      ],
    })
    const pane = await openPane(env)
    const held = holdFirstRequest(env, (p) => p === '/swarms/sw1')
    let inFlight = []
    try {
      await click(button(pane, /Ship the parser/))
      inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(held.held(), 1, `${language}: detail GET is pending`)

      const tabs = [...pane.querySelectorAll('[role="tab"]')]
      assert.equal(tabs.length, 6, `${language}: six tabs stay visible while detail loads`)
      assert.deepEqual(tabs.map(textOf), expectedTabs, `${language}: tabs show the counts of the list while pending`)
      assert.deepEqual(tabs.map((tab) => tab.getAttribute('aria-label') ?? textOf(tab)), expectedNames, `${language}: the accessible names say what each count is`)

      const panel = pane.querySelector('[role="tabpanel"]')
      assert.equal(panel !== null, true, `${language}: tabpanel exists while loading`)
      assert.equal(panel.querySelector('[aria-busy="true"] [data-loading-placeholder]') !== null, true, `${language}: the placeholder's region inside the loading tabpanel is aria-busy`)
      const statuses = [...panel.querySelectorAll('[role="status"]')]
      assert.equal(statuses.length, 1, `${language}: one status element inside loading tabpanel`)
      assert.equal(textOf(statuses[0]), loadingText, `${language}: selected Swarm loading text`)
      assert.equal(statuses[0].getAttribute('aria-live'), null, `${language}: omits explicit aria-live`)

      const placeholder = panel.querySelector('[data-loading-placeholder]')
      assert.equal(placeholder !== null, true, `${language}: quiet placeholder layout rendered`)
      assert.equal(placeholder.getAttribute('aria-hidden'), 'true', `${language}: placeholder is aria-hidden`)
      assert.equal(Boolean(statuses[0].compareDocumentPosition(placeholder) & 4), true, `${language}: placeholder sits under status line`)
      assert.equal(placeholder.querySelectorAll('*').length > 0, true, `${language}: placeholder contains static layout shapes`)
      assert.equal(textOf(placeholder), '', `${language}: placeholder has no text or fake numbers`)
      assert.equal(textOf(panel), `${loadingText}${facts}`, `${language}: the only numbers in the loading panel are those of the list`)
      assertNoCssAnimation(placeholder, `${language} placeholder`)

      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language}: no empty scene while selected Swarm loads`)
      assert.equal(absent(pane, '[data-empty-waiting]'), true, `${language}: no waiting line while selected Swarm loads`)
      assert.equal(hasButton(pane, /Draft a Swarm in chat|Rascunhar um Swarm no chat/), false, `${language}: no Draft a Swarm in chat button while selected Swarm loads`)
      assert.doesNotMatch(textOf(pane), /No Swarms|Ainda não há Swarms/, `${language}: no empty copy while selected Swarm loads`)

      await held.release(inFlight)
      assert.equal(absent(pane, '[data-loading-placeholder]'), true, `${language}: placeholder removed once detail loads`)
      assert.equal(textOf(pane).includes(loadingText), false, `${language}: loading text removed once detail loads`)
      assert.equal(textOf(pane.querySelector('[role="tab"][data-tab="board"]')), expectedLoadedBoard)
      assert.equal(textOf(pane.querySelector('[role="tab"][data-tab="members"]')), expectedLoadedMembers)
    } finally {
      await held.release(inFlight)
      await cleanup()
      env.unload()
    }
  }
})

test('while the Raw tab loads, it shows Loading History… as status instead of Checking for Swarms… (en and pt-BR)', async () => {
  for (const [language, tabLabel, expected] of [
    ['en', 'Raw', 'Loading History…'],
    ['pt-BR', 'Raw', 'Carregando Histórico…'],
  ]) {
    const env = await setup({
      language,
      swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }],
    })
    const pane = await openPane(env)
    await click(button(pane, /Ship the parser/))
    await env.tick()
    const held = holdFirstRequest(env, (p) => p === '/swarms/sw1/raw')
    try {
      await click(button(pane, tabLabel))
      assert.equal(held.held(), 1, `${language}: raw GET is pending`)
      const panel = pane.querySelector('[role="tabpanel"]')
      assert.equal(panel !== null, true, `${language}: raw tabpanel exists`)
      const statuses = [...panel.querySelectorAll('[role="status"]')]
      assert.equal(statuses.length, 1, `${language}: one status element in loading Raw tab`)
      assert.equal(textOf(statuses[0]), expected, `${language}: Raw loading text`)
      assert.doesNotMatch(textOf(panel), /Checking for Swarms|Procurando Swarms|Loading Swarms|Carregando Swarms/, `${language}: never uses list loading text`)
      await held.release()
      assert.equal(textOf(pane).includes(expected), false, `${language}: Raw loading status clears after load`)
    } finally {
      await held.release()
      await cleanup()
      env.unload()
    }
  }
})

test('the empty list names this profile, explains how to start without mentioning the conversation or internal roles, and keeps the waiting line and starter button (en and pt-BR)', async () => {
  const cases = [
    {
      language: 'en',
      title: 'No Swarms in this profile yet',
      body: 'Describe a goal in chat. Its board and team will appear here.',
      waiting: 'Waiting for a Swarm',
      start: 'Draft a Swarm in chat',
    },
    {
      language: 'pt-BR',
      title: 'Ainda não há Swarms neste perfil',
      body: 'Descreva um objetivo no chat. O board e a equipe aparecem aqui.',
      waiting: 'Aguardando um Swarm',
      start: 'Rascunhar um Swarm no chat',
    },
  ]
  for (const { language, title, body, waiting, start } of cases) {
    const env = await setup({ language, swarms: [] })
    try {
      const pane = await openPane(env)
      const text = textOf(pane)
      assert.equal(text.includes(title), true, `${language}: profile-scoped empty title`)
      assert.equal(text.includes(body), true, `${language}: empty body explains how to start and what appears`)
      assert.doesNotMatch(text, /\bconversation\b|\bconversa\b/i, `${language}: never claims the conversation has no Swarm`)
      assert.doesNotMatch(text, /\bLead\b|\bsubagents?\b|\bsubagentes?\b/i, `${language}: avoids internal Lead/subagent jargon`)
      const waitingEl = pane.querySelector('[data-empty-waiting]')
      assert.equal(waitingEl !== null, true, `${language}: quiet waiting line exists`)
      assert.equal(textOf(waitingEl), waiting, `${language}: waiting line text unchanged`)
      const dot = waitingEl.querySelector('[data-empty-wait-dot]')
      assert.equal(dot !== null, true, `${language}: muted waiting dot exists`)
      assert.equal(dot.getAttribute('aria-hidden'), 'true', `${language}: waiting dot is decorative`)
      assert.equal(dot.style.background, 'var(--ui-text-secondary)', `${language}: waiting dot uses muted secondary ink`)
      assert.equal(hasButton(pane, start), true, `${language}: Draft a Swarm in chat button preserved`)
    } finally {
      await cleanup()
      env.unload()
    }
  }
})

test('under reduced motion, list loading, empty list, and selected Swarm loading placeholder start no animation', async () => {
  const proto = window.Element.prototype
  const origAnimateDesc = Object.getOwnPropertyDescriptor(proto, 'animate')
  const origMatchMedia = window.matchMedia
  const calls = []
  proto.animate = function animate() {
    calls.push(this.tagName)
    return { cancel() {} }
  }
  window.matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query })

  try {
    // 1. List loading + 2. Empty list
    const emptyEnv = await setup({ swarms: [] })
    const listHeld = holdFirstRequest(emptyEnv, isListPath)
    let listInFlight = []
    try {
      const pane = await mountPaneDirect(emptyEnv)
      listInFlight = emptyEnv.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(listHeld.held(), 1, 'list load is pending')
      assert.equal(textOf(pane.querySelector('[role="status"]:not([data-live-state])')), 'Checking for Swarms…')
      assert.equal(calls.length, 0, 'list loading starts no Element.animate() calls under reduced motion')
      assertNoCssAnimation(pane, 'reduced-motion list loading')
      assert.equal(emptyEnv.liveIntervals().filter((t) => t.ms === 250).length, 0, 'no ant ticker during list loading')

      await listHeld.release(listInFlight)
      assert.equal(absent(pane, '[data-empty-waiting]'), false, 'empty state rendered')
      assert.equal(calls.length, 0, 'empty list starts no Element.animate() calls under reduced motion')
      assertNoCssAnimation(pane, 'reduced-motion empty list')
      assert.equal(emptyEnv.liveIntervals().filter((t) => t.ms === 250).length, 0, 'no ant ticker on empty list')
    } finally {
      await listHeld.release(listInFlight)
      await cleanup()
      emptyEnv.unload()
    }

    // 3. Selected Swarm loading (with quiet placeholder)
    const detailEnv = await setup({
      swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')], posts: [{ text: 'hi' }] }],
    })
    const pane = await openPane(detailEnv)
    const detailHeld = holdFirstRequest(detailEnv, (p) => p === '/swarms/sw1')
    let detailInFlight = []
    try {
      await click(button(pane, /Ship the parser/))
      detailInFlight = detailEnv.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(detailHeld.held(), 1, 'selected Swarm detail load is pending')
      assert.equal(absent(pane, '[data-loading-placeholder]'), false, 'placeholder present while detail loads')
      assert.equal(calls.length, 0, 'selected Swarm loading starts no Element.animate() calls under reduced motion')
      assertNoCssAnimation(pane, 'reduced-motion selected Swarm loading')
      assert.equal(detailEnv.liveIntervals().filter((t) => t.ms === 250).length, 0, 'no ant ticker during selected Swarm loading')
    } finally {
      await detailHeld.release(detailInFlight)
      await cleanup()
      detailEnv.unload()
    }
  } finally {
    if (origAnimateDesc) Object.defineProperty(proto, 'animate', origAnimateDesc)
    else delete proto.animate
    window.matchMedia = origMatchMedia
  }
})

test('after an empty background prefetch, opening the pane with the opening read pending shows Checking for Swarms… instead of the empty state (en and pt-BR)', async () => {
  for (const [language, checkingText, emptyTitle, startLabel] of [
    ['en', 'Checking for Swarms…', 'No Swarms in this profile yet', 'Draft a Swarm in chat'],
    ['pt-BR', 'Procurando Swarms…', 'Ainda não há Swarms neste perfil', 'Rascunhar um Swarm no chat'],
  ]) {
    const env = await setup({ language, swarms: [] })
    let held = null
    let inFlight = []
    try {
      await flushLiveTimeouts(env)
      assert.equal(env.fake.workspaces.length, 0, `${language}: background prefetch ran before any workspace mounted`)
      assert.equal(env.paths().filter(isListPath).length, 1, `${language}: background /swarms prefetch succeeded`)

      env.backend.addSwarm({ id: 'sw1', title: 'First board now exists', members: [member('impl-1')] })
      held = holdFirstRequest(env, isListPath)

      const pane = await mountPaneDirect(env)
      inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(held.held(), 1, `${language}: opening /swarms GET is held pending`)

      const statuses = bodyStatuses(pane)
      assert.equal(statuses.length, 1, `${language}: one body status while confirming cached empty list`)
      assert.equal(textOf(statuses[0]), checkingText, `${language}: body shows checking status while pending`)
      assert.equal(statuses[0].getAttribute('aria-live'), null, `${language}: omits explicit aria-live`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language}: no empty scene while opening read is pending`)
      assert.equal(absent(pane, '[data-empty-waiting]'), true, `${language}: no waiting line while opening read is pending`)
      assert.equal(hasButton(pane, startLabel), false, `${language}: no Draft a Swarm in chat button while opening read is pending`)
      assert.equal(textOf(pane).includes(emptyTitle), false, `${language}: no empty title while opening read is pending`)
      assert.doesNotMatch(
        textOf(pane),
        /No Swarms|Ainda não há Swarms|Describe a goal|Descreva um objetivo|Waiting for a Swarm|Aguardando um Swarm/,
        `${language}: no empty copy while opening read is pending`,
      )

      const hdr = pane.querySelector('[data-swarm-header]')
      assert.equal(absent(hdr, '[data-live-state]'), true, `${language}: no Live indicator in header while checking cached empty list`)
      assert.doesNotMatch(textOf(hdr), /Live|Ao vivo/, `${language}: no Live label in header while checking cached empty list`)
      const greenInHeader = [...hdr.querySelectorAll('*')].some((el) => el.style.background === 'var(--ui-success)')
      assert.equal(greenInHeader, false, `${language}: no green Live dot in header while checking cached empty list`)

      await held.release(inFlight)
      assert.equal(textOf(pane).includes('First board now exists'), true, `${language}: existing Swarm appears on release`)
      assert.equal(hasButton(pane, /First board now exists/), true, `${language}: existing Swarm row rendered`)
      assert.equal(textOf(pane).includes(checkingText), false, `${language}: checking status disappears on release`)
      assert.equal(
        pane.querySelector('[data-swarm-header] [data-live-state]')?.getAttribute('data-live-state'),
        'live',
        `${language}: header shows Live once Swarm loads`,
      )
    } finally {
      await held?.release(inFlight)
      await cleanup()
      env.unload()
    }
  }
})

test('on cached empty opening, an unchanged empty response confirms the empty state without stranding the loader (en and pt-BR)', async () => {
  for (const [language, checkingText, emptyTitle, startLabel] of [
    ['en', 'Checking for Swarms…', 'No Swarms in this profile yet', 'Draft a Swarm in chat'],
    ['pt-BR', 'Procurando Swarms…', 'Ainda não há Swarms neste perfil', 'Rascunhar um Swarm no chat'],
  ]) {
    const env = await setup({ language, swarms: [] })
    let held = null
    let passiveHeld = null
    let inFlight = []
    let passiveInFlight = []
    try {
      await flushLiveTimeouts(env)
      assert.equal(env.fake.workspaces.length, 0, `${language}: no workspace before mount`)
      assert.equal(env.paths().filter(isListPath).length, 1, `${language}: background empty prefetch ran`)

      held = holdFirstRequest(env, isListPath)
      const pane = await mountPaneDirect(env)
      inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(held.held(), 1, `${language}: opening /swarms GET is held pending`)

      const statuses = bodyStatuses(pane)
      assert.equal(statuses.length, 1, `${language}: one checking status while pending`)
      assert.equal(textOf(statuses[0]), checkingText, `${language}: checking status shown while unchanged empty response is pending`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language}: no empty scene while pending`)
      assert.equal(hasButton(pane, startLabel), false, `${language}: no starter button while pending`)

      await held.release(inFlight)
      assert.equal(held.answer()?.unchanged, true, `${language}: opening GET answered unchanged: true`)
      assert.equal(textOf(pane).includes(checkingText), false, `${language}: loader cleared after unchanged empty response`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${language}: confirmed empty scene rendered`)
      assert.equal(textOf(pane).includes(emptyTitle), true, `${language}: confirmed empty title rendered`)
      assert.equal(absent(pane, '[data-empty-waiting]'), false, `${language}: waiting line rendered after confirmation`)
      assert.equal(hasButton(pane, startLabel), true, `${language}: starter button rendered after confirmation`)

      // Passive poll on an already-confirmed empty list must not flash Checking for Swarms….
      passiveHeld = holdFirstRequest(env, isListPath)
      const poll = env.liveIntervals().find((t) => t.ms !== 250)
      passiveInFlight = [poll.fn()]
      await settle()
      assert.equal(passiveHeld.held(), 1, `${language}: passive poll is in flight`)
      assert.equal(textOf(pane).includes(checkingText), false, `${language}: passive poll does not flash checking loader`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${language}: confirmed empty state stays visible during passive poll`)
      await passiveHeld.release(passiveInFlight)
    } finally {
      await passiveHeld?.release(passiveInFlight)
      await held?.release(inFlight)
      await cleanup()
      env.unload()
    }
  }
})

test('on cached empty opening, a transient opening failure shows an alert instead of a false empty state and recovers on a later poll (en and pt-BR)', async () => {
  const cases = [
    {
      language: 'en',
      checkingText: 'Checking for Swarms…',
      startLabel: 'Draft a Swarm in chat',
      label: 'network error',
      error: () => new TypeError('Failed to fetch'),
      alertRe: /Could not reach the Swarm Board backend\. Retrying\./,
      addSwarm: true,
    },
    {
      language: 'en',
      checkingText: 'Checking for Swarms…',
      startLabel: 'Draft a Swarm in chat',
      label: '503 db_unavailable',
      error: () => Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable' } } }),
      alertRe: /Swarm database is busy or unavailable\. Retrying\./,
      addSwarm: false,
    },
    {
      language: 'pt-BR',
      checkingText: 'Procurando Swarms…',
      startLabel: 'Rascunhar um Swarm no chat',
      label: 'network error',
      error: () => new TypeError('Failed to fetch'),
      alertRe: /Não foi possível acessar o backend do Swarm Board\. Tentando de novo\./,
      addSwarm: true,
    },
    {
      language: 'pt-BR',
      checkingText: 'Procurando Swarms…',
      startLabel: 'Rascunhar um Swarm no chat',
      label: '503 db_unavailable',
      error: () => Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable' } } }),
      alertRe: /O banco do Swarm está ocupado ou indisponível\. Tentando de novo\./,
      addSwarm: false,
    },
  ]
  for (const { language, checkingText, startLabel, label, error, alertRe, addSwarm } of cases) {
    const env = await setup({ language, swarms: [] })
    let held = null
    let inFlight = []
    try {
      await flushLiveTimeouts(env)
      assert.equal(env.fake.workspaces.length, 0, `${language} (${label}): prefetch before mount`)
      if (addSwarm) env.backend.addSwarm({ id: 'sw1', title: 'First board now exists', members: [member('impl-1')] })

      held = holdFirstRequest(env, isListPath, { failWith: error() })
      const pane = await mountPaneDirect(env)
      inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(held.held(), 1, `${language} (${label}): opening GET held pending`)

      const statuses = bodyStatuses(pane)
      assert.equal(statuses.length, 1, `${language} (${label}): checking status while pending`)
      assert.equal(textOf(statuses[0]), checkingText, `${language} (${label}): checking text while pending`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language} (${label}): no empty scene while pending`)

      await held.release(inFlight)
      assert.match(textOf(pane.querySelector('[role="alert"]')), alertRe, `${language} (${label}): failure shows role="alert"`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language} (${label}): never shows false empty scene on opening failure`)
      assert.equal(absent(pane, '[data-empty-waiting]'), true, `${language} (${label}): no waiting line on opening failure`)
      assert.equal(hasButton(pane, startLabel), false, `${language} (${label}): no starter button on opening failure`)

      await env.tick()
      assert.equal(absent(pane, '[role="alert"]'), true, `${language} (${label}): alert clears on recovery`)
      if (addSwarm) {
        assert.equal(hasButton(pane, /First board now exists/), true, `${language} (${label}): Swarm appears on recovery`)
      } else {
        assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${language} (${label}): confirmed empty state appears on recovery`)
      }
    } finally {
      await held?.release(inFlight)
      await cleanup()
      env.unload()
    }
  }
})

test('control: after a non-empty background prefetch, opening the pane with the opening read held keeps showing the cached Swarm immediately (en and pt-BR)', async () => {
  for (const [language, checkingText] of [
    ['en', 'Checking for Swarms…'],
    ['pt-BR', 'Procurando Swarms…'],
  ]) {
    const env = await setup({
      language,
      swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }],
    })
    let held = null
    let inFlight = []
    try {
      await flushLiveTimeouts(env)
      assert.equal(env.fake.workspaces.length, 0, `${language}: non-empty prefetch before mount`)
      assert.equal(env.paths().filter(isListPath).length, 1, `${language}: background /swarms prefetch ran`)

      held = holdFirstRequest(env, isListPath)
      const pane = await mountPaneDirect(env)
      inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()
      assert.equal(held.held(), 1, `${language}: opening /swarms GET is held pending`)

      assert.equal(hasButton(pane, /Ship the parser/), true, `${language}: cached non-empty Swarm renders immediately`)
      assert.equal(textOf(pane).includes(checkingText), false, `${language}: no Checking flash over cached non-empty list`)
      assert.equal(bodyStatuses(pane).length, 0, `${language}: no body loading status over cached non-empty list`)
      assert.equal(
        pane.querySelector('[data-swarm-header] [data-live-state]')?.getAttribute('data-live-state'),
        'live',
        `${language}: header keeps Live on cached non-empty list`,
      )

      await held.release(inFlight)
      assert.equal(hasButton(pane, /Ship the parser/), true, `${language}: Swarm stays visible after opening read settles`)
    } finally {
      await held?.release(inFlight)
      await cleanup()
      env.unload()
    }
  }
})

test('a pre-opening in-flight empty background poll settling while opening is pending does not dismiss Checking for Swarms… (en and pt-BR)', async () => {
  const cases = [
    { language: 'en', checkingText: 'Checking for Swarms…', startLabel: 'Draft a Swarm in chat', preOpeningPayload: null, mode: 'unchanged' },
    {
      language: 'pt-BR',
      checkingText: 'Procurando Swarms…',
      startLabel: 'Rascunhar um Swarm no chat',
      preOpeningPayload: null,
      mode: 'unchanged',
    },
    {
      language: 'en',
      checkingText: 'Checking for Swarms…',
      startLabel: 'Draft a Swarm in chat',
      preOpeningPayload: { rev: 'empty-v2', unchanged: false, state: 'all', swarms: [] },
      mode: 'changed-empty',
    },
  ]
  for (const { language, checkingText, startLabel, preOpeningPayload, mode } of cases) {
    const env = await setup({ language, swarms: [] })
    const orig = env.backend.handle
    const heldRequests = []
    let bgInFlight = null
    let mountInFlight = []
    try {
      await flushLiveTimeouts(env)
      assert.equal(env.fake.workspaces.length, 0, `${language} (${mode}): prefetch before mount`)
      await env.fireIntervals(10_000) // the first poll of the active Swarms, so that the next one can be unchanged

      let seen = 0
      env.backend.handle = (reqPath, opts) => {
        if (isListPath(reqPath)) {
          seen += 1
          const answer = seen === 1 && preOpeningPayload ? preOpeningPayload : orig(reqPath, opts)
          let release = null
          const promise = new Promise((resolve) => {
            release = () => resolve(answer)
          })
          heldRequests.push({ answer, release })
          return promise
        }
        return orig(reqPath, opts)
      }

      // Start background poll #1 before the pane mounts and before the new Swarm exists.
      const poll = env.liveIntervals().find((t) => t.ms !== 250)
      bgInFlight = poll.fn()
      await settle()
      assert.equal(heldRequests.length, 1, `${language} (${mode}): pre-opening background poll is in flight`)
      if (mode === 'unchanged') {
        assert.equal(heldRequests[0].answer.unchanged, true, `${language} (${mode}): pre-opening poll is unchanged empty`)
      }

      // A Swarm starts; user opens the pane while background poll #1 is still in flight.
      env.backend.addSwarm({ id: 'sw1', title: 'First board now exists', members: [member('impl-1')] })
      const pane = await mountPaneDirect(env)
      mountInFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
      await settle()

      assert.equal(bodyStatuses(pane).length, 1, `${language} (${mode}): checking status shown while pre-opening poll is in flight`)
      assert.equal(textOf(bodyStatuses(pane)[0]), checkingText, `${language} (${mode}): checking text shown before pre-opening poll settles`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language} (${mode}): no empty scene before pre-opening poll settles`)

      // Release ONLY pre-opening poll #1; opening poll #2 begins and is held pending.
      await act(async () => {
        heldRequests[0].release()
      })
      await settle()

      assert.equal(heldRequests.length, 2, `${language} (${mode}): opening poll started after pre-opening poll settled`)
      const statusesAfterPre = bodyStatuses(pane)
      assert.equal(statusesAfterPre.length, 1, `${language} (${mode}): checking status stays visible while opening poll is pending`)
      assert.equal(textOf(statusesAfterPre[0]), checkingText, `${language} (${mode}): pre-opening empty response does not dismiss loader`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${language} (${mode}): no empty scene while opening poll is pending`)
      assert.equal(absent(pane, '[data-empty-waiting]'), true, `${language} (${mode}): no waiting line while opening poll is pending`)
      assert.equal(hasButton(pane, startLabel), false, `${language} (${mode}): no starter button while opening poll is pending`)

      // Release opening poll #2 -> Swarm appears.
      env.backend.handle = orig
      await act(async () => {
        heldRequests[1].release()
        await Promise.allSettled([bgInFlight, ...mountInFlight])
      })
      await settle()
      assert.equal(hasButton(pane, /First board now exists/), true, `${language} (${mode}): Swarm appears once opening poll settles`)
      assert.equal(textOf(pane).includes(checkingText), false, `${language} (${mode}): checking status clears once opening poll settles`)
    } finally {
      env.backend.handle = orig
      for (const req of heldRequests) req.release()
      await act(async () => {
        await Promise.allSettled([bgInFlight, ...mountInFlight].filter(Boolean))
      })
      await settle()
      await cleanup()
      env.unload()
    }
  }
})

test('returning to a cached empty pane via visibilitychange or paneVisibility shows Checking for Swarms… until the refresh settles', async () => {
  for (const mode of ['visibilitychange', 'paneVisibility']) {
    const env = await setup({ language: 'en', swarms: [] })
    let held = null
    try {
      const pane = await openPane(env)
      assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${mode}: initial empty state confirmed`)

      if (mode === 'visibilitychange') {
        await setDocumentHidden(true)
      } else {
        await act(async () => {
          env.fake.pane('plugin-workspace:swarm-board').set(false)
        })
      }

      env.backend.addSwarm({ id: 'sw1', title: 'First board now exists', members: [member('impl-1')] })
      held = holdFirstRequest(env, isListPath)

      if (mode === 'visibilitychange') {
        await setDocumentHidden(false)
      } else {
        await act(async () => {
          env.fake.pane('plugin-workspace:swarm-board').set(true)
        })
      }
      await settle()

      assert.equal(held.held(), 1, `${mode}: becoming visible starts a confirming /swarms read`)
      const statuses = bodyStatuses(pane)
      assert.equal(statuses.length, 1, `${mode}: checking status shown while confirming`)
      assert.equal(textOf(statuses[0]), 'Checking for Swarms…', `${mode}: checking text shown while confirming`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${mode}: empty scene hidden while confirming`)

      await held.release()
      assert.equal(hasButton(pane, /First board now exists/), true, `${mode}: Swarm appears after release`)
      assert.equal(textOf(pane).includes('Checking for Swarms…'), false, `${mode}: checking status clears after release`)
    } finally {
      await held?.release()
      await cleanup()
      env.unload()
    }
  }
})

/** Watch DOM commits under `root` for any insertion or removal of empty-state DOM before confirmation. */
function watchEmptyCommits(root, emptyTitle, startLabel) {
  const hits = []
  const inspectNode = (node, phase) => {
    if (!node) return
    if (node.nodeType === 1) {
      const hasScene = node.matches?.('img[data-empty-scene]') || node.querySelector?.('img[data-empty-scene]') !== null
      const text = textOf(node)
      const hasTitle = text.includes(emptyTitle)
      const hasStart = text.includes(startLabel)
      if (hasScene || hasTitle || hasStart) {
        hits.push(`${phase}: scene=${hasScene} title=${hasTitle} start=${hasStart}`)
      }
    } else if (node.nodeType === 3) {
      const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim()
      const hasTitle = text.includes(emptyTitle)
      const hasStart = text.includes(startLabel)
      if (hasTitle || hasStart) {
        hits.push(`${phase}-text: title=${hasTitle} start=${hasStart}`)
      }
    }
  }
  const handleRecords = (records) => {
    for (const record of records) {
      for (const node of record.addedNodes) inspectNode(node, 'added')
      for (const node of record.removedNodes) inspectNode(node, 'removed')
    }
  }
  const observer = new window.MutationObserver(handleRecords)
  observer.observe(root, { childList: true, subtree: true, characterData: true })
  return {
    hits,
    stop() {
      handleRecords(observer.takeRecords())
      observer.disconnect()
    },
  }
}

test('first-read overlap: if the initial background GET settles empty while the opening GET is pending, Checking for Swarms… stays visible until the opening GET settles (Swarm, 503 with Reconnecting, or empty, in en and pt-BR)', async () => {
  const languages = [
    {
      language: 'en',
      checkingText: 'Checking for Swarms…',
      emptyTitle: 'No Swarms in this profile yet',
      emptyBody: 'Describe a goal in chat. Its board and team will appear here.',
      startLabel: 'Draft a Swarm in chat',
      alertRe: /Swarm database is busy or unavailable\. Retrying\./,
      reconnectingRe: /^Reconnecting · last update \S/,
    },
    {
      language: 'pt-BR',
      checkingText: 'Procurando Swarms…',
      emptyTitle: 'Ainda não há Swarms neste perfil',
      emptyBody: 'Descreva um objetivo no chat. O board e a equipe aparecem aqui.',
      startLabel: 'Rascunhar um Swarm no chat',
      alertRe: /O banco do Swarm está ocupado ou indisponível\. Tentando de novo\./,
      reconnectingRe: /^Reconectando · última atualização \S/,
    },
  ]
  for (const cfg of languages) {
    for (const outcome of ['swarm', 'error-503', 'empty']) {
      const tag = `${cfg.language} (${outcome})`
      const env = await setup({ language: cfg.language, swarms: [] })
      const orig = env.backend.handle
      const heldRequests = []
      let bg = []
      let mountInFlight = []
      let failRemainingListReads = false
      const make503 = () => Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
      try {
        // Hold Request A (initial registration GET) and Request B (opening GET) BEFORE running registration timers.
        env.backend.handle = (reqPath, opts) => {
          if (isListPath(reqPath)) {
            if (failRemainingListReads) throw make503()
            const index = heldRequests.length
            if (index < 2) {
              const shouldReject = index === 1 && outcome === 'error-503'
              const answer = shouldReject ? null : orig(reqPath, opts)
              let release = null
              const promise = new Promise((resolve, reject) => {
                release = () => (shouldReject ? reject(make503()) : resolve(answer))
              })
              heldRequests.push({ path: reqPath, answer, release })
              return promise
            }
          }
          return orig(reqPath, opts)
        }

        // Start registration timers without awaiting: Request A (/swarms, empty) is in flight before any workspace mounts.
        bg = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
        await settle()
        assert.equal(env.fake.workspaces.length, 0, `${tag}: Request A started with no workspace mounted`)
        assert.equal(heldRequests.length, 1, `${tag}: Request A is held pending`)
        assert.equal(heldRequests[0].path, '/swarms', `${tag}: Request A is cold /swarms read`)
        assert.equal(heldRequests[0].answer?.swarms?.length, 0, `${tag}: Request A captured empty fixture`)

        // For 'swarm' and 'error-503', a real Swarm now exists before the user opens the pane.
        if (outcome === 'swarm' || outcome === 'error-503') {
          env.backend.addSwarm({ id: 'sw1', title: 'First board now exists', members: [member('impl-1')] })
        }

        // Mount the pane while Request A is still active.
        const pane = await mountPaneDirect(env)
        mountInFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
        await settle()
        assert.equal(heldRequests.length, 1, `${tag}: only Request A is active while mounted`)
        assert.equal(bodyStatuses(pane).length, 1, `${tag}: one checking status while A is active`)
        assert.equal(textOf(bodyStatuses(pane)[0]), cfg.checkingText, `${tag}: Checking text shown while A is active`)

        // Release ONLY A; Request B (/swarms?rev=...) starts and is held pending.
        await act(async () => {
          heldRequests[0].release()
        })
        await settle()
        assert.equal(heldRequests.length, 2, `${tag}: Request B started after A settled`)
        assert.equal(heldRequests[1].path.startsWith('/swarms?rev='), true, `${tag}: Request B is conditional /swarms?rev= read`)

        // While B is held pending: MUST stay on Checking for Swarms…, NEVER the empty page!
        const statusesDuringB = bodyStatuses(pane)
        assert.equal(statusesDuringB.length, 1, `${tag}: Checking status stays mounted while B is pending`)
        assert.equal(textOf(statusesDuringB[0]), cfg.checkingText, `${tag}: Checking text stays visible while B is pending`)
        assert.equal(statusesDuringB[0].getAttribute('aria-live'), null, `${tag}: status omits explicit aria-live`)
        assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${tag}: no empty scene while B is pending`)
        assert.equal(absent(pane, '[data-empty-waiting]'), true, `${tag}: no waiting line while B is pending`)
        assert.equal(absent(pane, '[data-empty-wait-dot]'), true, `${tag}: no waiting dot while B is pending`)
        assert.equal(hasButton(pane, cfg.startLabel), false, `${tag}: no Draft a Swarm in chat button while B is pending`)
        assert.equal(textOf(pane).includes(cfg.emptyTitle), false, `${tag}: no empty title while B is pending`)
        assert.equal(textOf(pane).includes(cfg.emptyBody), false, `${tag}: no empty body while B is pending`)
        assert.equal(absent(pane.querySelector('[data-swarm-header]'), '[data-live-state]'), true, `${tag}: no Live indicator while B is pending`)

        // Release B and assert the outcome.
        if (outcome === 'error-503') {
          failRemainingListReads = true
        } else {
          env.backend.handle = orig
        }
        await act(async () => {
          heldRequests[1].release()
          await Promise.allSettled([...bg, ...mountInFlight])
        })
        await settle()

        if (outcome === 'swarm') {
          assert.equal(hasButton(pane, /First board now exists/), true, `${tag}: Swarm row appears when B returns Swarm`)
          assert.equal(textOf(pane).includes(cfg.checkingText), false, `${tag}: Checking clears when Swarm appears`)
          assert.equal(
            pane.querySelector('[data-swarm-header] [data-live-state]')?.getAttribute('data-live-state'),
            'live',
            `${tag}: header shows Live once Swarm loads`,
          )
        } else if (outcome === 'error-503') {
          assert.match(textOf(pane.querySelector('[role="alert"]')), cfg.alertRe, `${tag}: B 503 shows role="alert"`)
          assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${tag}: B 503 never shows empty scene`)
          assert.equal(absent(pane, '[data-empty-waiting]'), true, `${tag}: B 503 never shows waiting line`)
          assert.equal(hasButton(pane, cfg.startLabel), false, `${tag}: B 503 never shows Draft a Swarm in chat`)
          assert.equal(textOf(pane).includes(cfg.emptyTitle), false, `${tag}: B 503 never shows empty title`)

          // Two more 503 ticks (3 consecutive failures total) -> header shows Reconnecting while body keeps alert.
          await env.advance(1500)
          await env.tick()
          await env.advance(3000)
          await env.tick()
          const liveEl = pane.querySelector('[data-swarm-header] [data-live-state]')
          assert.equal(liveEl !== null, true, `${tag}: header status visible after 3 failures`)
          assert.equal(liveEl.getAttribute('data-live-state'), 'reconnecting', `${tag}: header enters Reconnecting on 3rd failure`)
          assert.match(textOf(liveEl), cfg.reconnectingRe, `${tag}: Reconnecting text shown in header`)
          assert.match(textOf(pane.querySelector('[role="alert"]')), cfg.alertRe, `${tag}: alert stays visible during Reconnecting`)
          assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${tag}: no empty scene during Reconnecting`)

          // Recovery once backend returns.
          failRemainingListReads = false
          env.backend.handle = orig
          await env.tick()
          assert.equal(absent(pane, '[role="alert"]'), true, `${tag}: alert clears after recovery`)
          assert.equal(hasButton(pane, /First board now exists/), true, `${tag}: Swarm appears after recovery`)
        } else {
          assert.equal(heldRequests[1].answer?.unchanged, true, `${tag}: B returned unchanged: true`)
          assert.equal(textOf(pane).includes(cfg.checkingText), false, `${tag}: Checking clears on confirmed empty B`)
          assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${tag}: confirmed empty scene rendered`)
          assert.equal(textOf(pane).includes(cfg.emptyTitle), true, `${tag}: confirmed empty title rendered`)
          assert.equal(textOf(pane).includes(cfg.emptyBody), true, `${tag}: confirmed empty body rendered`)
          assert.equal(absent(pane, '[data-empty-wait-dot]'), false, `${tag}: confirmed waiting dot rendered`)
          assert.equal(hasButton(pane, cfg.startLabel), true, `${tag}: confirmed starter button rendered`)
        }
      } finally {
        failRemainingListReads = false
        env.backend.handle = orig
        for (const req of heldRequests) req.release()
        await act(async () => {
          await Promise.allSettled([...bg, ...mountInFlight])
        })
        await settle()
        await cleanup()
        env.unload()
      }
    }
  }
})

test('no empty first frame: mounting over a settled empty prefetch never commits empty-state DOM before Checking for Swarms… on openPane or direct restore (en and pt-BR)', async () => {
  for (const [language, checkingText, emptyTitle, startLabel] of [
    ['en', 'Checking for Swarms…', 'No Swarms in this profile yet', 'Draft a Swarm in chat'],
    ['pt-BR', 'Procurando Swarms…', 'Ainda não há Swarms neste perfil', 'Rascunhar um Swarm no chat'],
  ]) {
    const env = await setup({ language, swarms: [] })
    let heldOpen = null
    let heldRestore = null
    let openInFlight = []
    let restoreInFlight = []
    try {
      // Settle background empty prefetch before any workspace opens.
      await flushLiveTimeouts(env)
      assert.equal(env.fake.workspaces.length, 0, `${language}: prefetch settled with no workspace`)
      assert.equal(env.paths().filter(isListPath).length, 1, `${language}: empty background prefetch ran`)

      // 1. Normal openPane -> mount with opening GET held pending.
      const row = env.contribution('palette').data
      await mount(React.createElement(row.icon))
      heldOpen = holdFirstRequest(env, isListPath)

      const openWatcher = watchEmptyCommits(document.body, emptyTitle, startLabel)
      let pane = null
      try {
        await act(async () => {
          row.run()
        })
        pane = await mount(env.fake.lastWorkspace().options.render())
        openInFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
        await settle()
      } finally {
        openWatcher.stop()
      }

      assert.equal(heldOpen.held(), 1, `${language} (openPane): opening GET is held pending`)
      assert.deepEqual(
        openWatcher.hits,
        [],
        `${language} (openPane): zero intermediate DOM commits may insert empty-state DOM before Checking`,
      )
      assert.equal(bodyStatuses(pane).length, 1, `${language} (openPane): Checking status is rendered`)
      assert.equal(textOf(bodyStatuses(pane)[0]), checkingText, `${language} (openPane): Checking text is rendered`)

      // Release opening GET -> confirmed empty page appears.
      await heldOpen.release(openInFlight)
      assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${language} (openPane): empty page appears once opening GET settles`)

      // 2. Unmount and directly restore mount(render()) without calling openPane again.
      await unmount(pane)
      heldRestore = holdFirstRequest(env, isListPath)
      const restoreWatcher = watchEmptyCommits(document.body, emptyTitle, startLabel)
      let restored = null
      try {
        restored = await mount(env.fake.lastWorkspace().options.render())
        restoreInFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
        await settle()
      } finally {
        restoreWatcher.stop()
      }

      assert.equal(heldRestore.held(), 1, `${language} (direct restore): opening GET is held pending`)
      assert.deepEqual(
        restoreWatcher.hits,
        [],
        `${language} (direct restore): zero intermediate DOM commits may insert empty-state DOM before Checking`,
      )
      assert.equal(bodyStatuses(restored).length, 1, `${language} (direct restore): Checking status is rendered`)
      assert.equal(textOf(bodyStatuses(restored)[0]), checkingText, `${language} (direct restore): Checking text is rendered`)

      await heldRestore.release(restoreInFlight)
      assert.equal(absent(restored, 'img[data-empty-scene]'), false, `${language} (direct restore): empty page appears once restore GET settles`)
    } finally {
      await heldRestore?.release(restoreInFlight)
      await heldOpen?.release(openInFlight)
      await cleanup()
      env.unload()
    }
  }
})

test('empty-page confirmation restores focus to Draft a Swarm in chat only when it held focus and nothing else took focus while checking', async () => {
  // 1. Focus returns to Draft a Swarm in chat across both visibilitychange and paneVisibility confirmations.
  for (const mode of ['visibilitychange', 'paneVisibility']) {
    const env = await setup({ language: 'en', swarms: [] })
    let held = null
    try {
      const pane = await openPane(env)
      const doc = pane.ownerDocument
      const startBtn = button(pane, 'Draft a Swarm in chat')
      startBtn.focus()
      assert.equal(doc.activeElement === startBtn, true, `${mode}: Draft a Swarm in chat holds focus before hide`)

      if (mode === 'visibilitychange') {
        await setDocumentHidden(true)
      } else {
        await act(async () => {
          env.fake.pane('plugin-workspace:swarm-board').set(false)
        })
      }

      held = holdFirstRequest(env, isListPath)
      if (mode === 'visibilitychange') {
        await setDocumentHidden(false)
      } else {
        await act(async () => {
          env.fake.pane('plugin-workspace:swarm-board').set(true)
        })
      }
      await settle()

      assert.equal(held.held(), 1, `${mode}: confirming GET is held pending`)
      assert.equal(bodyStatuses(pane).length, 1, `${mode}: Checking status shown while confirming`)
      assert.equal(textOf(bodyStatuses(pane)[0]), 'Checking for Swarms…', `${mode}: Checking text shown`)
      assert.equal(hasButton(pane, 'Draft a Swarm in chat'), false, `${mode}: Draft a Swarm in chat unmounted while checking`)

      await held.release()
      assert.equal(held.answer()?.unchanged, true, `${mode}: confirming GET settled unchanged empty`)
      const newStartBtn = button(pane, 'Draft a Swarm in chat')
      assert.equal(doc.activeElement === newStartBtn, true, `${mode}: focus returns to Draft a Swarm in chat after empty confirmation`)
    } finally {
      await held?.release()
      await cleanup()
      env.unload()
    }
  }

  // 2. Control (a): if Draft a Swarm in chat was NOT focused before confirmation, it must not steal focus afterwards.
  {
    const env = await setup({ language: 'en', swarms: [] })
    let held = null
    try {
      const pane = await openPane(env)
      const doc = pane.ownerDocument
      const startBtn = button(pane, 'Draft a Swarm in chat')
      assert.equal(doc.activeElement === startBtn, false, 'control (a): Draft a Swarm in chat is not focused initially')

      await setDocumentHidden(true)
      held = holdFirstRequest(env, isListPath)
      await setDocumentHidden(false)
      await settle()
      assert.equal(held.held(), 1, 'control (a): confirming GET is held pending')
      assert.equal(hasButton(pane, 'Draft a Swarm in chat'), false, 'control (a): checking replaces empty page')

      await held.release()
      const newStartBtn = button(pane, 'Draft a Swarm in chat')
      assert.equal(doc.activeElement === newStartBtn, false, 'control (a): Draft a Swarm in chat does not steal focus when not previously focused')
    } finally {
      await held?.release()
      await cleanup()
      env.unload()
    }
  }

  // 3. Control (b): if user moved focus to another focusable element while Checking was shown, confirmation must not steal it.
  {
    const env = await setup({ language: 'en', swarms: [] })
    let held = null
    const outsideBtn = document.createElement('button')
    outsideBtn.type = 'button'
    outsideBtn.textContent = 'Host Composer'
    document.body.append(outsideBtn)
    try {
      const pane = await openPane(env)
      const doc = pane.ownerDocument
      const startBtn = button(pane, 'Draft a Swarm in chat')
      startBtn.focus()
      assert.equal(doc.activeElement === startBtn, true, 'control (b): Draft a Swarm in chat holds focus before hide')

      await setDocumentHidden(true)
      held = holdFirstRequest(env, isListPath)
      await setDocumentHidden(false)
      await settle()
      assert.equal(held.held(), 1, 'control (b): confirming GET is held pending')
      assert.equal(hasButton(pane, 'Draft a Swarm in chat'), false, 'control (b): checking replaces empty page')

      outsideBtn.focus()
      assert.equal(doc.activeElement === outsideBtn, true, 'control (b): user moved focus to another element while checking')

      await held.release()
      const newStartBtn = button(pane, 'Draft a Swarm in chat')
      assert.equal(doc.activeElement === outsideBtn, true, 'control (b): focus stays on the element the user moved to')
      assert.equal(doc.activeElement === newStartBtn, false, 'control (b): Draft a Swarm in chat does not steal focus from another focused element')
    } finally {
      await held?.release()
      outsideBtn.remove()
      await cleanup()
      env.unload()
    }
  }
})

test('single-flight on a busy empty pane: repeated visibility returns while a list read is in flight queue at most one follow-up read and settle directly on it', async () => {
  for (const mode of ['initial-read', 'settled-empty-poll']) {
    const env = await setup({ language: 'en', swarms: [] })
    const orig = env.backend.handle
    const heldRequests = []
    let active = 0
    let peakActive = 0
    let bgInFlight = []
    let mountInFlight = []
    const installHold = () => {
      env.backend.handle = (reqPath, opts) => {
        if (isListPath(reqPath)) {
          active += 1
          if (active > peakActive) peakActive = active
          const answer = orig(reqPath, opts)
          let release = null
          const promise = new Promise((resolve) => {
            release = () => {
              active -= 1
              resolve(answer)
            }
          })
          heldRequests.push({ path: reqPath, answer, release })
          return promise
        }
        return orig(reqPath, opts)
      }
    }
    try {
      let pane = null
      if (mode === 'initial-read') {
        installHold()
        bgInFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
        await settle()
        assert.equal(heldRequests.length, 1, `${mode}: initial read A is in flight`)
        pane = await mountPaneDirect(env)
        mountInFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
        await settle()
      } else {
        pane = await openPane(env)
        assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${mode}: pane starts confirmed empty`)
        installHold()
        const poll = env.liveIntervals().find((t) => t.ms !== 250)
        bgInFlight = [poll.fn()]
        await settle()
        assert.equal(heldRequests.length, 1, `${mode}: passive list read A is in flight`)
      }

      assert.equal(active, 1, `${mode}: exactly one active list read before visibility churn`)
      assert.equal(peakActive, 1, `${mode}: peak concurrent list reads is 1 before visibility churn`)

      // Trigger 3 hide/reveal transitions via visibilitychange and paneVisibility while A is still in flight.
      await setDocumentHidden(true)
      await setDocumentHidden(false)
      await act(async () => {
        env.fake.pane('plugin-workspace:swarm-board').set(false)
      })
      await act(async () => {
        env.fake.pane('plugin-workspace:swarm-board').set(true)
      })
      await setDocumentHidden(true)
      await setDocumentHidden(false)
      await settle()

      assert.equal(peakActive, 1, `${mode}: peak concurrent /swarms requests stays 1 during 3 returns`)
      assert.equal(active, 1, `${mode}: no parallel duplicate started while A is in flight`)
      assert.equal(heldRequests.length, 1, `${mode}: only A has started while A is still in flight`)

      // Release A empty -> AT MOST ONE follow-up read B starts (not 3!), and Checking stays visible while B is pending.
      await act(async () => {
        heldRequests[0].release()
      })
      await settle()

      assert.equal(heldRequests.length, 2, `${mode}: at most one follow-up read B starts after A settles`)
      assert.equal(active, 1, `${mode}: only B is in flight`)
      assert.equal(peakActive, 1, `${mode}: peak concurrent /swarms requests remains 1`)
      assert.equal(bodyStatuses(pane).length, 1, `${mode}: Checking status stays visible while B is pending`)
      assert.equal(textOf(bodyStatuses(pane)[0]), 'Checking for Swarms…', `${mode}: Checking text stays visible while B is pending`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), true, `${mode}: no empty scene while B is pending`)
      assert.equal(hasButton(pane, 'Draft a Swarm in chat'), false, `${mode}: no Draft a Swarm in chat button while B is pending`)

      // Release B empty -> settles directly on B with ZERO extra reads afterwards.
      await act(async () => {
        heldRequests[1].release()
        await Promise.allSettled([...bgInFlight, ...mountInFlight])
      })
      await settle()

      assert.equal(heldRequests.length, 2, `${mode}: zero extra reads started after B settles`)
      assert.equal(active, 0, `${mode}: no list read left in flight after B settles`)
      assert.equal(peakActive, 1, `${mode}: peak concurrent /swarms requests stayed 1 end-to-end`)
      assert.equal(textOf(pane).includes('Checking for Swarms…'), false, `${mode}: Checking clears directly on B`)
      assert.equal(absent(pane, 'img[data-empty-scene]'), false, `${mode}: empty state settles directly on B`)
      assert.equal(hasButton(pane, 'Draft a Swarm in chat'), true, `${mode}: Draft a Swarm in chat visible directly after B`)
    } finally {
      env.backend.handle = orig
      for (const req of heldRequests) req.release()
      await act(async () => {
        await Promise.allSettled([...bgInFlight, ...mountInFlight])
      })
      await settle()
      await cleanup()
      env.unload()
    }
  }
})

const DRAFT_LOCALES = [
  {
    language: 'en',
    label: 'Draft a Swarm in chat',
    oldLabel: 'Start a Swarm',
    prompt: 'Load the swarm-board:coordinator skill and start a Swarm for this goal: ',
    added: 'Draft added. Write your goal and press Send.',
    copied: 'Copied to the clipboard. Open a chat and paste it.',
    copyFailed: 'Could not reach the composer or the clipboard.',
    overviewCopyBtn: 'Copy to composer',
    overviewNotice: 'Added to the composer. Nothing was sent.',
    oldNoticeRe: /Added to the composer/,
  },
  {
    language: 'pt-BR',
    label: 'Rascunhar um Swarm no chat',
    oldLabel: 'Iniciar um Swarm',
    prompt: 'Carregue a skill swarm-board:coordinator e inicie um Swarm para este objetivo: ',
    added: 'Rascunho adicionado. Escreva seu objetivo e pressione Enviar.',
    copied: 'Copiado para a área de transferência. Abra um chat e cole.',
    copyFailed: 'Não foi possível acessar o composer nem a área de transferência.',
    overviewCopyBtn: 'Copiar para o composer',
    overviewNotice: 'Adicionado ao composer. Nada foi enviado.',
    oldNoticeRe: /Adicionado ao composer/,
  },
]

const hasTopPaneNotice = (pane) =>
  !absent(pane, '[data-swarm-board-pane] > [role="status"]') || !absent(pane, '[data-pane-notice]')

test('Draft a Swarm in chat uses the new en and pt-BR labels, inserts the exact starter prompt into the active composer, and sends nothing', async () => {
  for (const cfg of DRAFT_LOCALES) {
    const env = await setup({ language: cfg.language, swarms: [] })
    try {
      const pane = await openPane(env)
      assert.equal(hasButton(pane, cfg.label), true, `${cfg.language}: renders renamed button`)
      assert.equal(hasButton(pane, cfg.oldLabel), false, `${cfg.language}: old Start a Swarm label is gone`)

      env.clearCalls()
      await click(button(pane, cfg.label))
      assert.equal(env.fake.composerInserts.length, 1, `${cfg.language}: one composer insert`)
      assert.equal(env.fake.composerInserts[0].sessionId, null, `${cfg.language}: targets active composer (sessionId === null)`)
      assert.equal(env.fake.composerInserts[0].text, cfg.prompt, `${cfg.language}: inserts exact unchanged empty.prompt`)
      assert.deepEqual(env.fake.composerInserts[0].opts, { mode: 'block' }, `${cfg.language}: uses block insert mode`)
      assert.equal(env.fake.submits.length, 0, `${cfg.language}: never submits anything`)
      assert.equal(env.fake.clipboard.length, 0, `${cfg.language}: does not touch clipboard when composer accepts`)
      assert.equal(
        env.calls.every((c) => !c.opts || !c.opts.method),
        true,
        `${cfg.language}: zero write REST calls`,
      )
    } finally {
      await cleanup()
      env.unload()
    }
  }
})

test('empty-state draft confirmation renders next to the button as a polite status, focuses the composer, manages timers cleanly, and never uses top Notice (while Overview Copy to composer still does)', async () => {
  const { host } = await loadFakeSdk()
  for (const cfg of DRAFT_LOCALES) {
    const env = await setup({ language: cfg.language, swarms: [] })
    try {
      const pane = await openPane(env)
      assert.equal(hasTopPaneNotice(pane), false, `${cfg.language}: no top Notice before click`)
      const btn = button(pane, cfg.label)
      const actionWrap = btn.parentElement
      const statusBefore = actionWrap?.querySelector('[role="status"]') ?? null
      assert.equal(statusBefore !== null, true, `${cfg.language}: persistent status element mounted inside starter action container`)
      assert.equal(statusBefore.getAttribute('aria-live'), 'polite', `${cfg.language}: polite aria-live on starter status`)
      assert.equal(textOf(statusBefore), '', `${cfg.language}: starter status starts empty`)
      assert.equal(env.liveTimeouts().length, 0, `${cfg.language}: no draft timeout before click`)

      await click(btn)
      assert.equal(hasTopPaneNotice(pane), false, `${cfg.language}: top Notice does not appear for draft action`)
      assert.doesNotMatch(textOf(pane), cfg.oldNoticeRe, `${cfg.language}: old top-notice wording does not appear`)

      const statusAfter = actionWrap?.querySelector('[role="status"]') ?? null
      assert.equal(statusAfter === statusBefore, true, `${cfg.language}: updates the same persistent status element in place`)
      assert.equal(statusAfter.getAttribute('aria-live'), 'polite', `${cfg.language}: stays aria-live="polite"`)
      assert.equal(Boolean(btn.compareDocumentPosition(statusAfter) & 4), true, `${cfg.language}: confirmation sits after the button`)
      assert.equal(textOf(statusAfter), cfg.added, `${cfg.language}: exact inline confirmation text`)
      assert.deepEqual(env.fake.composerFocuses, [{ sessionId: null }], `${cfg.language}: moves focus to active composer`)
      assert.equal(env.liveTimeouts().length, 1, `${cfg.language}: schedules one auto-clear timeout`)

      // Passive unchanged poll must not prematurely clear inline draft confirmation.
      const poll = env.liveIntervals().find((t) => t.ms !== 250)
      await act(async () => {
        await poll.fn()
      })
      await settle()
      assert.equal(textOf(statusAfter), cfg.added, `${cfg.language}: unchanged poll preserves inline draft confirmation`)

      // Rapid second click resets the 5000 ms auto-clear timer.
      await env.advance(3000)
      assert.equal(textOf(statusAfter), cfg.added, `${cfg.language}: still visible after 3000 ms`)
      await click(btn)
      assert.equal(env.fake.composerFocuses.length, 2, `${cfg.language}: second click focuses composer again`)
      await env.advance(3000)
      assert.equal(textOf(statusAfter), cfg.added, `${cfg.language}: timer reset keeps confirmation visible 3000 ms after second click`)
      await env.advance(2000)
      assert.equal(textOf(statusAfter), '', `${cfg.language}: confirmation clears 5000 ms after second click`)
      assert.equal(env.liveTimeouts().length, 0, `${cfg.language}: timeout cleaned up after expiry`)

      // Unmounting the pane cancels any live draft timer (zero leaked timers).
      await click(btn)
      assert.equal(env.liveTimeouts().length, 1, `${cfg.language}: timeout active before unmount`)
      await unmount(pane)
      assert.equal(env.liveTimeouts().length, 0, `${cfg.language}: unmount cancels draft timeout`)
    } finally {
      await cleanup()
      env.unload()
    }
  }

  // Composer focus capability is feature-detected and resilient when absent or throwing.
  const origFocus = host.composer.focus
  for (const mode of ['missing', 'throws']) {
    const env = await setup({ language: 'en', swarms: [] })
    try {
      const pane = await openPane(env)
      host.composer.focus =
        mode === 'missing'
          ? undefined
          : () => {
              throw new Error('focus unavailable')
            }
      const btn = button(pane, 'Draft a Swarm in chat')
      const actionWrap = btn.parentElement
      await click(btn)
      assert.equal(env.fake.composerInserts.length, 1, `${mode}: insert still succeeds`)
      assert.equal(textOf(actionWrap?.querySelector('[role="status"]')), 'Draft added. Write your goal and press Send.', `${mode}: inline status still appears`)
      assert.equal(hasTopPaneNotice(pane), false, `${mode}: top Notice stays absent`)
    } finally {
      host.composer.focus = origFocus
      await cleanup()
      env.unload()
    }
  }

  // Control: Overview's "Copy to composer" still uses the top pane Notice.
  for (const cfg of DRAFT_LOCALES) {
    const env = await setup({
      language: cfg.language,
      swarms: [{ id: 'sw1', title: 'Ship parser', members: [member('impl-1', { last_post_seq: 1 })], posts: [{ author: 'impl-1', text: 'Working on parser' }] }],
    })
    try {
      const pane = await openPane(env)
      await click(button(pane, /Ship parser/))
      await env.tick()
      await click(button(pane, cfg.overviewCopyBtn))
      const topNotice = pane.querySelector('[data-pane-notice]') ?? pane.querySelector('[data-swarm-board-pane] > [role="status"]')
      assert.equal(topNotice !== null, true, `${cfg.language}: Overview Copy to composer still renders top pane Notice`)
      assert.equal(topNotice.hasAttribute('data-pane-notice'), true, `${cfg.language}: top Notice carries data-pane-notice`)
      assert.equal(textOf(topNotice), cfg.overviewNotice, `${cfg.language}: Overview top Notice keeps its exact text`)
    } finally {
      await cleanup()
      env.unload()
    }
  }
})

test('draft copy fallback (composer false, missing, or throwing) and copy failure render their own wording in the same polite status beside the button without top Notice (en and pt-BR)', async () => {
  const { host } = await loadFakeSdk()
  const origInsert = host.composer.insertText
  for (const cfg of DRAFT_LOCALES) {
    for (const failureMode of ['returns-false', 'missing', 'throws']) {
      const env = await setup({ language: cfg.language, swarms: [] })
      try {
        const pane = await openPane(env)
        const btn = button(pane, cfg.label)
        const actionWrap = btn.parentElement
        const statusEl = actionWrap?.querySelector('[role="status"]') ?? null
        assert.equal(statusEl !== null, true, `${cfg.language} (${failureMode}): polite status element present`)

        if (failureMode === 'returns-false') env.fake.composerAccepts = false
        else if (failureMode === 'missing') host.composer.insertText = undefined
        else env.fake.composerError = new Error('composer bus error')

        await click(btn)
        assert.equal(env.fake.clipboard.length, 1, `${cfg.language} (${failureMode}): falls back to clipboard`)
        assert.equal(env.fake.clipboard[0], cfg.prompt, `${cfg.language} (${failureMode}): copies exact empty.prompt`)
        assert.equal(env.fake.submits.length, 0, `${cfg.language} (${failureMode}): never submits`)
        assert.equal(env.fake.composerFocuses.length, 0, `${cfg.language} (${failureMode}): does not focus composer on fallback`)
        assert.equal(hasTopPaneNotice(pane), false, `${cfg.language} (${failureMode}): top Notice stays absent`)

        const statusAfterCopy = actionWrap?.querySelector('[role="status"]') ?? null
        assert.equal(statusAfterCopy === statusEl, true, `${cfg.language} (${failureMode}): reuses same polite status element`)
        assert.equal(statusAfterCopy.getAttribute('aria-live'), 'polite', `${cfg.language} (${failureMode}): polite aria-live`)
        assert.equal(textOf(statusAfterCopy), cfg.copied, `${cfg.language} (${failureMode}): exact copy fallback wording`)

        // Copy failure in the exact same status element when clipboard also fails.
        env.fake.clipboard.length = 0
        env.fake.clipboardFails = true
        await click(btn)
        assert.equal(env.fake.clipboard.length, 0, `${cfg.language} (${failureMode}): nothing copied on clipboard failure`)
        assert.equal(env.fake.composerFocuses.length, 0, `${cfg.language} (${failureMode}): does not focus composer on copy failure`)
        assert.equal(hasTopPaneNotice(pane), false, `${cfg.language} (${failureMode}): top Notice stays absent on copy failure`)

        const statusAfterFail = actionWrap?.querySelector('[role="status"]') ?? null
        assert.equal(statusAfterFail === statusEl, true, `${cfg.language} (${failureMode}): reuses same polite status element on copy failure`)
        assert.equal(statusAfterFail.getAttribute('aria-live'), 'polite', `${cfg.language} (${failureMode}): polite aria-live on copy failure`)
        assert.equal(textOf(statusAfterFail), cfg.copyFailed, `${cfg.language} (${failureMode}): exact copy failure wording`)
      } finally {
        host.composer.insertText = origInsert
        await cleanup()
        env.unload()
      }
    }
  }
})

test('a list with only closed or abandoned Swarms shows the compact draft action above the closed heading with inline confirmation, while any active Swarm hides it (en and pt-BR)', async () => {
  for (const cfg of DRAFT_LOCALES) {
    // 1. Closed + abandoned only (no active Swarm): shows compact button above [data-closed-heading].
    const closedOnly = await setup({
      language: cfg.language,
      swarms: [
        { id: 'sw-done', title: 'Old cleanup', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] },
        { id: 'sw-abandoned', title: 'Old spike', state: 'abandoned', members: [] },
      ],
    })
    try {
      const pane = await openPane(closedOnly)
      assert.equal(hasButton(pane, cfg.label), true, `${cfg.language}: closed-only list shows draft button`)
      const btn = button(pane, cfg.label)
      const closedHeading = pane.querySelector('[data-closed-heading]')
      assert.equal(closedHeading !== null, true, `${cfg.language}: closed heading rendered`)
      assert.equal(Boolean(btn.compareDocumentPosition(closedHeading) & 4), true, `${cfg.language}: draft button sits above [data-closed-heading]`)
      assert.equal(btn.getAttribute('data-size'), 'xs', `${cfg.language}: closed-only draft button uses compact xs size`)

      const actionWrap = btn.parentElement
      const statusEl = actionWrap?.querySelector('[role="status"]') ?? null
      assert.equal(statusEl !== null, true, `${cfg.language}: polite status sits inside closed-only draft action container`)
      assert.equal(statusEl.getAttribute('aria-live'), 'polite', `${cfg.language}: closed-only draft status is polite`)
      assert.equal(Boolean(btn.compareDocumentPosition(statusEl) & 4), true, `${cfg.language}: status sits after closed-only button`)
      assert.equal(Boolean(statusEl.compareDocumentPosition(closedHeading) & 4), true, `${cfg.language}: status sits above [data-closed-heading]`)

      // Composer insert success beside THAT button.
      closedOnly.clearCalls()
      await click(btn)
      assert.equal(closedOnly.fake.composerInserts.length, 1, `${cfg.language}: inserts draft from closed-only list`)
      assert.equal(closedOnly.fake.composerInserts[0].sessionId, null, `${cfg.language}: targets active composer`)
      assert.equal(closedOnly.fake.composerInserts[0].text, cfg.prompt, `${cfg.language}: inserts exact empty.prompt`)
      assert.equal(closedOnly.fake.submits.length, 0, `${cfg.language}: sends nothing`)
      assert.equal(
        closedOnly.calls.every((c) => !c.opts || !c.opts.method),
        true,
        `${cfg.language}: zero write REST calls`,
      )
      assert.deepEqual(closedOnly.fake.composerFocuses, [{ sessionId: null }], `${cfg.language}: focuses composer from closed-only list`)
      assert.equal(textOf(statusEl), cfg.added, `${cfg.language}: confirms beside closed-only button`)
      assert.equal(hasTopPaneNotice(pane), false, `${cfg.language}: no top Notice on closed-only insert`)

      // Copy fallback beside THAT button.
      closedOnly.fake.composerAccepts = false
      await click(btn)
      assert.equal(closedOnly.fake.clipboard.length, 1, `${cfg.language}: closed-only clipboard fallback`)
      assert.equal(closedOnly.fake.clipboard[0], cfg.prompt, `${cfg.language}: copies exact prompt from closed-only list`)
      assert.equal(closedOnly.fake.composerFocuses.length, 1, `${cfg.language}: no composer focus on closed-only fallback`)
      assert.equal(textOf(statusEl), cfg.copied, `${cfg.language}: copy fallback wording beside closed-only button`)
      assert.equal(hasTopPaneNotice(pane), false, `${cfg.language}: no top Notice on closed-only copy fallback`)

      // Copy failure beside THAT button.
      closedOnly.fake.clipboard.length = 0
      closedOnly.fake.clipboardFails = true
      await click(btn)
      assert.equal(closedOnly.fake.clipboard.length, 0, `${cfg.language}: nothing copied on closed-only failure`)
      assert.equal(closedOnly.fake.composerFocuses.length, 1, `${cfg.language}: no composer focus on closed-only failure`)
      assert.equal(textOf(statusEl), cfg.copyFailed, `${cfg.language}: copy failure wording beside closed-only button`)
      assert.equal(hasTopPaneNotice(pane), false, `${cfg.language}: no top Notice on closed-only copy failure`)
    } finally {
      await cleanup()
      closedOnly.unload()
    }

    // 2. Abandoned-only list (no active, no closed) also shows draft action above [data-closed-heading].
    const abandonedOnly = await setup({
      language: cfg.language,
      swarms: [{ id: 'sw-abandoned', title: 'Old spike', state: 'abandoned', members: [] }],
    })
    try {
      const pane = await openPane(abandonedOnly)
      assert.equal(hasButton(pane, cfg.label), true, `${cfg.language}: abandoned-only list shows draft button`)
      const btn = button(pane, cfg.label)
      const closedHeading = pane.querySelector('[data-closed-heading]')
      assert.equal(closedHeading !== null, true, `${cfg.language}: abandoned-only list shows closed heading`)
      assert.equal(Boolean(btn.compareDocumentPosition(closedHeading) & 4), true, `${cfg.language}: button sits above heading on abandoned-only list`)
    } finally {
      await cleanup()
      abandonedOnly.unload()
    }

    // 3. Active-only list hides the draft action.
    const activeOnly = await setup({
      language: cfg.language,
      swarms: [{ id: 'sw-live', title: 'Ship parser', members: [member('impl-1')] }],
    })
    try {
      const pane = await openPane(activeOnly)
      assert.equal(hasButton(pane, cfg.label), false, `${cfg.language}: active-only list hides draft button`)
      assert.equal(absent(pane, '[data-draft-action]'), true, `${cfg.language}: active-only list omits [data-draft-action]`)
    } finally {
      await cleanup()
      activeOnly.unload()
    }

    // 4. Active + closed list hides the draft action while keeping [data-closed-heading].
    const mixed = await setup({
      language: cfg.language,
      swarms: [
        { id: 'sw-live', title: 'Ship parser', members: [member('impl-1')] },
        { id: 'sw-done', title: 'Old cleanup', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] },
      ],
    })
    try {
      const pane = await openPane(mixed)
      assert.equal(hasButton(pane, cfg.label), false, `${cfg.language}: active + closed list hides draft button`)
      assert.equal(absent(pane, '[data-draft-action]'), true, `${cfg.language}: active + closed list omits [data-draft-action]`)
      assert.equal(absent(pane, '[data-closed-heading]'), false, `${cfg.language}: active + closed list keeps closed heading`)
    } finally {
      await cleanup()
      mixed.unload()
    }
  }
})

test('draft status clears on Swarm selection, active-Swarm arrival, empty confirmation refresh, and ignores stale in-flight composer inserts', async () => {
  // 1. Navigating into a closed Swarm and returning clears stale draft status.
  {
    const env = await setup({
      language: 'en',
      swarms: [{ id: 'sw-done', title: 'Old cleanup', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] }],
    })
    try {
      const pane = await openPane(env)
      const btn = button(pane, 'Draft a Swarm in chat')
      await click(btn)
      assert.equal(textOf(btn.parentElement?.querySelector('[role="status"]')), 'Draft added. Write your goal and press Send.')

      await click(button(pane, /Old cleanup/))
      await env.tick()
      assert.equal(env.liveTimeouts().length, 0, 'selecting a Swarm cancels draft timer')
      await click(button(pane, 'Swarms'))
      const returnedBtn = button(pane, 'Draft a Swarm in chat')
      assert.equal(textOf(returnedBtn.parentElement?.querySelector('[role="status"]')), '', 'returning to closed-only list shows cleared draft status')
    } finally {
      await cleanup()
      env.unload()
    }
  }

  // 2. Active Swarm arriving hides draft action and clears stale draft status before it can reappear.
  {
    const env = await setup({
      language: 'en',
      swarms: [{ id: 'sw-done', title: 'Old cleanup', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] }],
    })
    try {
      const pane = await openPane(env)
      await click(button(pane, 'Draft a Swarm in chat'))
      assert.equal(env.liveTimeouts().length, 1, 'draft timer live before active Swarm arrives')

      env.backend.addSwarm({ id: 'sw-live', title: 'New active Swarm', members: [member('impl-1')] })
      await env.tick()
      assert.equal(hasButton(pane, 'Draft a Swarm in chat'), false, 'active Swarm hides draft action')
      assert.equal(env.liveTimeouts().length, 0, 'active Swarm arrival cancels draft timer')

      env.backend.setState('sw-live', 'closed')
      await env.tick()
      const btnAfterClose = button(pane, 'Draft a Swarm in chat')
      assert.equal(textOf(btnAfterClose.parentElement?.querySelector('[role="status"]')), '', 'draft status stays cleared when list returns to closed-only')
    } finally {
      await cleanup()
      env.unload()
    }
  }

  // 3. Returning to an empty pane clears prior draft status when Checking for Swarms… runs.
  {
    const env = await setup({ language: 'en', swarms: [] })
    let held = null
    try {
      const pane = await openPane(env)
      await click(button(pane, 'Draft a Swarm in chat'))
      assert.equal(textOf(button(pane, 'Draft a Swarm in chat').parentElement?.querySelector('[role="status"]')), 'Draft added. Write your goal and press Send.')

      await setDocumentHidden(true)
      held = holdFirstRequest(env, isListPath)
      await setDocumentHidden(false)
      await settle()
      assert.equal(held.held(), 1, 'confirming GET held pending')
      assert.equal(env.liveTimeouts().length, 0, 'Checking for Swarms… cancels stale draft timer')

      await held.release()
      const btnAfterConfirm = button(pane, 'Draft a Swarm in chat')
      assert.equal(textOf(btnAfterConfirm.parentElement?.querySelector('[role="status"]')), '', 'confirmed empty state does not resurrect prior draft status')
    } finally {
      await held?.release()
      await cleanup()
      env.unload()
    }
  }

  // 4. Stale in-flight insertText settling after selection must not focus composer or set draftStatus.
  {
    const { host } = await loadFakeSdk()
    const origInsert = host.composer.insertText
    const env = await setup({
      language: 'en',
      swarms: [{ id: 'sw-done', title: 'Old cleanup', state: 'closed', members: [member('impl-1', { run_state: 'stopped', status: 'done' })] }],
    })
    let resolveInsert = null
    try {
      const pane = await openPane(env)
      host.composer.insertText = () =>
        new Promise((resolve) => {
          resolveInsert = resolve
        })

      await click(button(pane, 'Draft a Swarm in chat'))
      assert.equal(typeof resolveInsert, 'function', 'insertText call is in flight')

      await click(button(pane, /Old cleanup/))
      await env.tick()

      await act(async () => {
        resolveInsert(true)
      })
      await settle()

      assert.equal(env.fake.composerFocuses.length, 0, 'stale insertText resolution does not focus composer')
      assert.equal(env.liveTimeouts().length, 0, 'stale insertText resolution does not start a draft timer')
      await click(button(pane, 'Swarms'))
      const returnedBtn = button(pane, 'Draft a Swarm in chat')
      assert.equal(textOf(returnedBtn.parentElement?.querySelector('[role="status"]')), '', 'stale insertText resolution does not leak draft status')
    } finally {
      resolveInsert?.(false)
      host.composer.insertText = origInsert
      await cleanup()
      env.unload()
    }
  }
})
