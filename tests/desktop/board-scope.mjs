// Helpers for driving the Board scope controls in desktop tests.
import assert from 'node:assert/strict'

import { absent, click } from './harness.mjs'

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

/** Opens one of the panel's lists: `either`, `to`, `muted` or `from`. */
export const openScopeList = (root, list) => click(requireEl(root, `[data-board-list="${list}"]`))

/** The posts of one Member in one direction only, as one choice: any other pick is taken off. */
export async function setMemberScope(root, member, kind) {
  await pickMember(root, member, kind)
  const chosen = requireEl(root, `[data-board-list="${kind}"] [data-board-list-value]`).textContent
  assert.equal(chosen, `@${member}`, `the list "${kind}" has chosen the Member`)
}

async function pickMember(root, member, kind) {
  await openScopeList(root, kind)
  const chip = requireEl(root, `[data-member-chip="${member}"]`)
  if (chip.getAttribute('aria-pressed') !== 'true') await click(chip)
  if (kind === 'either') return
  const other = kind === 'to' ? 'from'
    : 'to'
  await openScopeList(root, other)
  const anyone = requireEl(root, '[data-board-anyone]')
  if (anyone.getAttribute('aria-pressed') !== 'true') await click(anyone)
  await openScopeList(root, kind)
}

/** Keeps the Member of the open list's pressed chip and changes only its direction. */
export async function setScopeKind(root, kind) {
  const chip = requireEl(root, '[data-member-chip][aria-pressed="true"]')
  await setMemberScope(root, chip.getAttribute('data-member-chip'), kind)
}

export async function setScopeFrom(root, member) {
  await setMemberScope(root, member, 'from')
}

export async function setScopeTo(root, member) {
  await setMemberScope(root, member, 'to')
}

export async function clearScopeByChip(root, member) {
  const selector = member ? `[data-member-chip="${member}"]` : '[data-member-chip][aria-pressed="true"]'
  const chip = requireEl(root, selector)
  if (chip.getAttribute('aria-pressed') !== 'true') {
    throw new Error(`member chip is not pressed: ${selector}`)
  }
  await click(chip)
}

export const scopeBarCleared = (root) => absent(root, '[data-board-scope-bar]')

export function assertNoScopeBar(root) {
  assert.equal(scopeBarCleared(root), true, 'expected no [data-board-scope-bar]')
}
