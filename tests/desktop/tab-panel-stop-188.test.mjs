// Tab from the tab strip reaches the selected panel: the tabpanel is a Tab stop (tabIndex 0) only
// while its content holds no Tab stop of its own, as the WAI-ARIA tabs pattern says, and shows a
// focus ring drawn from host theme variables. jsdom has no sequential navigation, so the next Tab
// stop is computed from the document order of the elements a browser would visit.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { act, button, cleanup, click, member, openPane, settle, setup } from './harness.mjs'

afterEach(cleanup)

const TAB_KEYS = ['overview', 'board', 'decisions', 'members', 'graph', 'history']
const tabEl = (pane, key) => pane.querySelector(`[role="tab"][data-tab="${key}"]`)
const panelOf = (pane) => pane.querySelector('[role="tabpanel"]')

const NATIVE_STOPS = 'a[href], area[href], button, input, select, textarea, summary, iframe, [contenteditable]:not([contenteditable="false"])'
/** Whether a browser's Tab key visits `el`. */
const isTabStop = (el) =>
  el.tabIndex >= 0 &&
  (el.hasAttribute('tabindex') || el.matches(NATIVE_STOPS)) &&
  !el.disabled &&
  el.type !== 'hidden' &&
  el.closest('[hidden], [inert]') === null

/** The element Tab moves to from `from`, in a document whose stops have no positive tabindex. */
function nextTabStop(from) {
  const stops = [...from.ownerDocument.querySelectorAll('*')].filter(isTabStop)
  assert.equal(stops.some((el) => el.tabIndex > 0), false, 'no positive tabindex reorders the stops')
  return stops[stops.indexOf(from) + 1] ?? null
}

/** Describe where Tab lands from the selected tab: `panel`, `inside` (its first stop), or elsewhere. */
function landing(pane, key) {
  const tab = tabEl(pane, key)
  const panel = panelOf(pane)
  assert.equal(tab.getAttribute('aria-selected'), 'true', `${key}: tab is selected`)
  const next = nextTabStop(tab)
  const inner = [...panel.querySelectorAll('*')].some(isTabStop)
  const at = next === null ? 'off the document' : next === panel ? 'panel' : panel.contains(next) ? 'inside' : `outside:${next.tagName.toLowerCase()}`
  return { at, inner, tabindex: panel.getAttribute('tabindex') }
}

/** Tab from the strip lands on the panel itself when it has no stop, else on its first stop. */
function assertReachesPanel(pane, key, ctx) {
  const got = landing(pane, key)
  const want = got.inner ? { at: 'inside', inner: true, tabindex: null } : { at: 'panel', inner: false, tabindex: '0' }
  assert.deepEqual(got, want, `${ctx} ${key}: Tab from the strip reaches the selected panel`)
  return got
}

function holdFirstDetail(env, id = 'sw1') {
  const orig = env.backend.handle
  let resolveHeld = null
  env.backend.handle = (requestPath, opts) => {
    if (requestPath === `/swarms/${id}` && !resolveHeld) {
      const answer = orig(requestPath, opts)
      return new Promise((resolve) => { resolveHeld = () => resolve(answer) })
    }
    return orig(requestPath, opts)
  }
  return {
    async release(inFlight) {
      env.backend.handle = orig
      const go = resolveHeld
      resolveHeld = () => {}
      await act(async () => { go?.(); await Promise.allSettled(inFlight) })
      await settle()
    },
  }
}

const swarm = (posts = [{ author: 'coordinator', text: 'first' }]) => ({
  id: 'sw1',
  title: 'Ship tab strip',
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts,
})

async function openLoading(language = 'en') {
  const env = await setup({ language, swarms: [swarm()] })
  const pane = await openPane(env)
  const detail = holdFirstDetail(env)
  await click(button(pane, /Ship tab strip/))
  const inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
  await settle()
  return { env, pane, detail, inFlight }
}

async function focusEl(el) {
  await act(async () => { el.focus() })
}

test('while the first detail loads, Tab from the strip reaches the selected panel on every tab', async () => {
  const { pane, detail, inFlight } = await openLoading()
  try {
    for (const key of TAB_KEYS) {
      if (key !== 'overview') await click(tabEl(pane, key))
      assert.equal(pane.querySelector('[data-loading-placeholder]') !== null, true, `loading ${key}: still loading`)
      assert.equal(assertReachesPanel(pane, key, 'loading').at, 'panel', `loading ${key}: the empty panel is the stop`)
    }
  } finally {
    await detail.release(inFlight)
  }
})

