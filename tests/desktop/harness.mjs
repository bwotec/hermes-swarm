// Test harness for desktop/plugin.js: maps `@hermes/plugin-sdk` to ./fake-sdk.mjs and `react` to
// the React that Hermes Desktop itself ships, mounts contributions with react-dom in jsdom, and
// provides a fake plugin `ctx` plus a fake backend that follows swarm_board/api/handlers.py.
import { existsSync, readdirSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import './dom-assert-guard.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const REPO = path.resolve(here, '../..')
export const PLUGIN_PATH = path.join(REPO, 'desktop', 'plugin.js')

// Prerequisites: a Hermes Desktop tree (apps/desktop) with its node_modules (react, react-dom,
// jsdom), its sources (src/styles.css, src/themes/context.tsx) and its built CSS (dist/assets).
export const DESKTOP_DIR = process.env.SWARM_BOARD_DESKTOP_DIR || '/usr/local/lib/hermes-agent/apps/desktop'
const NODE_MODULES = process.env.SWARM_BOARD_DESKTOP_NODE_MODULES || path.join(DESKTOP_DIR, 'node_modules')
const requireFromDesktop = createRequire(path.join(NODE_MODULES, 'swarm-board-tests.cjs'))
/** Desktop sources, read for the theme-variable checks. */
export const DESKTOP_SRC = path.join(DESKTOP_DIR, 'src')
/** The built Desktop CSS, the only proof that a CSS variable exists at runtime. */
export const DESKTOP_CSS_DIR = path.join(DESKTOP_DIR, 'dist', 'assets')

let reactPath
let ReactDOMClient
let JSDOM
const missing = []
try {
  reactPath = requireFromDesktop.resolve('react')
  requireFromDesktop.resolve('react-dom/client')
  ;({ JSDOM } = requireFromDesktop('jsdom'))
} catch (error) {
  missing.push(`react, react-dom and jsdom in ${NODE_MODULES} (${error.message.split('\n')[0]})`)
}
for (const file of [path.join(DESKTOP_SRC, 'styles.css'), path.join(DESKTOP_SRC, 'themes', 'context.tsx')]) {
  if (!existsSync(file)) missing.push(file)
}
if (!existsSync(DESKTOP_CSS_DIR) || !readdirSync(DESKTOP_CSS_DIR).some((name) => name.endsWith('.css'))) {
  missing.push(`built CSS in ${DESKTOP_CSS_DIR}`)
}
if (missing.length) {
  throw new Error(
    `Desktop tests need a Hermes Desktop tree. Missing: ${missing.join('; ')}. ` +
      'Point SWARM_BOARD_DESKTOP_DIR at an apps/desktop directory that holds node_modules, src and dist ' +
      '(SWARM_BOARD_DESKTOP_NODE_MODULES overrides node_modules alone), and SWARM_BOARD_NODE at a ' +
      'Node binary for scripts/check.sh (default /usr/local/bin/node).',
  )
}

const FAKE_SDK_URL = pathToFileURL(path.join(here, 'fake-sdk.mjs')).href
const REACT_URL = pathToFileURL(reactPath).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@hermes/plugin-sdk') return { url: FAKE_SDK_URL, shortCircuit: true }
    if (specifier === 'react') return { url: REACT_URL, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true })
let documentHidden = false
Object.defineProperty(dom.window.document, 'visibilityState', {
  configurable: true,
  get: () => (documentHidden ? 'hidden' : 'visible'),
})
Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => documentHidden })
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'getComputedStyle']) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? dom.window : dom.window[key],
  })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

export const React = requireFromDesktop('react')
ReactDOMClient = requireFromDesktop('react-dom/client')
export const act = React.act

export async function loadPlugin() {
  const mod = await import(pathToFileURL(PLUGIN_PATH).href)
  return mod.default
}

export async function loadFakeSdk() {
  return import(FAKE_SDK_URL)
}

export async function setDocumentHidden(hidden) {
  documentHidden = hidden
  await act(async () => {
    document.dispatchEvent(new dom.window.Event('visibilitychange'))
  })
}

// -- DOM helpers ------------------------------------------------------------------------------

const mounted = []

export async function mount(node) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = ReactDOMClient.createRoot(container)
  await act(async () => {
    root.render(node)
  })
  mounted.push({ root, container })
  return container
}

