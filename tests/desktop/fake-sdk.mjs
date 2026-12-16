// Thin fake of `@hermes/plugin-sdk` for `node --test`: only the members desktop/plugin.js uses,
// shaped like apps/desktop/src/sdk/index.ts, plus a `fake` handle tests use to steer and inspect it.
import * as React from 'react'

const h = React.createElement

export const COMPOSER_AREAS = { actions: 'composer.actions', top: 'composer.top' }
export const STATUSBAR_AREAS = { left: 'statusBar.left', right: 'statusBar.right' }
export const TRANSCRIPT_DIRECTIVE_AREA = 'transcript.directives'
export const PALETTE_AREA = 'palette'

// nanostores-like atom: `subscribe` calls the listener at once, like nanostores does.
function atom(value) {
  const listeners = new Set()
  return {
    get: () => value,
    set(next) {
      value = next
      for (const fn of [...listeners]) fn(value)
    },
    subscribe(fn) {
      listeners.add(fn)
      fn(value)
      return () => listeners.delete(fn)
    },
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

const paneAtoms = new Map()
const locale = atom('en')
const profile = atom('default')
const connectionId = atom(null)
const focusedSessionOwner = atom(null)
// `host.state.gatewayProfile` (Desktop 1.0.3+): the profile the window's gateway is homed on.
// Switching the window's profile moves both, so it follows `profile` until a test sets it apart.
const gatewayOverride = atom(null)
const gatewayProfile = {
  get: () => gatewayOverride.get() ?? profile.get(),
  set: (value) => gatewayOverride.set(value),
  subscribe(fn) {
    const offs = [profile.listen(() => fn(gatewayProfile.get())), gatewayOverride.listen(() => fn(gatewayProfile.get()))]
    fn(gatewayProfile.get())
    return () => offs.forEach((off) => off())
  },
}

export const fake = {
  workspaces: [],
  composerInserts: [],
  composerFocuses: [],
  composerAccepts: true,
  composerError: null,
  submits: [],
  clipboard: [],
  clipboardFails: false,
  /** Every `host.request` call, in order. */
  requests: [],
  /** Every `host.openSession` call, in order. */
  openedSessions: [],
  /** The gateway behind `host.request`: `(method, params) => result`, or null for none. */
  gateway: null,
  get locale() {
    return locale.get()
  },
  set locale(value) {
    locale.set(value)
  },
  pane(paneId) {
    if (!paneAtoms.has(paneId)) paneAtoms.set(paneId, atom(true))
    return paneAtoms.get(paneId)
  },
  /** The host's active profile, connection, and focused chat owner (`host.state.*`). */
  profile,
  connectionId,
  focusedSessionOwner,
  gatewayProfile,
  /** Desktop 1.0.0-1.0.2: no `gatewayProfile`, and ctx.rest follows only `connectionId` and
   *  `profile`, even though `focusedSessionOwner` is already there. `reset` restores 1.0.3+. */
  legacyHost() {
    delete host.state.gatewayProfile
  },
  lastWorkspace() {
    return this.workspaces[this.workspaces.length - 1]
  },
  reset() {
    this.workspaces.length = 0
    this.composerInserts.length = 0
    this.composerFocuses.length = 0
    this.submits.length = 0
    this.clipboard.length = 0
    this.requests.length = 0
    this.openedSessions.length = 0
    this.gateway = null
    this.composerAccepts = true
    this.composerError = null
    this.clipboardFails = false
    paneAtoms.clear()
    locale.set('en')
    profile.set('default')
    connectionId.set(null)
    focusedSessionOwner.set(null)
    gatewayOverride.set(null)
    host.state.gatewayProfile = gatewayProfile
  },
}

export const host = {
  state: { profile, connectionId, focusedSessionOwner, gatewayProfile },
  openWorkspace(id, options) {
    const record = { id, options, closed: false }
    fake.workspaces.push(record)
    return () => {
      record.closed = true
      options.onClose?.()
    }
  },
  paneVisibility: (paneId) => fake.pane(paneId),
  // Gateway JSON-RPC on the active profile's socket (sdk/index.ts `request`).
  async request(method, params = {}) {
    fake.requests.push({ method, params: structuredClone(params) })
    if (!fake.gateway) throw new Error('Hermes gateway unavailable')
    return structuredClone(await fake.gateway(method, params))
  },
  // Navigation to a stored session (sdk/index.ts `openSession`).
  async openSession(sessionId, options) {
    fake.openedSessions.push({ sessionId, options })
  },
  composer: {
    insertText: async (sessionId, text, opts) => {
      if (fake.composerError) throw fake.composerError
      fake.composerInserts.push({ sessionId, text, opts })
      return fake.composerAccepts
    },
    focus: (sessionId = null) => {
      fake.composerFocuses.push({ sessionId })
    },
    setDraft: async () => {
      throw new Error('fake: setDraft is not expected')
    },
    submit: (sessionId, text) => {
      fake.submits.push({ sessionId, text })
      return true
    },
  },
}

export function useI18n() {
  const value = React.useSyncExternalStore(
    (fn) => locale.listen(fn),
    () => locale.get(),
  )
  return { locale: value }
}

export function Tip({ label, children }) {
  return h('span', { 'data-tip': label }, children)
}

export function Button({ children, variant, size, ...rest }) {
  return h('button', { type: 'button', 'data-variant': variant, 'data-size': size, ...rest }, children)
}

export async function writeClipboardText(text) {
  if (fake.clipboardFails) throw new Error('clipboard unavailable')
  fake.clipboard.push(text)
}