test('on a read error, Tab from the strip reaches the selected panel and its alert on every tab', async () => {
  const env = await setup({ swarms: [swarm()] })
  const pane = await openPane(env)
  await click(button(pane, /Ship tab strip/))
  await env.tick()
  env.backend.removeSwarm('sw1')
  for (let i = 0; i < 3; i += 1) await env.tick()
  for (const key of TAB_KEYS) {
    if (key !== 'overview') await click(tabEl(pane, key))
    assert.equal(panelOf(pane).querySelector('[role="alert"]') !== null, true, `error ${key}: alert shown`)
    // Raw still has its Copy diagnostics button, so there the button is the stop.
    const stop = key === 'history' ? 'inside' : 'panel'
    assert.equal(assertReachesPanel(pane, key, 'error').at, stop, `error ${key}: the stop below the alert`)
  }
})

test('once loaded, Tab from the strip reaches the selected panel or its first control on every tab, with and without posts', async () => {
  const seen = new Set()
  for (const posts of [[{ author: 'coordinator', text: 'first' }], []]) {
    const env = await setup({ swarms: [swarm(posts)] })
    const pane = await openPane(env)
    await click(button(pane, /Ship tab strip/))
    await env.tick()
    for (const key of TAB_KEYS) {
      await click(tabEl(pane, key))
      seen.add(assertReachesPanel(pane, key, `loaded (${posts.length} posts)`).at)
    }
    await cleanup()
  }
  assert.equal(seen.has('inside'), true, 'some loaded tab starts with a control')
})

/** Make `el` report `:focus-visible` as a browser does for focus that came from the keyboard. */
function keyboardFocusVisible(el) {
  const matches = el.matches.bind(el)
  el.matches = (selector) => selector === ':focus-visible' || matches(selector)
  return () => { delete el.matches }
}

test('a panel focused from the keyboard shows a ring from host theme variables, and loses it on blur', async () => {
  const { pane, detail, inFlight } = await openLoading()
  try {
    const panel = panelOf(pane)
    const ring = () => /solid/.test(panel.getAttribute('style') ?? '')
    assert.equal(ring(), false, 'no ring before focus')
    const restore = keyboardFocusVisible(panel)
    await focusEl(panel)
    restore()
    assert.equal(pane.ownerDocument.activeElement === panel, true, 'the panel takes focus')
    assert.match(panel.style.outline, /^2px solid var\(--[a-z-]+(, var\(--[a-z-]+\))?\)$/, 'focused panel ring uses theme variables only')
    assert.equal(panel.style.outlineOffset, '2px', 'the ring is drawn clear of the panel text')
    await focusEl(tabEl(pane, 'overview'))
    assert.equal(ring(), false, 'ring gone after blur')
    await focusEl(panel)
    assert.equal(pane.ownerDocument.activeElement === panel, true, 'pointer focus reaches the panel')
    assert.equal(ring(), false, 'pointer focus draws no ring')
  } finally {
    await detail.release(inFlight)
  }
})

test('a panel focused while loading keeps focus when its content gains controls, and leaves the Tab order once blurred', async () => {
  const { pane, detail, inFlight } = await openLoading()
  const doc = pane.ownerDocument
  try {
    await focusEl(panelOf(pane))
    await detail.release(inFlight)
    const panel = panelOf(pane)
    assert.equal([...panel.querySelectorAll('*')].some(isTabStop), true, 'loaded Overview holds a control')
    assert.equal(doc.activeElement === panel, true, 'focus stays on the panel after the load')
    assert.equal(panel.getAttribute('tabindex'), '0', 'the focused panel stays focusable')
    await focusEl(tabEl(pane, 'overview'))
    assert.equal(panel.getAttribute('tabindex'), null, 'blurred panel with controls leaves the Tab order')
    assert.equal(assertReachesPanel(pane, 'overview', 'after blur').at, 'inside')
  } finally {
    await detail.release(inFlight)
  }
})

test('the arrow keys still move along the strip while the panel is a Tab stop', async () => {
  const { pane, detail, inFlight } = await openLoading()
  const doc = pane.ownerDocument
  try {
    const strip = pane.querySelector('[role="tablist"]')
    await focusEl(tabEl(pane, 'overview'))
    const press = (key) => act(async () => {
      doc.activeElement.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    await press('ArrowRight')
    assert.equal(tabEl(pane, 'board').getAttribute('aria-selected'), 'true', 'ArrowRight selects Board')
    assert.equal(doc.activeElement === tabEl(pane, 'board'), true, 'ArrowRight focuses Board, not the panel')
    await press('End')
    assert.equal(doc.activeElement === strip.lastElementChild, true, 'End focuses the last tab')
    await press('Home')
    assert.equal(doc.activeElement === tabEl(pane, 'overview'), true, 'Home focuses the first tab')
    await press('ArrowLeft')
    assert.equal(doc.activeElement === strip.lastElementChild, true, 'ArrowLeft wraps to the last tab')
    assert.equal(panelOf(pane).getAttribute('tabindex'), '0', 'the loading panel is still a Tab stop')
  } finally {
    await detail.release(inFlight)
  }
})
