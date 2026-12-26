// The pane's frame: a breadcrumb header that says where you are and whether the pane is live, and the
// underlined tab strip with counts that arrow keys move through.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { React, absent, act, button, cleanup, click, member, mount, openPane, settle, setup, textOf, unmount } from './harness.mjs'

afterEach(cleanup)

const ship = (extra = {}) => ({
  id: 'sw1',
  title: 'Ship the accessible checkout review with keyboard focus everywhere',
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('impl-2'), member('rev-1')],
  posts: [{}, {}, {}],
  ...extra,
})

async function shipPane(options = {}) {
  const env = await setup({ swarms: [ship(options.swarm)], language: options.language })
  const pane = await openPane(env)
  await click(button(pane, /^Ship the accessible/))
  await env.tick()
  return { env, pane }
}

const header = (pane) => pane.querySelector('[data-swarm-header]')
const liveState = (pane) => textOf(pane.querySelector('[data-live-state]'))
const tabs = (pane) => [...pane.querySelectorAll('[role="tab"]')]
const selectedTab = (pane) => pane.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab') ?? null

/** One poll of the fast cadence, 1.5 s after the last one. */
async function failingPoll(env) {
  await env.advance(1500)
  await env.tick()
}

/** Every later backend answer fails until `restore()`, as a backend that went away. */
function breakBackend(env) {
  const handle = env.backend.handle
  env.backend.handle = () => {
    throw Object.assign(new Error('503 db_unavailable'), { status: 503 })
  }
  return () => {
    env.backend.handle = handle
  }
}

test('the header is a breadcrumb: a quiet button back to the list, then the title on one line', async () => {
  const { pane } = await shipPane()
  const crumbs = textOf(header(pane).querySelector('[data-crumbs]'))
  assert.equal(crumbs, 'Swarms / Ship the accessible checkout review with keyboard focus everywhere')
  const back = button(header(pane), 'Swarms')
  assert.equal(back.getAttribute('type'), 'button')
  const title = header(pane).querySelector('[data-swarm-title]')
  assert.deepEqual([title.style.whiteSpace, title.style.overflow, title.style.textOverflow], ['nowrap', 'hidden', 'ellipsis'])
  assert.equal(title.getAttribute('title'), 'Ship the accessible checkout review with keyboard focus everywhere · sw1')
  await click(back)
  assert.equal(pane.querySelector('[data-swarm-row="sw1"]') !== null, true, 'back on the list')
})

test('the Swarm list has the same header with Swarms alone', async () => {
  const env = await setup({ swarms: [ship()] })
  const pane = await openPane(env)
  assert.equal(textOf(header(pane).querySelector('[data-crumbs]')), 'Swarms')
  assert.equal(header(pane).querySelectorAll('button').length, 0, 'nothing to go back to')
  assert.equal(liveState(pane), 'Live')
  assert.equal(pane.querySelector('[data-live-state] > span[aria-hidden="true"]')?.style.background, 'var(--ui-success)')
})

