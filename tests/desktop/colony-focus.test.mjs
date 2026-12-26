// Colony map keyboard focus ring and return focus on card close.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, member, openPane, setup } from './harness.mjs'

afterEach(cleanup)

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

const members = [
  member('coordinator', { role: 'coordinator', status: 'working' }),
  member('impl-1', { status: 'working', option_hint: 'code' }),
  member('impl-2', { status: 'done', run_state: 'stopped', option_hint: 'review' }),
]

const plan = {
  goal: 'Colony keyboard focus',
  threads: [
    { title: 'Focus ring', tasks: [{ title: 'Draw ring', owner: 'impl-1' }] },
    { title: 'Return focus', tasks: [{ title: 'Restore button', owner: 'impl-2' }] },
  ],
}

async function openColony() {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members, plan }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Graph'))
  return { env, pane }
}

test('C1: [data-colony-focus] draws on a cell hex only while its [data-colony-cell-btn] has focus', async () => {
  const { pane } = await openColony()
  assert.equal(absent(pane, '[data-colony-focus]'), true, 'no focus mark before any cell button is focused')

  const t0Btn = requireEl(pane, '[data-colony-cell-btn="job:Coder"]')
  await act(async () => {
    t0Btn.focus()
  })
  assert.equal(absent(pane, '[data-colony-focus="job:Coder"]'), false, 'focus mark appears on focused job cell')
  assert.equal(absent(pane, '[data-colony-focus="hub"]'), true)
  assert.equal(absent(pane, '[data-colony-focus="job:Reviewer"]'), true)
  const focusCount1 = pane.querySelectorAll('[data-colony-focus]').length
  assert.equal(focusCount1, 1)
  const focusMark = requireEl(pane, '[data-colony-focus="job:Coder"]')
  const cellPoly = requireEl(requireEl(pane, '[data-colony-cell="job:Coder"]'), 'polygon')
  assert.equal(focusMark.getAttribute('fill'), 'none', 'focus mark is an outline, not filled')
  assert.notEqual(focusMark.getAttribute('points'), cellPoly.getAttribute('points'), 'focus mark differs from outer hex')
  assert.match(focusMark.getAttribute('stroke') ?? '', /^var\(--/, 'focus mark stroke uses a theme variable')
  assert.equal(focusMark.closest('[data-colony-map]') !== null, true)

  const hubBtn = requireEl(pane, '[data-colony-cell-btn="hub"]')
  await act(async () => {
    hubBtn.focus()
  })
  assert.equal(absent(pane, '[data-colony-focus="hub"]'), false, 'focus mark moves to focused hub cell')
  assert.equal(absent(pane, '[data-colony-focus="job:Coder"]'), true)
  const focusCount2 = pane.querySelectorAll('[data-colony-focus]').length
  assert.equal(focusCount2, 1)

  await act(async () => {
    hubBtn.blur()
  })
  assert.equal(absent(pane, '[data-colony-focus]'), true, 'focus mark clears on blur')
})

test('C2: closing [data-colony-card] via its close button returns focus to that cell [data-colony-cell-btn]', async () => {
  const { pane } = await openColony()

  for (const id of ['job:Coder', 'hub']) {
    const cellBtn = requireEl(pane, `[data-colony-cell-btn="${id}"]`)
    await act(async () => {
      cellBtn.focus()
    })
    await click(cellBtn)
    const card = requireEl(pane, `[data-colony-card="${id}"]`)
    assert.equal(cellBtn.getAttribute('aria-pressed'), 'true')

    const closeBtn = button(card, '✕')
    await act(async () => {
      closeBtn.focus()
    })
    assert.equal(document.activeElement === closeBtn, true, 'close button holds focus before closing')

    await click(closeBtn)
    assert.equal(absent(pane, '[data-colony-card]'), true, `${id} card closed`)
    assert.equal(cellBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(document.activeElement === cellBtn, true, `closing ${id} card restores focus to its cell button`)
    assert.equal(document.activeElement?.getAttribute('data-colony-cell-btn'), id)
    assert.equal(absent(pane, `[data-colony-focus="${id}"]`), false, `focus mark returns on ${id}`)
  }
})
