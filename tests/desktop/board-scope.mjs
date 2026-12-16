// Helpers for driving the Board scope controls in desktop tests.
import assert from 'node:assert/strict'

import { absent, click, select, settle } from './harness.mjs'

function requireEl(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

async function setMemberScope(root, member, kind) {
  const chip = requireEl(root, `[data-member-chip="${member}"]`)
  if (chip.getAttribute('aria-pressed') !== 'true') await click(chip)
  const kindSelect = requireEl(root, 'select[data-board-scope-kind]')
  await select(kindSelect, kind)
  await settle()
  if (kindSelect.value !== kind) {
    throw new Error(`select[data-board-scope-kind] did not select "${kind}" (got "${kindSelect.value}")`)
  }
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