test('on an empty list with a healthy connection, the header hides the green Live indicator and leaves one muted waiting dot in the body (en and pt-BR)', async () => {
  const proto = window.Element.prototype
  const origAnimateDesc = Object.getOwnPropertyDescriptor(proto, 'animate')
  const animateCalls = []
  proto.animate = function animate() {
    animateCalls.push(this.tagName)
    return { cancel() {} }
  }
  try {
    for (const [language, liveWord, waitingWord] of [
      ['en', 'Live', 'Waiting for a Swarm'],
      ['pt-BR', 'Ao vivo', 'Aguardando um Swarm'],
    ]) {
      animateCalls.length = 0
      const env = await setup({ language, swarms: [] })
      try {
        const pane = await openPane(env)
        const hdr = header(pane)
        assert.equal(textOf(hdr.querySelector('[data-crumbs]')), 'Swarms', `${language}: header keeps Swarms crumb`)
        assert.equal(absent(hdr, '[data-live-state]'), true, `${language}: header hides Live status on healthy empty list`)
        assert.doesNotMatch(textOf(hdr), /Live|Ao vivo/, `${language}: header text has no Live label`)
        const greenInHeader = [...hdr.querySelectorAll('*')].some((el) => el.style.background === 'var(--ui-success)')
        assert.equal(greenInHeader, false, `${language}: header has no green dot on healthy empty list`)
        assert.equal(animateCalls.length, 0, `${language}: LiveDot is not mounted and starts no animation on empty list`)

        const waitDots = [...pane.querySelectorAll('[data-empty-wait-dot]')]
        assert.equal(waitDots.length, 1, `${language}: body shows one muted waiting dot`)
        assert.equal(waitDots[0].getAttribute('aria-hidden'), 'true', `${language}: waiting dot is decorative`)
        assert.equal(waitDots[0].style.background, 'var(--ui-text-secondary)', `${language}: waiting dot uses muted ink`)
        assert.equal(textOf(pane.querySelector('[data-empty-waiting]')), waitingWord, `${language}: waiting line text`)

        // When a Swarm appears, the header restores the green Live indicator.
        env.backend.addSwarm(ship())
        await env.tick()
        assert.equal(absent(hdr, '[data-live-state]'), false, `${language}: header shows Live once a Swarm appears`)
        assert.equal(hdr.querySelector('[data-live-state]').getAttribute('data-live-state'), 'live')
        assert.equal(liveState(pane), liveWord)
        assert.equal(hdr.querySelector('[data-live-state] > span[aria-hidden="true"]')?.style.background, 'var(--ui-success)')

        // When the last Swarm disappears, the header hides Live again.
        env.backend.removeSwarm('sw1')
        await env.tick()
        assert.equal(absent(hdr, '[data-live-state]'), true, `${language}: header hides Live when list returns to empty`)
        assert.equal(pane.querySelectorAll('[data-empty-wait-dot]').length, 1, `${language}: body shows one waiting dot again`)
      } finally {
        await cleanup()
        env.unload()
      }
    }
  } finally {
    if (origAnimateDesc) Object.defineProperty(proto, 'animate', origAnimateDesc)
    else delete proto.animate
  }
})

