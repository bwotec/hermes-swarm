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

// The focused chat as `host.state` tells it (sdk/index.ts). A chat that is still resuming has no runtime id, and
// `busy` then reads false whatever runs in it (session-view.tsx `$primaryBusy`).
const focusedStoredSessionId = atom(null)
const focusedSessionId = atom(null)
const busyBySession = atom({})
const busy = { get: () => busyBySession.get()[focusedSessionId.get()] ?? false }
const chatState = { focusedStoredSessionId, focusedSessionId, busyBySession, busy }
const runtimeOf = (sessionId) => `runtime-${sessionId}`

export const fake = {
  workspaces: [],
  composerInserts: [],
  composerFocuses: [],
  composerAccepts: true,
  composerError: null,
  /** What reached the model as a user turn of its own, in order and without the `/queue` command. */
  submits: [],
  /** Texts that stopped a running turn: the host steers a plain text into it. */
  interruptions: [],
  /** Commands that wait in the queue of a chat with a running turn (see `endTurn`). */
  queued: [],
  /** The sessions with a running turn, also when `host.state` does not tell (a chat that is still resuming). */
  turns: new Set(),
  /** Every `composer.submit` call, accepted or not, in order. */
  submitAttempts: [],
  /** The sessions whose composer is on screen (a Set); null means every session's is. */
  composerSessions: null,
  /** The visible sessions whose chat is still loading: `composer.submit` answers true and the text is lost. */
  composerLoading: new Set(),
  /** Runs on each `host.openSession(sessionId, options)`; a test makes the chat appear, or throws, here. */
  onOpenSession: null,
  clipboard: [],
  clipboardFails: false,
  /** Every `host.request` call, in order. */
  requests: [],
  /** Every `host.openSession` call, in order. */
  openedSessions: [],
  /** The gateway behind `host.request` and `host.requestProfile`: `(method, params, route) => result`, `route` only
   *  for the second; null for none. */
  gateway: null,
  /** The connections of this Desktop, `{ connectionId, profiles, error? }`. With an `error` one is off, and none of its
   *  profiles is known. null: the window's connection and profile only. */
  roster: null,
  /** null, or an array that collects every label a Tip shows (see `Tip`). */
  tipLabels: null,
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
  /** Put the chat `sessionId` in focus. While it is `loading` the host knows no runtime of it. */
  focusChat(sessionId, { loading = false } = {}) {
    focusedStoredSessionId.set(sessionId)
    focusedSessionId.set(sessionId && !loading ? runtimeOf(sessionId) : null)
    if (sessionId && !loading) this.tellTurn(sessionId)
  },
  tellTurn(sessionId) {
    busyBySession.set({ ...busyBySession.get(), [runtimeOf(sessionId)]: this.turns.has(sessionId) })
  },
  startTurn(sessionId) {
    this.turns.add(sessionId)
    this.tellTurn(sessionId)
  },
  /** The running turn ends by itself. The oldest waiting command runs and starts the next turn. */
  endTurn(sessionId) {
    this.turns.delete(sessionId)
    const next = this.queued.findIndex((entry) => entry.sessionId === sessionId)
    if (next >= 0) {
      this.arrive(this.queued.splice(next, 1)[0])
      this.turns.add(sessionId)
    }
    this.tellTurn(sessionId)
  },
  /** A message starts a turn: `/queue <text>` runs as `<text>` (slash-session-commands.ts `queue`). */
  arrive({ sessionId, text }) {
    this.submits.push({ sessionId, text: text.replace(/^\/queue\s+/, '') })
  },
  lastWorkspace() {
    return this.workspaces[this.workspaces.length - 1]
  },
  reset() {
    this.workspaces.length = 0
    this.composerInserts.length = 0
    this.composerFocuses.length = 0
    this.submits.length = 0
    this.submitAttempts.length = 0
    this.interruptions.length = 0
    this.queued.length = 0
    this.turns.clear()
    this.composerSessions = null
    this.composerLoading.clear()
    this.onOpenSession = null
    this.clipboard.length = 0
    this.requests.length = 0
    this.openedSessions.length = 0
    this.gateway = null
    this.roster = null
    this.tipLabels = null
    this.composerAccepts = true
    this.composerError = null
    this.clipboardFails = false
    paneAtoms.clear()
    locale.set('en')
    profile.set('default')
    connectionId.set(null)
    focusedSessionOwner.set(null)
    focusedStoredSessionId.set(null)
    focusedSessionId.set(null)
    busyBySession.set({})
    Object.assign(host.state, chatState)
    gatewayOverride.set(null)
    host.state.gatewayProfile = gatewayProfile
  },
}

const rosterNow = () => fake.roster ?? [{ connectionId: connectionId.get() ?? 'local', profiles: [gatewayProfile.get()] }]
const profilesOf = (sources) => sources.flatMap((source) => (source.error ? [] : source.profiles.map((name) => ({ connectionId: source.connectionId, profile: name }))))

