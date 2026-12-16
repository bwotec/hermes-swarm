// Shared helpers for #seq jump desktop tests. Never pass a DOM node to any assert.*.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, act, button, cleanup, click, fakeFeedLayout, member, openPane, scrollFeed, settle, setup, textOf } from './harness.mjs'

export const { READ_MARK_DELAY_MS, postSegments } = await import(pathToFileURL(PLUGIN_PATH).href)

export const ROSTER = [
  member('coordinator', { role: 'coordinator' }),
  member('impl-1'),
  member('verifier', { role: 'verifier' }),
]

const openedEnvs = []
const restorers = []

export const onTeardown = (fn) => restorers.push(fn)

export async function teardown() {
  for (const fn of restorers.splice(0).reverse()) await fn()
  await cleanup()
  for (const env of openedEnvs.splice(0).reverse()) env.unload()
}

export function req(root, selector) {
  const node = root.querySelector(selector)
  if (!node) throw new Error(`missing ${selector}`)
  return node
}

export const makePosts = (count, special = null) =>
  Array.from({ length: count }, (_, i) => {
    const seq = i + 1
    return special?.(seq) ?? { author: seq % 2 === 1 ? 'coordinator' : 'impl-1', text: `post ${seq}` }
  })

export const httpErr = (status, code = 'error', message = 'failed') =>
  Object.assign(new Error(`${status} ${code}: ${message}`), { status, body: { detail: { code, message } } })

export async function openSwarm(spec = {}, { layout = null, swarms = null, title = /Ship/, ...options } = {}) {
  if (layout) fakeFeedLayout(layout)
  const list = swarms ?? [{ id: 'sw1', title: 'Ship', members: ROSTER, ...spec }]
  const env = await setup({ ...options, swarms: list })
  openedEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, title))
  await env.tick()
  return { env, pane }
}

export async function openBoard(spec = {}, opts = {}) {
  const res = await openSwarm(spec, opts)
  await click(req(res.pane, '[data-tab="board"]'))
  return res
}

export const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
export const beforeSeqs = (env) =>
  messagesCalls(env).map((p) => Number(new URL(p, 'http://plugin.invalid').searchParams.get('before_seq')))
export const shownSeqs = (pane) =>
  [...pane.querySelectorAll('[data-board-feed] article[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))

export function activeInfo(pane) {
  const a = document.activeElement
  const feed = pane.querySelector('[data-board-feed]')
  return {
    tag: a?.tagName ?? null,
    seq: a?.getAttribute?.('data-seq') ?? null,
    inFeed: Boolean(a && feed?.contains(a)),
    scopeBar: Boolean(a?.hasAttribute?.('data-board-scope-bar')),
    search: Boolean(a?.hasAttribute?.('data-board-search')),
    jumpAction: Boolean(a?.hasAttribute?.('data-board-jump-action')),
  }
}

export function assertLanded(pane, seq, label = `#${seq}`) {
  const tabSelected = pane.querySelector('[data-tab="board"]')?.getAttribute('aria-selected') ?? null
  const post = pane.querySelector(`[data-board-feed] article[data-seq="${seq}"]`)
  const active = activeInfo(pane)
  assert.deepEqual(
    { tabSelected, mounted: post !== null, focused: post?.getAttribute('data-focused') ?? null, tag: active.tag, seq: active.seq, inFeed: active.inFeed },
    { tabSelected: 'true', mounted: true, focused: 'true', tag: 'ARTICLE', seq: String(seq), inFeed: true },
    `${label}: expected Board focused on article #${seq}`,
  )
}

export function jumpNotice(pane) {
  const notice = pane.querySelector('[data-board-jump-notice]')
  if (!notice) return { present: false, role: null, text: '', actionText: null, actionCount: 0 }
  const statusEl = notice.querySelector('[role="status"]') ?? (notice.getAttribute('role') === 'status' ? notice : null)
  const actionEl = notice.querySelector('[data-board-jump-action]')
  return {
    present: true,
    role: statusEl?.getAttribute('role') ?? null,
    text: textOf(statusEl),
    actionText: actionEl ? textOf(actionEl) : null,
    actionCount: notice.querySelectorAll('button').length,
  }
}

export function assertNotice(pane, text, actionText = null, label = text) {
  assert.deepEqual(
    jumpNotice(pane),
    { present: true, role: 'status', text, actionText, actionCount: actionText === null ? 0 : 1 },
    label,
  )
}

export function holdMessages(env, predicate = () => true) {
  const orig = env.backend.handle.bind(env.backend)
  const held = []
  let active = true
  const ctrl = {
    get hold() { return active },
    set hold(v) { active = Boolean(v) },
    count: () => held.length,
    seqs: () => held.map((h) => h.beforeSeq),
    async releaseNext() { const item = held.shift(); if (item) item.resolve(); await settle() },
    async releaseAll() { for (const item of held.splice(0)) item.resolve(); await settle() },
    async rejectAll(err) { for (const item of held.splice(0)) item.reject(err); await settle() },
    restore() { active = false; env.backend.handle = orig },
  }
  env.backend.handle = (p, opts) => {
    if (active && p.includes('/messages') && predicate(p, opts)) {
      const beforeSeq = Number(new URL(p, 'http://plugin.invalid').searchParams.get('before_seq'))
      return new Promise((resolve, reject) => {
        held.push({ beforeSeq, resolve: () => Promise.resolve().then(() => orig(p, opts)).then(resolve, reject), reject })
      })
    }
    return orig(p, opts)
  }
  onTeardown(async () => { ctrl.restore(); await ctrl.releaseAll() })
  return ctrl
}

export async function readerInput(pane, kind = 'wheel') {
  const feed = req(pane, '[data-board-feed]')
  const Ctor =
    kind === 'pointerdown'
      ? (window.PointerEvent ?? window.MouseEvent)
      : kind === 'wheel'
        ? (window.WheelEvent ?? window.Event)
        : window.Event
  await act(async () => {
    feed.dispatchEvent(new Ctor(kind, { bubbles: true }))
  })
}

export async function readerScrollFeed(pane, top, kind = 'wheel') {
  await readerInput(pane, kind)
  await scrollFeed(pane, top)
}

export async function trackUnhandled(fn) {
  const errors = []
  const onReject = (reason) => errors.push(String(reason?.message ?? reason))
  process.on('unhandledRejection', onReject)
  try { await fn(); await settle() } finally { process.off('unhandledRejection', onReject) }
  return errors
}