test('on an empty list, connection errors (before first read, 403 refusal, and 3 failed polls) still show header state and alerts', async () => {
  const isListPath = (p) => p === '/swarms' || p.startsWith('/swarms?')
  const env = await setup({ swarms: [] })
  const orig = env.backend.handle
  try {
    // 1. Before first good read: 503 shows Connecting… in header and alert in body, never empty state.
    env.backend.handle = (reqPath, opts) => {
      if (isListPath(reqPath)) throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
      return orig(reqPath, opts)
    }
    const row = env.contribution('palette').data
    await mount(React.createElement(row.icon))
    await act(async () => {
      row.run()
    })
    const pane = await mount(env.fake.lastWorkspace().options.render())
    await env.tick()
    assert.equal(absent(header(pane), '[data-live-state]'), false, 'before first read: header status stays visible')
    assert.equal(header(pane).querySelector('[data-live-state]').getAttribute('data-live-state'), 'connecting')
    assert.equal(liveState(pane), 'Connecting…')
    assert.notEqual(header(pane).querySelector('[data-live-state] > span[aria-hidden="true"]')?.style.background, 'var(--ui-success)')
    assert.match(textOf(pane.querySelector('[role="alert"]')), /busy or unavailable/)
    assert.equal(absent(pane, 'img[data-empty-scene]'), true, 'no empty scene on initial 503')

    // Recover to healthy empty list -> header hides Live.
    env.backend.handle = orig
    await env.tick()
    assert.equal(absent(pane, '[role="alert"]'), true)
    assert.equal(absent(header(pane), '[data-live-state]'), true, 'healthy empty list hides Live after recovery')
    assert.equal(absent(pane, '[data-empty-waiting]'), false)

    // 2. 403 refusal on empty list -> header shows Connecting… and alert shows refused access.
    env.backend.handle = (reqPath, opts) => {
      if (isListPath(reqPath)) throw Object.assign(new Error('403 Forbidden'), { status: 403 })
      return orig(reqPath, opts)
    }
    await env.tick()
    assert.equal(header(pane).querySelector('[data-live-state]')?.getAttribute('data-live-state'), 'connecting')
    assert.equal(liveState(pane), 'Connecting…')
    assert.match(textOf(pane.querySelector('[role="alert"]')), /refused access/)
    assert.equal(absent(pane, 'img[data-empty-scene]'), true, 'empty state cleared on 403 refusal')

    // Recover to healthy empty list again.
    env.backend.handle = orig
    await env.tick()
    assert.equal(absent(header(pane), '[data-live-state]'), true, 'healthy empty list hides Live after 403 recovery')

    // 3. Three consecutive transient 503 poll failures -> header shows Reconnecting.
    env.backend.handle = (reqPath, opts) => {
      if (isListPath(reqPath)) throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
      return orig(reqPath, opts)
    }
    await failingPoll(env)
    await failingPoll(env)
    assert.equal(absent(header(pane), '[data-live-state]'), true, 'two transient failures stay quiet before threshold')
    await failingPoll(env)
    assert.equal(absent(header(pane), '[data-live-state]'), false, 'three transient failures show Reconnecting in header')
    assert.equal(header(pane).querySelector('[data-live-state]').getAttribute('data-live-state'), 'reconnecting')
    assert.match(liveState(pane), /^Reconnecting · last update \S/)

    // Recover to healthy empty list -> Reconnecting clears and Live stays hidden.
    env.backend.handle = orig
    await env.tick()
    assert.equal(absent(header(pane), '[data-live-state]'), true, 'recovery returns to quiet empty list header')
  } finally {
    env.backend.handle = orig
    await settle()
    await cleanup()
    env.unload()
  }
})

test('Live turns to Reconnecting after three failed polls at the fast cadence and back on the next success', async () => {
  const { env, pane } = await shipPane()
  assert.equal(liveState(pane), 'Live')
  const restore = breakBackend(env)
  await failingPoll(env)
  await failingPoll(env)
  assert.equal(liveState(pane), 'Live', 'two failures are not yet a lost connection')
  await failingPoll(env)
  assert.match(liveState(pane), /^Reconnecting · last update \S/)
  assert.equal(pane.querySelector('[data-live-state]').getAttribute('data-live-state'), 'reconnecting')
  restore()
  await env.tick()
  assert.equal(liveState(pane), 'Live')
})

test('a failure between successes starts the count again', async () => {
  const { env, pane } = await shipPane()
  for (let round = 0; round < 3; round += 1) {
    const restore = breakBackend(env)
    await env.tick()
    await env.tick()
    restore()
    await env.tick()
  }
  assert.equal(liveState(pane), 'Live')
})

/** Only the selected Swarm's detail route fails (the list keeps answering) until `restore()`. */
function breakDetail(env) {
  const handle = env.backend.handle
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.startsWith('/swarms/sw1')) {
      throw Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
    }
    return handle(requestPath, opts)
  }
  return () => {
    env.backend.handle = handle
  }
}

test('the detail poll failing three ticks in a row reads Reconnecting even while the list answers', async () => {
  const { env, pane } = await shipPane()
  const restore = breakDetail(env)
  await failingPoll(env)
  await failingPoll(env)
  assert.equal(liveState(pane), 'Live', 'two failures are not yet a lost connection')
  await failingPoll(env)
  assert.match(liveState(pane), /^Reconnecting · last update \S/)
  assert.match(textOf(pane.querySelector('[data-stale-notice]')), /busy or unavailable/)
  restore()
  await env.tick()
  assert.equal(liveState(pane), 'Live', 'back on the first tick where every poll succeeded')
})