/** Unmount one container from `mount`, as the host does when it removes a pane. */
export async function unmount(container) {
  const index = mounted.findIndex((m) => m.container === container)
  if (index < 0) throw new Error('unmount: not a mounted container')
  const [{ root }] = mounted.splice(index, 1)
  await act(async () => root.unmount())
  container.remove()
}

export async function cleanup() {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount())
    container.remove()
  }
  documentHidden = false
  restoreLayout?.()
}

// JSDOM has no layout. `fakeFeedLayout` gives the Board feed (`[data-board-feed]`) a viewport of
// `clientHeight` px, `postHeight` px per child (or folded/unfolded heights when `bodyHeight` is
// given), a clamped `scrollTop`, `getBoundingClientRect` for the feed and its direct children,
// and makes `scrollIntoView` on a post scroll the feed so that post sits at the top.
let restoreLayout = null
export function fakeFeedLayout({ clientHeight = 300, clientWidth, postHeight = 100, lineHeight, bodyHeight, fast = false } = {}) {
  restoreLayout?.()
  let width = clientWidth
  const proto = dom.window.HTMLElement.prototype
  const keys = ['scrollHeight', 'clientHeight', 'clientWidth', 'scrollTop', 'scrollIntoView', 'getBoundingClientRect']
  const saved = keys.map((key) => [
    key,
    Object.getOwnPropertyDescriptor(proto, key) ?? Object.getOwnPropertyDescriptor(dom.window.Element.prototype, key),
  ])
  const tops = new WeakMap()
  const bodies = new WeakMap()
  const isFeed = (el) => el.hasAttribute?.('data-board-feed')
  const isPostBody = (el) => Boolean(el?.hasAttribute?.('data-post-body'))
  const original = Object.fromEntries(saved)
  const postBodyHeight = (el, seqAttr) => {
    const rawSeq = seqAttr !== undefined ? seqAttr : el.closest?.('[data-seq]')?.getAttribute('data-seq')
    const seq = rawSeq != null ? Number(rawSeq) : null
    if (typeof bodyHeight === 'function') {
      const measured = bodyHeight(el, { seq, width, text: el.textContent ?? '' })
      if (measured != null) return Number(measured) || 0
    } else if (typeof bodyHeight === 'number') {
      return bodyHeight
    } else if (bodyHeight && typeof bodyHeight === 'object' && seq != null && Object.hasOwn(bodyHeight, seq)) {
      return Number(bodyHeight[seq]) || 0
    }
    return original.scrollHeight?.get?.call(el) ?? 0
  }
  const postBodyOf = (child) => {
    if (!fast) return child?.querySelector?.('[data-post-body]')
    if (!child) return null
    if (bodies.has(child)) {
      const cached = bodies.get(child)
      if (cached === null ? !child.hasAttribute?.('data-seq') : child.contains(cached)) return cached
    }
    const body = child.querySelector?.('[data-post-body]') ?? null
    bodies.set(child, body)
    return body
  }
  const childHeight = (child) => {
    if (bodyHeight === undefined) return postHeight
    const body = postBodyOf(child)
    if (body) {
      const folded = body.getAttribute('data-folded') === 'true'
      const cap = folded ? parseFloat(body.style?.maxHeight) : NaN
      const visibleBody =
        Number.isFinite(cap) && cap > 0
          ? cap
          : fast
            ? postBodyHeight(body, child.getAttribute?.('data-seq'))
            : postBodyHeight(body)
      return 40 + visibleBody
    }
    return 32
  }
  const contentHeight = (el) => {
    let total = 0
    if (fast) {
      for (let child = el.firstElementChild; child; child = child.nextElementSibling) total += childHeight(child)
    } else {
      for (const child of el.children) total += childHeight(child)
    }
    return total
  }
  const offsetBefore = (feed, target) => {
    let y = 0
    if (fast) {
      for (let child = feed.firstElementChild; child; child = child.nextElementSibling) {
        if (child === target) return y
        y += childHeight(child)
      }
      return -1
    }
    for (const child of feed.children) {
      if (child === target) return y
      y += childHeight(child)
    }
    return -1
  }
  const maxTop = (el) => Math.max(0, contentHeight(el) - clientHeight)
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get() {
      if (isFeed(this)) return contentHeight(this)
      if (bodyHeight !== undefined && isPostBody(this)) return postBodyHeight(this)
      return original.scrollHeight?.get?.call(this) ?? 0
    },
  })
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get() {
      return isFeed(this) ? clientHeight : (original.clientHeight?.get?.call(this) ?? 0)
    },
  })
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get() {
      return isFeed(this) && width !== undefined ? width : (original.clientWidth?.get?.call(this) ?? 0)
    },
  })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get() {
      return isFeed(this) ? Math.min(maxTop(this), tops.get(this) ?? 0) : 0
    },
    set(value) {
      if (isFeed(this)) tops.set(this, Math.min(maxTop(this), Math.max(0, Number(value) || 0)))
    },
  })
  proto.scrollIntoView = function scrollIntoView() {
    const feed = this.closest?.('[data-board-feed]')
    if (!feed) return
    const y = offsetBefore(feed, this)
    feed.scrollTop = y >= 0 ? y : 0
    feed.dispatchEvent(new dom.window.Event('scroll'))
  }
  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (isFeed(this)) {
      return {
        top: 0,
        bottom: clientHeight,
        left: 0,
        right: width ?? 0,
        width: width ?? 0,
        height: clientHeight,
        x: 0,
        y: 0,
      }
    }
    if (this.parentElement && isFeed(this.parentElement)) {
      const y = offsetBefore(this.parentElement, this)
      const h = childHeight(this)
      const top = (y >= 0 ? y : 0) - this.parentElement.scrollTop
      return { top, bottom: top + h, left: 0, right: width ?? 0, width: width ?? 0, height: h, x: 0, y: top }
    }
    return (
      original.getBoundingClientRect?.value?.call(this) ?? {
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
      }
    )
  }
  const origWindowGetComputedStyle = dom.window.getComputedStyle
  const origGlobalGetComputedStyle = globalThis.getComputedStyle
  if (lineHeight !== undefined) {
    const lh =
      typeof lineHeight === 'number'
        ? `${lineHeight}px`
        : /^\d+(\.\d+)?$/.test(String(lineHeight).trim())
          ? `${String(lineHeight).trim()}px`
          : String(lineHeight)
    const wrappedGetComputedStyle = function getComputedStyle(el, pseudo) {
      const style = origWindowGetComputedStyle.call(dom.window, el, pseudo)
      if (!isPostBody(el)) return style
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'lineHeight') return lh
          if (prop === 'getPropertyValue') {
            return (name) => (name === 'line-height' ? lh : target.getPropertyValue(name))
          }
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    dom.window.getComputedStyle = wrappedGetComputedStyle
    globalThis.getComputedStyle = wrappedGetComputedStyle
  }
  restoreLayout = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, key, descriptor)
      else delete proto[key]
    }
    if (lineHeight !== undefined) {
      dom.window.getComputedStyle = origWindowGetComputedStyle
      globalThis.getComputedStyle = origGlobalGetComputedStyle
    }
    restoreLayout = null
  }
  return {
    setWidth(next) {
      width = next
    },
  }
}

