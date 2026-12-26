// The Graph tabpanel reserves its scrollbar's room (`scrollbar-gutter: stable`), so the
// scrollbar appearing or disappearing near the overflow boundary no longer changes the width Fit
// measures, and the hex map stops redrawing at two sizes every frame. Every other tab keeps the
// panel style it had. jsdom draws no scrollbar, so this pins the style; the feedback loop itself is
// measured in real Chromium (see the issue). Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, member, openPane, settle, setup } from './harness.mjs'

afterEach(cleanup)

const tabEl = (pane, key) => pane.querySelector(`[role="tab"][data-tab="${key}"]`)
const panelOf = (pane) => pane.querySelector('[role="tabpanel"]')
/** The panel's scroll styles, as strings. */
const scrollStyle = (pane) => {
  const { style } = panelOf(pane)
  return { overflowY: style.getPropertyValue('overflow-y'), gutter: style.getPropertyValue('scrollbar-gutter') }
}

const swarm = () => ({
  id: 'sw1',
  title: 'Ship',
  members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
  posts: [{ author: 'coordinator', text: '@impl-1 start' }],
})

// The panel styles on the base (4d4cf3b) for every tab but Graph.
const OTHER_TABS = {
  overview: { overflowY: 'auto', gutter: '' },
  board: { overflowY: '', gutter: '' },
  decisions: { overflowY: '', gutter: '' },
  members: { overflowY: 'auto', gutter: '' },
  history: { overflowY: 'auto', gutter: '' },
}

test('the Graph tabpanel scrolls with a stable scrollbar gutter; the other tabs keep their panel style', async () => {
  const env = await setup({ language: 'en', swarms: [swarm()] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  const seen = {}
  for (const key of ['overview', 'board', 'decisions', 'members', 'graph', 'history']) {
    await click(tabEl(pane, key))
    await env.tick()
    assert.equal(tabEl(pane, key).getAttribute('aria-selected'), 'true', `${key}: tab is selected`)
    seen[key] = scrollStyle(pane)
  }
  assert.deepEqual(seen.graph, { overflowY: 'auto', gutter: 'stable' }, 'Graph panel scrolls and reserves its scrollbar room')
  for (const [key, want] of Object.entries(OTHER_TABS)) assert.deepEqual(seen[key], want, `${key}: panel style unchanged`)
})

function keyboardFocusVisible(el) {
  const matches = el.matches.bind(el)
  el.matches = (selector) => selector === ':focus-visible' || matches(selector)
  return () => { delete el.matches }
}

test('a keyboard-focused Graph panel keeps the stable gutter under its focus ring', async () => {
  const env = await setup({ language: 'en', swarms: [swarm()] })
  const pane = await openPane(env)
  // Hold the first detail so the Graph panel holds no Tab stop of its own and takes focus itself.
  const orig = env.backend.handle
  let release = null
  env.backend.handle = (requestPath, opts) => {
    if (requestPath === '/swarms/sw1' && !release) {
      const answer = orig(requestPath, opts)
      return new Promise((resolve) => { release = () => resolve(answer) })
    }
    return orig(requestPath, opts)
  }
  await click(button(pane, /Ship/))
  const inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
  await settle()
  try {
    await click(tabEl(pane, 'graph'))
    const panel = panelOf(pane)
    assert.equal(panel.getAttribute('tabindex'), '0', 'the loading Graph panel is a Tab stop')
    const restore = keyboardFocusVisible(panel)
    await act(async () => { panel.focus() })
    restore()
    assert.equal(pane.ownerDocument.activeElement === panel, true, 'the panel takes focus')
    assert.match(panel.style.outline, /^2px solid var\(--[a-z-]+(, var\(--[a-z-]+\))?\)$/, 'the ring is drawn')
    assert.deepEqual(scrollStyle(pane), { overflowY: 'auto', gutter: 'stable' }, 'the ring keeps the Graph scroll style')
  } finally {
    env.backend.handle = orig
    const go = release
    release = () => {}
    await act(async () => { go?.(); await Promise.allSettled(inFlight) })
    await settle()
  }
})