test('two detail failures and then a success never read Reconnecting', async () => {
  const { env, pane } = await shipPane()
  const seen = []
  for (let round = 0; round < 3; round += 1) {
    const restore = breakDetail(env)
    await env.tick()
    seen.push(liveState(pane))
    await env.tick()
    seen.push(liveState(pane))
    restore()
    await env.tick()
    seen.push(liveState(pane))
  }
  assert.equal(seen.includes('Reconnecting'), false, seen.join(' '))
})

test('a selected Swarm that no longer exists reads Live beside its not-found alert', async () => {
  const { env, pane } = await shipPane()
  env.backend.removeSwarm('sw1')
  for (let round = 0; round < 5; round += 1) await env.tick()
  assert.match(textOf(pane.querySelector('[role="alert"]')), /was not found/)
  assert.equal(liveState(pane), 'Live', 'the list answers and the detail poll no longer runs')
})

test('a Swarm that is no longer active shows its state word instead, in both languages', async () => {
  let { pane } = await shipPane({ swarm: { state: 'closed' } })
  assert.equal(liveState(pane), 'Closed')
  assert.equal(pane.querySelector('[data-live-state]').getAttribute('data-live-state'), 'closed')
  await cleanup()
  ;({ pane } = await shipPane({ swarm: { state: 'abandoned' }, language: 'pt-BR' }))
  assert.equal(liveState(pane), 'Abandonado')
  await cleanup()
  ;({ pane } = await shipPane({ language: 'pt-BR' }))
  assert.equal(liveState(pane), 'Ao vivo')
})

test('the live dot flashes on a new post through the Web Animations API, never under reduced motion, and stops on unmount', async () => {
  const proto = window.HTMLElement.prototype
  const calls = []
  proto.animate = function animate() {
    const record = { cancelled: false }
    if (this.closest('[data-live-state]')) calls.push(record)
    return { cancel: () => (record.cancelled = true) }
  }
  const saved = window.matchMedia
  try {
    let { env, pane } = await shipPane()
    assert.equal(calls.length, 0, 'calm while nothing arrives')
    env.backend.addPost('sw1', { text: 'new' })
    await env.tick()
    assert.equal(calls.length, 1, 'the dot flashes')
    await unmount(pane)
    assert.ok(calls.every((call) => call.cancelled), 'cancelled with the pane')
    await cleanup()
    calls.length = 0
    window.matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query })
    ;({ env, pane } = await shipPane())
    env.backend.addPost('sw1', { text: 'new' })
    await env.tick()
    assert.equal(liveState(pane), 'Live')
    assert.equal(calls.length, 0, 'no flash under reduced motion')
  } finally {
    delete proto.animate
    window.matchMedia = saved
  }
})