/** Scroll the Board feed as the viewer would, firing the scroll event. */
export async function scrollFeed(container, top) {
  const feed = container.querySelector('[data-board-feed]')
  await act(async () => {
    feed.scrollTop = top
    feed.dispatchEvent(new dom.window.Event('scroll'))
  })
}

/** No element under `root` matches `selector`. A boolean, so a failing assert never prints a DOM node. */
export const absent = (root, selector) => root.querySelector(selector) === null

export const textOf = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '')

export function buttons(container) {
  return [...container.querySelectorAll('button')]
}

/** A button's name for `button` / `hasButton`: its text, or a tab's label without its count. */
const nameOf = (b) => textOf(b.querySelector('[data-tab-label]') ?? b)

/** The button whose visible text equals (or, with a RegExp, matches) `label`; throws if absent. */
export function button(container, label) {
  const found = buttons(container).find((b) =>
    label instanceof RegExp ? label.test(nameOf(b)) : nameOf(b) === label,
  )
  if (!found) {
    throw new Error(`no button ${label}; buttons: ${buttons(container).map(textOf).join(' | ')}`)
  }
  return found
}

export function hasButton(container, label) {
  return buttons(container).some((b) => (label instanceof RegExp ? label.test(nameOf(b)) : nameOf(b) === label))
}

