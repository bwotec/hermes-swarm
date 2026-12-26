// Shared helpers for the Board post header tests.
import { button, cleanup, click, member, openPane, setup } from './harness.mjs'

export const roster = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

/** Handles that do not end in a number, so the route shows each of them. */
export const namedRecipients = (count) =>
  Array.from({ length: count }, (_, i) => `m-${String(i + 1).padStart(2, '0')}-x`)

export function el(root, selector) {
  const node = root.querySelector(selector)
  if (!node) throw new Error(`missing ${selector}`)
  return node
}

export const postOf = (pane, seq) => el(pane, `[data-seq="${seq}"]`)

export async function openBoard(posts, { language = 'en', members = roster, mutatePosts, now } = {}) {
  const env = await setup({ language, now, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  mutatePosts?.(env.backend.swarm('sw1').posts)
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane, feed: el(pane, '[data-board-feed]') }
}

export const cleanupHeader = cleanup