test('the tabs are underlined text: the selected one bold with a 2px underline, no filled pill', async () => {
  const { pane } = await shipPane()
  const [selected, other] = [tabs(pane)[0], tabs(pane)[1]]
  assert.equal(selected.getAttribute('aria-selected'), 'true')
  assert.equal(selected.style.fontWeight, '600')
  assert.match(selected.style.borderBottom, /^2px solid var\(--/)
  assert.match(other.style.borderBottom, /^2px solid transparent$/)
  assert.equal(other.style.fontWeight, '400')
  for (const tab of [selected, other]) {
    assert.equal(tab.style.background, 'transparent', 'not a filled tab')
    assert.equal(tab.style.boxShadow, '')
  }
})

test('Board and Members carry their counts in a quieter ink: the head seq and the workers without the Lead', async () => {
  const { pane } = await shipPane()
  const counted = tabs(pane).map((tab) => `${textOf(tab.querySelector('[data-tab-label]'))}|${textOf(tab.querySelector('[data-tab-count]'))}`)
  assert.deepEqual(counted, ['Overview|', 'Board|3', 'Decisions|', 'Members|3', 'Graph|', 'Raw|'])
  const count = tabs(pane)[1].querySelector('[data-tab-count]')
  assert.equal(textOf(tabs(pane)[1]), 'Board 3')
  // Quieter by size, and by ink beside the selected label. The redesign's 60% inks (tab count, breadcrumb)
  // measured 4.29:1 on the live light pane (#f2f2f2), so quiet text uses the 72% nav ink (6.45:1).
  assert.equal(count.style.color, 'var(--portal-nav-ink, var(--ui-text-secondary))')
  assert.equal(count.style.fontSize, '0.75rem')
  const crumb = button(header(pane), 'Swarms')
  assert.equal(crumb.style.color, 'var(--portal-nav-ink, var(--ui-text-secondary))')
})

test('the strip stays on one line and scrolls sideways when it does not fit; its gap narrows at 380px and below', async () => {
  const { pane } = await shipPane()
  const strip = pane.querySelector('[role="tablist"]')
  assert.deepEqual([strip.style.display, strip.style.flexWrap, strip.style.overflowX], ['flex', 'nowrap', 'auto'])
  assert.equal(strip.style.gap, 'clamp(0.5625rem, calc(0.8125rem + (100cqi + 1.5rem - 380px) * 1000), 1rem)')
  assert.equal(strip.parentElement.style.containerType, 'inline-size', 'measured on the pane, not the window')
  for (const tab of tabs(pane)) assert.equal(tab.style.whiteSpace, 'nowrap')
  // The strip scrolls, so it clips anything drawn outside a tab: the focus ring is drawn inside it.
  for (const tab of tabs(pane)) assert.equal(tab.style.outlineOffset, '-2px')
})

/** Press `key` on the focused tab; returns whether the pane prevented its default. */
async function press(pane, key, modifiers = {}) {
  const target = pane.ownerDocument.activeElement
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers })
  await act(async () => {
    target.dispatchEvent(event)
  })
  return event.defaultPrevented
}

test('Left, Right, Home and End move focus and selection between tabs, wrapping at the ends', async () => {
  const { pane } = await shipPane()
  tabs(pane)[0].focus()
  const focused = () => pane.ownerDocument.activeElement?.getAttribute('data-tab') ?? null
  const steps = []
  for (const key of ['ArrowRight', 'ArrowRight', 'End', 'ArrowRight', 'ArrowLeft', 'Home', 'ArrowLeft']) {
    const prevented = await press(pane, key)
    steps.push(`${key} ${selectedTab(pane)} ${focused()} ${prevented}`)
  }
  assert.deepEqual(steps, [
    'ArrowRight board board true',
    'ArrowRight decisions decisions true',
    'End history history true',
    'ArrowRight overview overview true',
    'ArrowLeft history history true',
    'Home overview overview true',
    'ArrowLeft history history true',
  ])
  assert.deepEqual(tabs(pane).map((tab) => tab.tabIndex), [-1, -1, -1, -1, -1, 0], 'only the selected tab is in the Tab order')
})

test('Tab, Enter and Escape are never prevented in the tab strip', async () => {
  const { pane } = await shipPane()
  tabs(pane)[1].focus()
  const prevented = []
  for (const key of ['Tab', 'Enter', 'Escape']) prevented.push(`${key} ${await press(pane, key)}`)
  assert.deepEqual(prevented, ['Tab false', 'Enter false', 'Escape false'])
  assert.equal(selectedTab(pane), 'overview', 'and they change nothing')
})

test('a chord with Alt, Ctrl, Meta or Shift stays with the host: no tab change, nothing prevented', async () => {
  const { pane } = await shipPane()
  tabs(pane)[1].focus()
  const seen = []
  for (const [key, modifier] of [
    ['ArrowLeft', 'altKey'],
    ['ArrowLeft', 'ctrlKey'],
    ['ArrowLeft', 'metaKey'],
    ['ArrowLeft', 'shiftKey'],
    ['Home', 'altKey'],
  ]) {
    seen.push(`${modifier}+${key} ${await press(pane, key, { [modifier]: true })} ${selectedTab(pane)}`)
  }
  assert.deepEqual(seen, [
    'altKey+ArrowLeft false overview',
    'ctrlKey+ArrowLeft false overview',
    'metaKey+ArrowLeft false overview',
    'shiftKey+ArrowLeft false overview',
    'altKey+Home false overview',
  ])
  assert.equal(`${await press(pane, 'ArrowRight')} ${selectedTab(pane)}`, 'true board', 'the plain key still moves')
})