export async function click(el) {
  await act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

export async function select(el, value) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(el, value)
    el.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
}

export async function type(el, value) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    setter.call(el, value)
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    el.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await settle()
}

export async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setImmediate(resolve))
    })
  }
}

// -- fake plugin ctx --------------------------------------------------------------------------

export function makeCtx(backend) {
  const calls = []
  const intervals = []
  const timeouts = []
  const disposers = []
  const listeners = []
  const contributions = []
  const store = new Map()
  let now = 0
  const ctx = {
    source: 'plugin:swarm-board',
    register(contribution) {
      contributions.push(contribution)
      return () => {}
    },
    registerMany(list) {
      contributions.push(...list)
      return () => {}
    },
    onDispose(fn) {
      disposers.push(fn)
    },
    setInterval(fn, ms) {
      const timer = { fn, ms, live: true }
      intervals.push(timer)
      return () => {
        timer.live = false
      }
    },
    setTimeout(fn, ms) {
      const timer = { fn, ms, at: now + Math.max(0, Number(ms) || 0), live: true }
      timeouts.push(timer)
      return () => {
        timer.live = false
      }
    },
    addEventListener(target, type, listener, options) {
      target.addEventListener(type, listener, options)
      const record = { target, type, listener, options, live: true }
      listeners.push(record)
      return () => {
        if (record.live) target.removeEventListener(type, listener, options)
        record.live = false
      }
    },
    async rest(requestPath, opts) {
      calls.push({ path: requestPath, opts })
      return structuredClone(await backend.handle(requestPath, opts))
    },
    socket() {
      throw new Error('fake ctx: the plugin must not depend on ctx.socket')
    },
    storage: {
      get: (key, fallback) => (store.has(key) ? structuredClone(store.get(key)) : fallback),
      set: (key, value) => store.set(key, structuredClone(value)),
      remove: (key) => store.delete(key),
    },
    i18n: {
      register: () => () => {},
      t: (key) => key,
      onLocaleChange: () => () => {},
      registerAppLocale: () => () => {},
    },
    os: { writeClipboard: async () => true },
  }
  const fakeCtx = {
    ctx,
    calls,
    contributions,
    contribution(area) {
      const found = contributions.find((c) => c.area === area)
      if (!found) throw new Error(`no contribution in ${area}`)
      return found
    },
    paths: () => calls.map((c) => c.path),
    clearCalls: () => calls.splice(0),
    liveIntervals: () => intervals.filter((t) => t.live),
    liveTimeouts: () => timeouts.filter((t) => t.live),
    liveListeners: () => listeners.filter((l) => l.live),
    /** How many timers the plugin ever asked ctx for. */
    timersCreated: () => intervals.length + timeouts.length,
    /** Run every pending timeout once, then every live interval once, as the host clock would. */
    async tick() {
      await act(async () => {
        for (const timer of timeouts.filter((t) => t.live)) {
          timer.live = false
          await timer.fn()
        }
        for (const timer of intervals.filter((t) => t.live)) await timer.fn()
      })
      await settle()
    },
    /** Advance the virtual clock by `ms` and fire every live timeout due by then, earliest first. */
    async advance(ms) {
      const target = now + Math.max(0, Number(ms) || 0)
      await act(async () => {
        for (;;) {
          const due = timeouts.filter((t) => t.live && t.at <= target).sort((a, b) => a.at - b.at)
          if (!due.length) break
          const timer = due[0]
          now = Math.max(now, timer.at)
          timer.live = false
          await timer.fn()
        }
        now = target
      })
      await settle()
    },
    /** What the host does on unload/disable: clear scoped timers and listeners, run disposers. */
    unload() {
      for (const timer of [...intervals, ...timeouts]) timer.live = false
      for (const record of listeners) {
        if (record.live) record.target.removeEventListener(record.type, record.listener, record.options)
        record.live = false
      }
      for (const fn of disposers.splice(0)) fn()
    },
  }
  return fakeCtx
}

// -- fake backend (mirrors swarm_board/api/handlers.py) ---------------------------------------

const STATUSES = ['done', 'review', 'working', 'needs_attention', 'idle', 'queued']

/** The API's `stall_episode`: one opaque key per (last activity, reason, evidence post), null when not stalled. */
const stallEpisode = (stall) =>
  stall?.stalled ? `ep:${stall.last_activity_at ?? ''}:${stall.reason ?? ''}:${stall.evidence_seq ?? ''}` : null

