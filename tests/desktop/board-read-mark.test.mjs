// Delayed read mark on Board: passing through the Board tab or leaving before READ_MARK_DELAY_MS
// never marks unread posts as read and leaves zero timers behind.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  member,
  openPane,
  setDocumentHidden,
  settle,
  setup,
  type,
  readMarkKey,
} from './harness.mjs'

afterEach(cleanup)

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)

const PANE_ID = 'plugin-workspace:swarm-board'
const roster = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

const firstNew = (pane) => pane.querySelector('[data-unread-divider]')?.previousElementSibling?.getAttribute('data-seq') ?? null
const selectedTab = (pane) => pane.querySelector('[role="tab"][aria-selected="true"] [data-tab-label]')?.textContent ?? null
const readMarkTimers = (env) => env.liveTimeouts().filter((t) => t.ms === plugin.READ_MARK_DELAY_MS).length

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

async function openSwarm(posts, savedMark = 2) {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  if (savedMark !== null) env.ctx.storage.set(readMarkKey(), savedMark)
  return { env, pane }
}

async function pressTabKey(pane, key) {
  const active = requireEl(pane, '[role="tab"][aria-selected="true"]')
  active.focus()
  await act(async () => {
    active.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  await settle()
}

test('READ_MARK_DELAY_MS is exported as a positive number', () => {
  assert.equal(typeof plugin.READ_MARK_DELAY_MS, 'number')
  assert.equal(plugin.READ_MARK_DELAY_MS > 0, true)
})

test('passing through Board with ArrowRight twice leaves readMark unchanged, 0 timers, and divider intact', async () => {
  const { env, pane } = await openSwarm([{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'four' }], 2)
  const delay = plugin.READ_MARK_DELAY_MS
  assert.equal(typeof delay, 'number')
  assert.equal(selectedTab(pane), 'Overview')

  await pressTabKey(pane, 'ArrowRight')
  assert.equal(selectedTab(pane), 'Board')
  assert.equal(firstNew(pane), '3')
  assert.equal(readMarkTimers(env), 1)

  await env.advance(Math.max(1, Math.floor(delay / 2)))
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 2, 'mark not written before delay elapses')

  await pressTabKey(pane, 'ArrowRight')
  assert.equal(selectedTab(pane), 'Decisions')
  assert.equal(readMarkTimers(env), 0, 'leaving Board cancels the read-mark timer')

  await env.advance(delay * 2)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 2, 'mark stays unchanged after leaving Board')

  await click(button(pane, 'Board'))
  assert.equal(firstNew(pane), '3', 'next visit still shows the divider before #3')
})

test('staying on Board at latest past READ_MARK_DELAY_MS saves readMark and clears divider on next visit', async () => {
  const { env, pane } = await openSwarm([{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'four' }], 2)
  const delay = plugin.READ_MARK_DELAY_MS
  assert.equal(typeof delay, 'number')

  await click(button(pane, 'Board'))
  assert.equal(firstNew(pane), '3')
  await env.advance(delay - 1)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 2, 'still unread 1 ms before delay')

  await env.advance(1)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 4, 'saved once delay elapses')

  await click(button(pane, 'Overview'))
  await click(button(pane, 'Board'))
  assert.equal(absent(pane, '[data-unread-divider]'), true, 'divider gone on next visit')
})

test('arrivals during search or an active Member chip stay unread until cleared at latest past READ_MARK_DELAY_MS', async () => {
  const { env, pane } = await openSwarm(
    [
      { author: 'coordinator', text: 'one' },
      { author: 'impl-1', text: 'two' },
    ],
    2,
  )
  const delay = plugin.READ_MARK_DELAY_MS
  assert.equal(typeof delay, 'number')

  await click(button(pane, 'Board'))
  const search = requireEl(pane, '[data-board-search]')
  await type(search, 'one')
  env.backend.addPost('sw1', { author: 'coordinator', text: 'three' })
  env.backend.addPost('sw1', { author: 'coordinator', text: 'four' })
  await env.tick()
  await env.advance(delay * 2)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 2, 'unread while searching')

  await type(search, '')
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 2, 'waits for delay after clearing search')
  await env.advance(delay)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 4, 'marked read after delay at latest')

  await click(requireEl(pane, '[data-board-filter-toggle]'))
  const chip = requireEl(pane, '[data-member-chip="impl-1"]')
  await click(chip)
  env.backend.addPost('sw1', { author: 'verifier', text: 'five' })
  await env.tick()
  await env.advance(delay * 2)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 4, 'unread while Member chip filter is active')

  await click(chip)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 4, 'waits for delay after clearing Member chip')
  await env.advance(delay)
  assert.equal(env.ctx.storage.get(readMarkKey(), null), 5, 'marked read after delay')
})

for (const [label, cancel] of [
  ['leaving Board', async ({ pane }) => click(button(pane, 'Overview'))],
  ['hiding the pane', async ({ env }) => act(async () => env.fake.pane(PANE_ID).set(false))],
  ['hiding the document', async () => setDocumentHidden(true)],
  ['unloading the plugin', async ({ env }) => env.unload()],
]) {
  test(`${label} before READ_MARK_DELAY_MS cancels the timer and never writes readMark`, async () => {
    const { env, pane } = await openSwarm([{ text: 'one' }, { text: 'two' }, { text: 'three' }], 2)
    const delay = plugin.READ_MARK_DELAY_MS
    assert.equal(typeof delay, 'number')

    await click(button(pane, 'Board'))
    assert.equal(readMarkTimers(env), 1, 'timer scheduled on open')
    await env.advance(Math.max(1, Math.floor(delay / 2)))
    assert.equal(env.ctx.storage.get(readMarkKey(), null), 2)

    await cancel({ env, pane })
    assert.equal(readMarkTimers(env), 0, `0 live read-mark timers after ${label}`)
    await env.advance(delay * 2)
    assert.equal(env.ctx.storage.get(readMarkKey(), null), 2, `mark never written after ${label}`)
  })
}