test('a detail error after a successful load preserves Board and Members tab counts and count aria-labels across retries and recovery (en and pt-BR)', async () => {
  const cases = [
    {
      language: 'en',
      boardText: 'Board 3',
      membersText: 'Members 3',
      boardAria: 'Board, 3 posts',
      membersAria: 'Members, 3 slots, Lead excluded',
      alertRe: /busy or unavailable/,
      notFoundRe: /was not found/,
    },
    {
      language: 'pt-BR',
      boardText: 'Board 3',
      membersText: 'Membros 3',
      boardAria: 'Board, 3 posts',
      membersAria: 'Membros, 3 vagas, sem contar o Lead',
      alertRe: /ocupado ou indisponível/,
      notFoundRe: /não foi encontrado/,
    },
  ]
  for (const { language, boardText, membersText, boardAria, membersAria, alertRe, notFoundRe } of cases) {
    const { env, pane } = await shipPane({ language })
    let restore = null
    const assertCounts = (stage) => {
      const boardTab = pane.querySelector('[role="tab"][data-tab="board"]')
      const membersTab = pane.querySelector('[role="tab"][data-tab="members"]')
      assert.equal(textOf(boardTab), boardText, `${language} (${stage}): Board tab text keeps count`)
      assert.equal(textOf(membersTab), membersText, `${language} (${stage}): Members tab text keeps count`)
      assert.equal(textOf(boardTab.querySelector('[data-tab-count]')), '3', `${language} (${stage}): Board count span preserved`)
      assert.equal(textOf(membersTab.querySelector('[data-tab-count]')), '3', `${language} (${stage}): Members count span preserved`)
      assert.equal(boardTab.getAttribute('aria-label'), boardAria, `${language} (${stage}): Board count aria-label preserved`)
      assert.equal(membersTab.getAttribute('aria-label'), membersAria, `${language} (${stage}): Members count aria-label preserved`)
    }
    try {
      assertCounts('loaded')

      restore = breakDetail(env)
      await env.tick()
      assert.match(textOf(pane.querySelector('[data-stale-notice]')), alertRe, `${language}: detail 503 shows the stale notice`)
      assert.equal(pane.querySelector('[role="tabpanel"]')?.getAttribute('aria-busy'), null, `${language}: settled error is not busy`)
      assertCounts('first 503 tick')

      await env.tick()
      await env.tick()
      assert.match(textOf(pane.querySelector('[data-stale-notice]')), alertRe, `${language}: the notice persists on repeated 503 ticks`)
      assertCounts('repeated 503 ticks')

      restore()
      restore = null
      await env.tick()
      assert.equal(absent(pane, '[data-stale-notice]'), true, `${language}: the notice clears on recovery`)
      assertCounts('recovered')

      // Parity when the Swarm vanishes (404, no summary): counts disappear as on base.
      env.backend.removeSwarm('sw1')
      await env.tick()
      assert.match(textOf(pane.querySelector('[role="alert"]')), notFoundRe, `${language}: removed Swarm shows not-found alert`)
      assert.equal(pane.querySelectorAll('[role="tab"] [data-tab-count]').length, 0, `${language}: counts clear when summary is gone`)
      for (const tab of tabs(pane)) {
        assert.equal(tab.getAttribute('aria-label'), null, `${language}: count aria-label clears when summary is gone`)
      }
    } finally {
      restore?.()
      await cleanup()
      env.unload()
    }
  }
})