function httpError(status, code, message) {
  const error = new Error(`${status} ${code}: ${message}`)
  error.status = status
  error.body = { detail: { code, message } }
  return error
}

export function member(name, overrides = {}) {
  return {
    name,
    role: 'worker',
    run_state: 'running',
    status: 'working',
    rule: 'run_state == running',
    unread_mentions: 0,
    last_post_seq: null,
    ...overrides,
  }
}

/** One Run of `member` for a Swarm spec's `runs` (MemberRunRecord in swarm_board/core/models.py). */
export function run(memberName, overrides = {}) {
  return { member: memberName, ended_at: null, end_status: null, ended_with_unread: false, ...overrides }
}

const runRecord = (swarmId, id, spec) => ({
  id,
  swarm_id: swarmId,
  subagent_id: null,
  child_session_id: null,
  delegation_id: null,
  started_at: 1_800_000_000 + id,
  summary_redacted: null,
  ...spec,
})

/** The roster row the detail route serializes (MemberRecord). */
const memberRecord = (swarmId, m) => ({
  swarm_id: swarmId,
  name: m.name,
  role: m.role,
  option_hint: m.option_hint ?? null,
  workspace_policy: 'inherit',
  owned_paths: [],
  brief_seq: null,
  run_state: m.run_state,
  subagent_id: m.subagent_id ?? null,
  child_session_id: m.child_session_id ?? null,
  killed_at: m.killed_at ?? null,
  created_at: 1_800_000_000,
  updated_at: 1_800_000_000,
})

/** The Overview row the detail route serializes (MemberOverview in swarm_board/core/projection.py). */
const overviewRow = (m) => ({
  name: m.name,
  role: m.role,
  run_state: m.run_state,
  status: m.status,
  rule: m.rule,
  unread_mentions: m.unread_mentions,
  last_post_seq: m.last_post_seq,
  waiting_on: m.waiting_on ?? [],
  last_post_preview: m.last_post_preview ?? null,
  run_open_since: m.run_open_since ?? null,
  reason: m.reason ?? null,
  evidence_seq: m.evidence_seq ?? null,
  next_actor: m.next_actor ?? null,
})

// -- fake gateway (mirrors the `session.transcript` wire contract) ----------------------------

const TRANSCRIPT_FIELDS = new Set(['session_id', 'subagent_id', 'cursor', 'limit', 'order', 'inline_images', 'profile'])

/** A JSON-RPC refusal as `host.request` rejects with it (JsonRpcGatewayError: message, code, data). */
export function rpcRefusal(reason) {
  return Object.assign(new Error(reason), { name: 'JsonRpcGatewayError', code: 4001, data: { reason } })
}

/**
 * `session.transcript` for the children of one Lead session, order `oldest`: the first page answers
 * `reset: true`, `next_cursor` stays non-null at the tail, a cursor is bound to its session, child
 * and order, an unknown child is `available: false`, another session is `4001 not_found`.
 */