export const host = {
  state: { profile, connectionId, focusedSessionOwner, gatewayProfile, ...chatState },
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
  // The same on the socket of another route, which must be whole (sdk/profile-request.ts).
  async requestProfile(route, method, params = {}) {
    fake.requests.push({ method, params: structuredClone(params), route: structuredClone(route) })
    if (!route.connectionId.trim() || !route.profile.trim() || !route.targetProfile.trim()) {
      throw new Error('Profile route must include connectionId, profile, and targetProfile')
    }
    if (!fake.gateway) throw new Error('Hermes gateway unavailable')
    return structuredClone(await fake.gateway(method, params, route))
  },
  // Every profile of every connection that answers (electron/main.ts `hermes:plugin-profile-routes`). 1.0.3+ reads one
  // connection when it is named, and refuses one it does not know; before, the name is ignored.
  async profileRoutes(only) {
    const known = rosterNow()
    if (only !== undefined && host.state.gatewayProfile && !known.some((source) => source.connectionId === only)) {
      throw new Error('Profile route connection is unavailable')
    }
    const sources = only === undefined || !host.state.gatewayProfile ? known : known.filter((source) => source.connectionId === only)
    return profilesOf(sources).map((entry) => ({ ...entry, mode: entry.connectionId === 'local' ? 'local' : 'remote', targetProfile: entry.profile }))
  },
  // The same list with the connections that do not answer (global.d.ts `DesktopAgentRoster`).
  async agents() {
    const sources = rosterNow()
    return {
      agents: profilesOf(sources),
      sources: sources.map(({ connectionId: id, error }) => ({ connectionId: id, reachable: !error, ...(error ? { error } : {}) })),
    }
  },
  // Navigation to a stored session (sdk/index.ts `openSession`). It resolves with the chat in focus, which can be
  // before the host has bound its runtime: until then the composer drops every text (see `composerLoading`).
  // A route or a profile becomes the owner of the chat (`setSessionOwnerHint`).
  async openSession(sessionId, options) {
    fake.openedSessions.push({ sessionId, options })
    await fake.onOpenSession?.(sessionId, options)
    const owner = options?.route ?? (options?.profile ? { connectionId: connectionId.get(), profile: options.profile } : null)
    if (owner) focusedSessionOwner.set({ connectionId: owner.connectionId, profile: owner.profile })
    fake.focusChat(sessionId, { loading: fake.composerLoading.has(sessionId) })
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
    // sdk/composer.ts: answers at once, and is false when that session has no visible composer. True only
    // says that the request was dispatched: a composer whose chat is still loading ignores it. While a turn runs,
    // a plain text is steered into it and a command waits (use-composer-submit.ts, onComposerSubmitRequest).
    submit: (sessionId, text) => {
      fake.submitAttempts.push({ sessionId, text })
      if (fake.composerSessions && !fake.composerSessions.has(sessionId)) return false
      if (fake.composerLoading.has(sessionId)) return true
      if (!fake.turns.has(sessionId)) fake.arrive({ sessionId, text })
      else (/^\/[^\s/]*(\s|$)/.test(text) ? fake.queued : fake.interruptions).push({ sessionId, text })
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

/** The plain text of a Tip label: a string as is, an element (the real Tip renders a ReactNode) as its text. */
const tipText = (node) =>
  node === null || typeof node !== 'object' ? node
    : Array.isArray(node) ? node.map((child) => tipText(child) ?? '').join('')
      : String(tipText(node.props?.children) ?? '')

// The real Tip portals its label to document.body, outside the pane. With `fake.tipLabels` set to
// an array, every shown label is recorded there so a test can mount it outside the pane too.
export function Tip({ label, children }) {
  if (fake.tipLabels && label) fake.tipLabels.push(label)
  return h('span', { 'data-tip': tipText(label) }, children)
}

export function Button({ children, variant, size, ...rest }) {
  return h('button', { type: 'button', 'data-variant': variant, 'data-size': size, ...rest }, children)
}

// The host's Markdown message renderer, reduced to its text and the two props that keep it inert.
export function MessageTextContent({ text, media = true, previewOnly = false }) {
  return h('div', { 'data-markdown': '', 'data-media': String(media), 'data-preview-only': String(previewOnly) }, text)
}

// The host's modal (components/ui/dialog.tsx), reduced to what the pane gives it. The real one shows its
// content outside the pane, holds the focus and closes on Escape by itself.
const DialogContext = React.createContext(null)
export const Dialog = ({ children, ...value }) => h(DialogContext.Provider, { value }, children)
function OpenDialog({ children, fitContent, showCloseButton = true, onCloseAutoFocus, ...rest }) {
  const { onOpenChange } = React.useContext(DialogContext)
  const closing = React.useRef(null)
  closing.current = onCloseAutoFocus
  React.useEffect(() => () => closing.current?.(new Event('close', { cancelable: true })), [])
  return h('div', { role: 'dialog', ...rest }, children, showCloseButton ? h('button', { onClick: () => onOpenChange(false) }, 'x') : null)
}
export const DialogContent = (props) => (React.useContext(DialogContext).open ? h(OpenDialog, props) : null)
export const DialogTitle = (props) => h('h2', props)

export async function writeClipboardText(text) {
  if (fake.clipboardFails) throw new Error('clipboard unavailable')
  fake.clipboard.push(text)
}