test('control: if a Swarm very first detail GET fails before detail ever loads, tab counts stay hidden until detail succeeds (en and pt-BR)', async () => {
  const cases = [
    {
      language: 'en',
      bareTabs: ['Overview', 'Board', 'Decisions', 'Members', 'Graph', 'Raw'],
      boardText: 'Board 3',
      membersText: 'Members 3',
      alertRe: /busy or unavailable/,
    },
    {
      language: 'pt-BR',
      bareTabs: ['Visão geral', 'Board', 'Decisões', 'Membros', 'Grafo', 'Raw'],
      boardText: 'Board 3',
      membersText: 'Membros 3',
      alertRe: /ocupado ou indisponível/,
    },
  ]
  for (const { language, bareTabs, boardText, membersText, alertRe } of cases) {
    const env = await setup({ swarms: [ship()], language })
    let restore = null
    try {
      const pane = await openPane(env)
      restore = breakDetail(env)
      await click(button(pane, /^Ship the accessible/))
      await env.tick()

      assert.match(textOf(pane.querySelector('[role="alert"]')), alertRe, `${language}: initial detail 503 shows alert`)
      assert.deepEqual(tabs(pane).map(textOf), bareTabs, `${language}: tabs stay bare when first detail GET fails`)
      assert.equal(pane.querySelectorAll('[role="tab"] [data-tab-count]').length, 0, `${language}: no tab count spans on first-load error`)
      for (const tab of tabs(pane)) {
        assert.equal(tab.getAttribute('aria-label'), null, `${language}: no count aria-label on first-load error`)
      }

      // Still hidden on a second failed first-load tick.
      await env.tick()
      assert.equal(pane.querySelectorAll('[role="tab"] [data-tab-count]').length, 0, `${language}: counts remain hidden across failed first-load retries`)

      // Once detail succeeds for the first time, counts appear.
      restore()
      restore = null
      await env.tick()
      assert.equal(absent(pane, '[role="alert"]'), true, `${language}: alert clears once detail loads`)
      assert.equal(textOf(pane.querySelector('[role="tab"][data-tab="board"]')), boardText, `${language}: Board count appears after first load`)
      assert.equal(textOf(pane.querySelector('[role="tab"][data-tab="members"]')), membersText, `${language}: Members count appears after first load`)
    } finally {
      restore?.()
      await cleanup()
      env.unload()
    }
  }
})