export function fakeGateway({ sessionId = 'lead-session' } = {}) {
  const children = new Map()
  let refusal = null
  let waiting = null
  const unavailable = (subagentId) => ({
    session_id: sessionId,
    rows: [],
    next_cursor: null,
    reset: true,
    subagent_id: subagentId,
    available: false,
    running: false,
    child_session_id: null,
  })
  const gateway = {
    sessionId,
    child(subagentId, { rows = [], running = true } = {}) {
      children.set(subagentId, { rows: [...rows], running, restart: false })
      return gateway
    },
    append(subagentId, ...rows) {
      children.get(subagentId).rows.push(...rows)
    },
    finish(subagentId) {
      children.get(subagentId).running = false
    },
    /** The child's rows are now `rows`; its next answer starts over with `reset: true`. */
    replace(subagentId, rows) {
      Object.assign(children.get(subagentId), { rows: [...rows], restart: true })
    },
    /** The gateway no longer knows this child: it answers `available: false`. */
    drop(subagentId) {
      children.delete(subagentId)
    },
    /** Every later answer is this 4001 refusal (null to stop). */
    refuse(reason) {
      refusal = reason
    },
    /** Hold every answer (computed when its request arrives) until `release()`, to deliver it late. */
    hold() {
      waiting = []
    },
    /** Deliver the held answers, oldest first, or newest first with `{ newestFirst: true }`. */
    async release({ newestFirst = false } = {}) {
      const held = waiting ?? []
      waiting = null
      for (const go of newestFirst ? [...held].reverse() : held) {
        go()
        await settle()
      }
      await settle()
    },
    async handle(method, params) {
      const outcome = (async () => gateway.answer(method, params))().then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      if (waiting) await new Promise((go) => waiting.push(go))
      const { value, error } = await outcome
      if (error) throw error
      return value
    },
    answer(method, params) {
      if (method !== 'session.transcript') throw Object.assign(new Error('method not found'), { code: -32601 })
      const { session_id: session, subagent_id: subagentId, cursor = null, limit = 100, order = 'oldest' } = params
      if (
        Object.keys(params).some((key) => !TRANSCRIPT_FIELDS.has(key)) ||
        typeof session !== 'string' ||
        !session ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500 ||
        !['oldest', 'latest'].includes(order) ||
        !(cursor === null || typeof cursor === 'string')
      ) {
        throw rpcRefusal('invalid_params')
      }
      if (refusal) throw rpcRefusal(refusal)
      if (session !== sessionId) throw rpcRefusal('not_found')
      const child = children.get(subagentId)
      if (!child) return unavailable(subagentId)
      const bound = `cursor:${session}:${subagentId}:${order}:`
      if (cursor !== null && !cursor.startsWith(bound)) throw rpcRefusal('invalid_params')
      let start = cursor === null ? 0 : Number(cursor.slice(bound.length))
      let reset = cursor === null
      if (child.restart) {
        child.restart = false
        start = 0
        reset = true
      }
      const rows = child.rows.slice(start, start + limit)
      return {
        session_id: session,
        rows,
        next_cursor: `${bound}${start + rows.length}`,
        reset,
        subagent_id: subagentId,
        available: true,
        running: child.running,
        child_session_id: `child-of-${subagentId}`,
      }
    },
  }
  return gateway
}

export function fakeBackend({ language = 'auto', hermesLanguage = null, swarms = [] } = {}) {
  const state = new Map()
  const backend = {
    language,
    hermesLanguage,
    failNext: null,
    addSwarm(spec) {
      const swarm = {
        id: spec.id,
        title: spec.title ?? spec.id,
        state: spec.state ?? 'active',
        goal: spec.goal ?? null,
        plan: spec.plan ?? {},
        members: spec.members ?? [],
        runs: (spec.runs ?? []).map((run, i) => runRecord(spec.id, i + 1, run)),
        leadSessionId: spec.lead_session_id ?? 'lead-session',
        // Derived by the API from a read-only lookup of the Lead session: true, false or null.
        leadEnded: spec.lead_ended === undefined ? false : spec.lead_ended,
        posts: [],
        audit: spec.audit ?? [],
        rev: 1,
        stall: spec.stall ?? {
          stalled: false,
          reason: null,
          idle_seconds: 0,
          threshold_seconds: 600,
          last_activity_at: 1_800_000_000,
        },
        created_at: 1_800_000_000,
        updated_at: 1_800_000_000,
        closed_at: null,
      }
      state.set(swarm.id, swarm)
      for (const post of spec.posts ?? []) backend.addPost(swarm.id, post, { bump: false })
      return swarm
    },
    swarm: (id) => state.get(id),
    addPost(id, post, { bump = true } = {}) {
      const swarm = state.get(id)
      const seq = swarm.posts.length + 1
      const text = post.text ?? `post ${seq}`
      const mentions = post.mentions ?? [...text.matchAll(/@([\w-]+)/g)].map((m) => m[1]).filter((n) => n !== 'all')
      swarm.posts.push({
        swarm_id: id,
        seq,
        author: post.author ?? 'coordinator',
        kind: post.kind ?? 'post',
        text,
        mentions,
        mention_all: post.mention_all ?? /@all\b/.test(text),
        refs: post.refs ?? [],
        created_at: 1_800_000_000 + seq,
      })
      if (bump) swarm.rev += 1
      return seq
    },
    addPosts(id, count, author = 'coordinator') {
      for (let i = 0; i < count; i += 1) backend.addPost(id, { author })
    },
    setState(id, next) {
      const swarm = state.get(id)
      swarm.state = next
      swarm.closed_at = next === 'active' ? null : 1_800_000_500
      swarm.rev += 1
    },
    setMembers(id, members) {
      const swarm = state.get(id)
      swarm.members = members
      swarm.rev += 1
    },
    removeSwarm(id) {
      state.delete(id)
    },
    setPlan(id, plan) {
      const swarm = state.get(id)
      swarm.plan = plan
      swarm.rev += 1
    },
    setStall(id, stall) {
      Object.assign(state.get(id).stall, stall)
    },
    /** Hermes recorded (true), reopened (false) or lost (null) the Lead session: no rev change. */
    setLeadEnded(id, value) {
      state.get(id).leadEnded = value
    },
    overview(swarm) {
      const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]))
      for (const m of swarm.members) if (m.name !== 'coordinator') counts[m.status] += 1
      return { members: swarm.members.map(overviewRow), counts }
    },
    summary(swarm) {
      const workers = swarm.members.filter((m) => m.name !== 'coordinator')
      return {
        id: swarm.id,
        title: swarm.title,
        state: swarm.state,
        head_seq: swarm.posts.length,
        rev: swarm.rev,
        running_count: workers.filter((m) => m.run_state === 'running').length,
        member_count: workers.length,
        stalled: swarm.stall.stalled,
        reason: swarm.stall.reason ?? null,
        next_actor: swarm.stall.next_actor ?? null,
        needs_you: swarm.stall.needs_you ?? false,
        stall_episode: stallEpisode(swarm.stall),
        lead_ended: swarm.leadEnded,
        needs_attention: workers.filter((m) => m.status === 'needs_attention').length,
        created_at: swarm.created_at,
        updated_at: swarm.updated_at,
        closed_at: swarm.closed_at,
      }
    },
    swarmDto(swarm) {
      return {
        id: swarm.id,
        title: swarm.title,
        goal: swarm.goal,
        state: swarm.state,
        lead_session_id: swarm.leadSessionId,
        lead_conversation_id: 'lead-conversation',
        surface: null,
        profile: 'default',
        head_seq: swarm.posts.length,
        rev: swarm.rev,
        created_at: swarm.created_at,
        updated_at: swarm.updated_at,
        closed_at: swarm.closed_at,
      }
    },
    detail(swarm, query) {
      const rev = query.get('rev') === null ? null : Number(query.get('rev'))
      const sinceRaw = query.get('since')
      const since = sinceRaw === null ? null : Number(sinceRaw)
      const tailRaw = query.get('tail')
      const tail = tailRaw === null ? 200 : Math.min(Number(tailRaw), 200)
      const head = swarm.posts.length
      const derived = {
        overview: backend.overview(swarm),
        stall: { ...swarm.stall },
        stall_episode: stallEpisode(swarm.stall),
        lead_ended: swarm.leadEnded,
      }
      if (rev === swarm.rev && (since === null || since >= head)) {
        return { id: swarm.id, rev: swarm.rev, unchanged: true, ...derived }
      }
      if (since !== null && since > head) {
        return backend.detail(swarm, new URLSearchParams({ tail: String(tail) }))
      }
      let messages
      let hasMore
      if (since === null) {
        messages = tail === 0 ? [] : swarm.posts.slice(-tail)
        hasMore = swarm.posts.length > messages.length
      } else {
        const after = swarm.posts.filter((p) => p.seq > since)
        messages = after.slice(0, tail)
        hasMore = after.length > messages.length
      }
      return {
        id: swarm.id,
        rev: swarm.rev,
        unchanged: false,
        mode: since === null ? 'full' : 'delta',
        head_seq: head,
        swarm: backend.swarmDto(swarm),
        plan: swarm.plan,
        ...derived,
        members: swarm.members.map((m) => memberRecord(swarm.id, m)),
        runs: swarm.runs,
        messages,
        has_more: hasMore,
      }
    },
    handle(requestPath, opts) {
      if (opts && opts.method && opts.method !== 'GET') {
        throw httpError(405, 'method_not_allowed', 'The Swarm Board API is read-only')
      }
      if (backend.failNext) {
        const failure = backend.failNext
        backend.failNext = null
        throw failure
      }
      const url = new URL(requestPath, 'http://plugin.invalid')
      const parts = url.pathname.split('/').filter(Boolean)
      const query = url.searchParams
      if (parts.length === 1 && parts[0] === 'health') {
        const all = [...state.values()]
        return {
          ok: true,
          plugin: 'swarm-board',
          version: '1.0.0-beta.1',
          db: {
            exists: all.length > 0,
            journal_mode: 'wal',
            foreign_keys: true,
            user_version: 1,
            active_swarms: all.filter((s) => s.state === 'active').length,
            total_swarms: all.length,
          },
          config: {
            independent_completions: false,
            worktree_isolation: false,
            allow_gateway_injection: false,
            stall_minutes: 10,
            language: backend.language,
            hermes_language: backend.hermesLanguage,
          },
        }
      }
      if (parts.length === 1 && parts[0] === 'swarms') {
        const wanted = query.get('state') || 'all'
        const summaries = [...state.values()]
          .filter((s) => wanted === 'all' || s.state === wanted)
          .map((s) => backend.summary(s))
        const token = JSON.stringify([wanted, summaries.map((s) => [s.id, s.rev, s.stalled, s.needs_attention, s.lead_ended, s.stall_episode])])
        if (query.get('rev') === token) return { rev: token, unchanged: true }
        return { rev: token, unchanged: false, state: wanted, swarms: summaries }
      }
      if (parts[0] === 'swarms' && parts.length >= 2) {
        const swarm = state.get(decodeURIComponent(parts[1]))
        if (!swarm) throw httpError(404, 'not_found', `Swarm '${parts[1]}' not found`)
        if (parts.length === 2) return backend.detail(swarm, query)
        if (parts[2] === 'messages') {
          const before = query.get('before_seq') === null ? null : Number(query.get('before_seq'))
          const limit = query.get('limit') === null ? 100 : Number(query.get('limit'))
          const older = swarm.posts.filter((p) => before === null || p.seq < before)
          const page = older.slice(-limit)
          const hasMore = older.length > page.length
          return {
            id: swarm.id,
            rev: swarm.rev,
            head_seq: swarm.posts.length,
            before_seq: before,
            limit,
            messages: page,
            has_more: hasMore,
            next_before_seq: hasMore && page.length ? page[0].seq : null,
          }
        }
        if (parts[2] === 'raw') {
          return {
            id: swarm.id,
            exported_at: 1_800_000_900,
            swarm: backend.swarmDto(swarm),
            plan: swarm.plan,
            members: swarm.members.map((m) => memberRecord(swarm.id, m)),
            runs: swarm.runs,
            cursors: [],
            messages: swarm.posts,
            audit_events: swarm.audit,
          }
        }
      }
      if (parts.length === 1 && parts[0] === 'activity') {
        const id = query.get('swarm_id')
        const swarm = id ? state.get(id) : null
        return { swarm_id: id, limit: 100, events: swarm ? [...swarm.audit].reverse() : [] }
      }
      throw httpError(404, 'not_found', `No route for ${url.pathname}`)
    },
  }
  for (const spec of swarms) backend.addSwarm(spec)
  return backend
}