test('on a healthy empty list, the header keeps one persistent empty role="status" live region that updates in place for Reconnecting, Connecting…, and Live (en and pt-BR)', async () => {
  const isListPath = (p) => p === '/swarms' || p.startsWith('/swarms?')
  const proto = window.Element.prototype
  const origAnimateDesc = Object.getOwnPropertyDescriptor(proto, 'animate')
  const animateCalls = []
  proto.animate = function animate() {
    animateCalls.push(this.tagName)
    return { cancel() {} }
  }
  const cases = [
    {
      language: 'en',
      reconnectingRe: /^Reconnecting · last update \S/,
      connectingText: 'Connecting…',
      liveText: 'Live',
    },
    {
      language: 'pt-BR',
      reconnectingRe: /^Reconectando · última atualização \S/,
      connectingText: 'Conectando…',
      liveText: 'Ao vivo',
    },
  ]
  try {
    for (const { language, reconnectingRe, connectingText, liveText } of cases) {
      animateCalls.length = 0
      const env = await setup({ language, swarms: [] })
      const orig = env.backend.handle
      try {
        const pane = await openPane(env)
        const hdr = header(pane)
        const statusBefore = hdr.querySelector('[role="status"]')

        assert.equal(statusBefore !== null, true, `${language}: header keeps persistent role="status" mounted on healthy empty list`)
        assert.equal(absent(hdr, '[data-live-state]'), true, `${language}: data-live-state omitted on healthy empty list`)
        assert.equal(textOf(statusBefore), '', `${language}: healthy empty list live region has empty text`)
        assert.equal(statusBefore.children.length, 0, `${language}: healthy empty list live region has no child dot or nodes`)
        assert.notEqual(statusBefore.style.display, 'none', `${language}: live region must not use display: none`)
        assert.notEqual(statusBefore.style.visibility, 'hidden', `${language}: live region must not use visibility: hidden`)
        const greenInHeader = [...hdr.querySelectorAll('*')].some((el) => el.style.background === 'var(--ui-success)')
        assert.equal(greenInHeader, false, `${language}: no green dot in header on healthy empty list`)
        assert.equal(animateCalls.length, 0, `${language}: LiveDot starts zero animate() calls on healthy empty list`)

        // 1. Three consecutive 503 list failures -> Reconnecting updates the exact same DOM live region.
        env.backend.handle = (reqPath, opts) => {
          if (isListPath(reqPath)) throw Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
          return orig(reqPath, opts)
        }
        for (let i = 0; i < 3; i += 1) await failingPoll(env)
        const statusReconnecting = hdr.querySelector('[role="status"]')
        assert.equal(statusReconnecting === statusBefore, true, `${language}: Reconnecting reuses exact same role="status" node`)
        assert.equal(statusReconnecting.getAttribute('data-live-state'), 'reconnecting', `${language}: data-live-state is reconnecting`)
        assert.match(textOf(statusReconnecting), reconnectingRe, `${language}: Reconnecting text announced in live region`)

        // Recover to healthy empty list -> exact same DOM node returns to empty.
        env.backend.handle = orig
        await env.tick()
        const statusAfterReconnect = hdr.querySelector('[role="status"]')
        assert.equal(statusAfterReconnect === statusBefore, true, `${language}: recovery from Reconnecting keeps same role="status" node`)
        assert.equal(textOf(statusAfterReconnect), '', `${language}: live region clears text on healthy empty recovery`)
        assert.equal(statusAfterReconnect.children.length, 0, `${language}: live region clears children on healthy empty recovery`)
        assert.equal(absent(hdr, '[data-live-state]'), true, `${language}: data-live-state omitted again after recovery`)

        // 2. 403 refusal -> Connecting… updates the exact same DOM live region.
        env.backend.handle = (reqPath, opts) => {
          if (isListPath(reqPath)) throw Object.assign(new Error('403 Forbidden'), { status: 403 })
          return orig(reqPath, opts)
        }
        await env.tick()
        const statusConnecting = hdr.querySelector('[role="status"]')
        assert.equal(statusConnecting === statusBefore, true, `${language}: 403 refusal reuses exact same role="status" node`)
        assert.equal(statusConnecting.getAttribute('data-live-state'), 'connecting', `${language}: data-live-state is connecting`)
        assert.equal(textOf(statusConnecting), connectingText, `${language}: Connecting… announced in live region`)

        // Recover to healthy empty list -> exact same DOM node returns to empty.
        env.backend.handle = orig
        await env.tick()
        const statusAfter403 = hdr.querySelector('[role="status"]')
        assert.equal(statusAfter403 === statusBefore, true, `${language}: recovery from 403 keeps same role="status" node`)
        assert.equal(textOf(statusAfter403), '', `${language}: live region clears text after 403 recovery`)
        assert.equal(statusAfter403.children.length, 0, `${language}: live region clears children after 403 recovery`)

        // 3. Swarm appears (Live) and disappears -> exact same DOM node throughout.
        env.backend.addSwarm(ship())
        await env.tick()
        const statusLive = hdr.querySelector('[role="status"]')
        assert.equal(statusLive === statusBefore, true, `${language}: Live reuses exact same role="status" node`)
        assert.equal(textOf(statusLive), liveText, `${language}: Live announced in live region`)
        env.backend.removeSwarm('sw1')
        await env.tick()
        const statusEmptyAgain = hdr.querySelector('[role="status"]')
        assert.equal(statusEmptyAgain === statusBefore, true, `${language}: returning to empty keeps same role="status" node`)
        assert.equal(textOf(statusEmptyAgain), '', `${language}: live region clears text when list becomes empty again`)
        assert.equal(statusEmptyAgain.children.length, 0, `${language}: live region clears children when list becomes empty again`)
      } finally {
        env.backend.handle = orig
        await settle()
        await cleanup()
        env.unload()
      }
    }
  } finally {
    if (origAnimateDesc) Object.defineProperty(proto, 'animate', origAnimateDesc)
    else delete proto.animate
  }
})