/** Register the plugin against a fresh fake ctx and backend. */
export async function setup(options = {}) {
  const { fake } = await loadFakeSdk()
  fake.reset()
  const backend = options.backend ?? fakeBackend(options)
  if (options.gateway) fake.gateway = (method, params) => options.gateway.handle(method, params)
  const fakeCtx = makeCtx(backend)
  const plugin = await loadPlugin()
  plugin.register(fakeCtx.ctx)
  return { plugin, backend, fake, ...fakeCtx }
}

/** The Members tab of one Swarm `Ship` (`swarm` holds members, runs, posts); options go to `setup`. */
export async function openMembers({ swarm = {}, ...options } = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, options.language === 'pt-BR' ? 'Membros' : 'Members'))
  return { env, pane }
}

/** The Members tab row of Member `name`, or null. */
export const memberRow = (pane, name) => pane.querySelector(`[data-member-row="${name}"]`)

/** Open the pane through the command palette row and mount what `host.openWorkspace` received. */
export async function openPane(env) {
  const row = env.contribution('palette').data
  await mount(React.createElement(row.icon))
  await act(async () => {
    row.run()
  })
  await env.tick()
  const workspace = env.fake.lastWorkspace()
  if (!workspace) throw new Error('the palette row did not open a workspace')
  const pane = await mount(workspace.options.render())
  await env.tick()
  return pane
}
