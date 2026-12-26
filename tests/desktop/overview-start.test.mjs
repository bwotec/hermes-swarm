// A just-created Swarm's Overview explains how it works until the first worker update
// (or a started non-Lead Run plus 30 s) and steps aside once real work shows up.
// Never pass a DOM node (or a container holding one) to any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeBackend,
  hasButton,
  member,
  memberRow,
  openPane,
  run,
  setDocumentHidden,
  settle,
  setup,
  textOf,
} from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { READ_MARK_DELAY_MS, antColours, antHueIndex, antIdentity } = plugin

const START_HEADING_EN = 'Your Swarm is starting'
const START_HEADING_PT = 'Seu Swarm está começando'
const START_STATUS_EN = 'Waiting for the first worker update'
const START_STATUS_PT = 'Aguardando a primeira atualização de um worker'
const HEADING_RE = /^(Your Swarm is starting|Seu Swarm está começando)$/
const STATUS_RE = /(Waiting for the first worker update|Aguardando a primeira atualização de um worker)/
const NORMAL_BODY_SECTIONS = ['attention', 'stall', 'goal', 'running', 'progress', 'threads']

const cleanups = []

afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

// -- Environment, fake clock, ResizeObserver, layout width, and WAAPI helpers ---------------------

async function createEnv(options = {}) {
  const env = await setup(options)
  cleanups.push(() => env.unload())
  return env
}

/** Advance Date.now() in lockstep with harness virtual timers (`env.advance`). */
function installFakeNow(startMs = 1_800_000_000_000) {
  const origNow = Date.now
  let current = startMs
  Date.now = () => current
  cleanups.push(() => {
    Date.now = origNow
  })
  return {
    now: () => current,
    async advance(env, ms) {
      const step = Math.max(0, Number(ms) || 0)
      current += step
      await env.advance(step)
    },
  }
}

/** Stub element layout width (offsetWidth, clientWidth, getBoundingClientRect) for jsdom visibility checks. */
function installLayoutWidth(initialWidth = 480) {
  let width = initialWidth
  const htmlProto = window.HTMLElement.prototype
  const elProto = window.Element.prototype
  const savedHtml = ['offsetWidth', 'clientWidth', 'getBoundingClientRect'].map((k) => [
    k,
    Object.getOwnPropertyDescriptor(htmlProto, k),
  ])
  const savedEl = ['clientWidth', 'getBoundingClientRect'].map((k) => [k, Object.getOwnPropertyDescriptor(elProto, k)])

  const makeRect = (w) => ({
    top: 0,
    left: 0,
    bottom: Math.round((w * 156) / 320),
    right: w,
    width: w,
    height: Math.round((w * 156) / 320),
    x: 0,
    y: 0,
  })
  const measured = (el) => (el?.isConnected ? width : 0)

  Object.defineProperty(htmlProto, 'offsetWidth', {
    configurable: true,
    get() {
      return measured(this)
    },
  })
  Object.defineProperty(htmlProto, 'clientWidth', {
    configurable: true,
    get() {
      return measured(this)
    },
  })
  Object.defineProperty(elProto, 'clientWidth', {
    configurable: true,
    get() {
      return measured(this)
    },
  })
  const rectFn = function getBoundingClientRect() {
    return makeRect(measured(this))
  }
  Object.defineProperty(htmlProto, 'getBoundingClientRect', { configurable: true, writable: true, value: rectFn })
  Object.defineProperty(elProto, 'getBoundingClientRect', { configurable: true, writable: true, value: rectFn })

  cleanups.push(() => {
    for (const [k, desc] of savedHtml) {
      if (desc) Object.defineProperty(htmlProto, k, desc)
      else delete htmlProto[k]
    }
    for (const [k, desc] of savedEl) {
      if (desc) Object.defineProperty(elProto, k, desc)
      else delete elProto[k]
    }
  })

  return {
    setWidth(next) {
      width = next
    },
  }
}

/** Tracking ResizeObserver that distinguishes TeamSection observers from OverviewStart observers. */
function installTrackingResizeObserver() {
  const origGlobal = globalThis.ResizeObserver
  const origWin = window.ResizeObserver
  const instances = []
  class TrackingResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.targets = []
      this.everTargets = []
      instances.push(this)
    }
    observe(target) {
      this.targets.push(target)
      this.everTargets.push(target)
    }
    unobserve(target) {
      this.targets = this.targets.filter((t) => t !== target)
    }
    disconnect() {
      this.disconnected = true
      this.targets = []
    }
  }
  globalThis.ResizeObserver = TrackingResizeObserver
  window.ResizeObserver = TrackingResizeObserver
  cleanups.push(() => {
    if (origGlobal === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origGlobal
    if (origWin === undefined) delete window.ResizeObserver
    else window.ResizeObserver = origWin
  })

  const isTeamTarget = (t) => Boolean(t?.hasAttribute?.('data-team-row') || t?.closest?.('[data-overview-section="team"]'))
  const filterBy = (pred) => instances.filter((inst) => inst.everTargets.some(pred))

  return {
    counts: () => ({
      created: instances.length,
      disconnected: instances.filter((o) => o.disconnected).length,
      live: instances.filter((o) => !o.disconnected).length,
    }),
    teamCounts: () => {
      const list = filterBy(isTeamTarget)
      return {
        created: list.length,
        disconnected: list.filter((o) => o.disconnected).length,
        live: list.filter((o) => !o.disconnected).length,
      }
    },
    startCounts: () => {
      const list = filterBy((t) => !isTeamTarget(t))
      return {
        created: list.length,
        disconnected: list.filter((o) => o.disconnected).length,
        live: list.filter((o) => !o.disconnected).length,
      }
    },
    async fireWidth(width, { onlyNonTeam = false } = {}) {
      await act(async () => {
        for (const inst of [...instances]) {
          if (inst.disconnected) continue
          const targets = onlyNonTeam ? inst.targets.filter((t) => !isTeamTarget(t)) : [...inst.targets]
          for (const target of targets) {
            if (inst.disconnected) break
            inst.cb([{ target, contentRect: { width, height: Math.round((width * 156) / 320) } }], inst)
          }
        }
      })
      await settle()
    },
  }
}

/** Spy on Element.prototype.animate (covers HTML and SVG) returning tracked Animation handles. */
function installAnimateSpy({ reduced = false } = {}) {
  const proto = window.Element.prototype
  const origDesc = Object.getOwnPropertyDescriptor(proto, 'animate')
  const origMatchMedia = window.matchMedia
  let nextId = 1
  const records = []

  Object.defineProperty(proto, 'animate', {
    configurable: true,
    writable: true,
    value(keyframes, options) {
      const id = nextId++
      const rec = {
        id,
        target: this,
        keyframes,
        options,
        cancelled: false,
      }
      const handle = {
        id,
        currentTime: 0,
        playState: 'running',
        pause() {
          this.playState = 'paused'
        },
        play() {
          this.playState = 'running'
        },
        finish() {
          this.playState = 'finished'
        },
        cancel() {
          rec.cancelled = true
          this.playState = 'idle'
        },
      }
      records.push(rec)
      return handle
    },
  })
  window.matchMedia = (query) => ({
    matches: reduced && query === '(prefers-reduced-motion: reduce)',
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })
  cleanups.push(() => {
    if (origDesc) Object.defineProperty(proto, 'animate', origDesc)
    else delete proto.animate
    window.matchMedia = origMatchMedia
  })
  return {
    records: () => [...records],
    activeIn: (root) => records.filter((r) => !r.cancelled && root && root.contains(r.target)),
    allIn: (root) => records.filter((r) => root && root.contains(r.target)),
    countsIn: (root) => {
      const list = records.filter((r) => root && root.contains(r.target))
      const cancelled = list.filter((r) => r.cancelled).length
      return { started: list.length, cancelled, active: list.length - cancelled }
    },
    totalStarted: () => records.length,
    totalActive: () => records.filter((r) => !r.cancelled).length,
  }
}

/** Run the main poll interval once without firing pending 30 s timeouts. */
async function poll(env) {
  const timer = env.liveIntervals().find((t) => t.ms !== 250)
  assert.ok(timer, 'expected a live poll interval')
  await act(async () => {
    await timer.fn()
  })
  await settle()
}

/** Add a MemberRunRecord to the fake backend and bump rev so the next poll delivers it. */
function addRun(env, swarmId, memberName, overrides = {}) {
  const swarm = env.backend.swarm(swarmId)
  const id = swarm.runs.length + 1
  swarm.runs.push({
    id,
    swarm_id: swarmId,
    member: memberName,
    subagent_id: null,
    child_session_id: null,
    delegation_id: null,
    started_at: 1_800_000_000 + id,
    ended_at: null,
    end_status: null,
    ended_with_unread: false,
    summary_redacted: null,
    ...overrides,
  })
  swarm.rev += 1
}

/** Live start-screen timers (non-zero timeouts excluding Board read-mark 750 ms). Never indexed. */
const liveStartTimers = (env) => env.liveTimeouts().filter((t) => t.ms > 0 && t.ms !== READ_MARK_DELAY_MS)
const liveAntTickers = (env) => env.liveIntervals().filter((t) => t.ms === 250)

async function openOverview(swarm = {}, options = {}) {
  const { width = 480, autoResize = true, ...setupOptions } = options
  const ro = installTrackingResizeObserver()
  const layout = installLayoutWidth(width)
  const env = await createEnv({
    ...setupOptions,
    swarms: [{ id: 'sw1', title: 'Ship checkout', ...swarm }],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship checkout/))
  await env.advance(0)
  if (autoResize && width > 0) await ro.fireWidth(width)
  return { env, pane, ro, layout }
}

async function selectSwarm(env, pane, titlePattern, { ro, width = 480, autoResize = true } = {}) {
  await click(button(pane, titlePattern))
  await env.advance(0)
  if (ro && autoResize && width > 0) await ro.fireWidth(width)
}

// -- DOM inspection helpers (always returning scalars/handles; never asserting DOM nodes) ---------

const tabPanel = (pane) => pane.querySelector('[role="tabpanel"]')
const teamSection = (pane) => pane.querySelector('[data-overview-section="team"]')

/** Real heading element (`h1`..`h6`) for the start screen inside Overview tabpanel, outside Team. */
function startHeadingEl(pane) {
  const panel = tabPanel(pane)
  if (!panel) return null
  const team = teamSection(pane)
  return [...panel.querySelectorAll('h1, h2, h3, h4, h5, h6')].find(
    (el) => (!team || !team.contains(el)) && HEADING_RE.test(textOf(el)),
  ) ?? null
}

/** Start screen container: the direct child of Overview stack before Team, or ancestor holding heading + ol. */
function startRootEl(pane) {
  const panel = tabPanel(pane)
  if (!panel) return null
  const team = teamSection(pane)
  const heading = startHeadingEl(pane)
  if (heading) {
    let cur = heading
    while (cur && cur.parentElement && cur.parentElement !== panel) {
      if (team && cur.parentElement === team.parentElement) return cur
      cur = cur.parentElement
    }
    return heading.parentElement
  }
  return null
}

function startListEl(pane) {
  const root = startRootEl(pane)
  return root?.querySelector('ol') ?? null
}

/** Picture stage element: the `aria-hidden="true"` stage outside `<ol>` that holds scene ants / paths. */
function pictureStageEl(pane) {
  const root = startRootEl(pane)
  if (!root) return null
  const ol = root.querySelector('ol')
  const hiddenEls = [...root.querySelectorAll('[aria-hidden="true"]')].filter((el) => !ol || !ol.contains(el))
  return (
    hiddenEls.find((el) => el.querySelectorAll('[data-ant]').length >= 4 && el.querySelector('svg path') !== null) ??
    hiddenEls.find((el) => el.querySelectorAll('[data-ant]').length >= 4) ??
    hiddenEls.find((el) => el.querySelector('svg') !== null) ??
    null
  )
}

function isStartScreenShown(pane) {
  const heading = startHeadingEl(pane)
  if (!heading) return false
  const root = startRootEl(pane)
  return Boolean(root && root.querySelector('ol') && STATUS_RE.test(textOf(root)))
}

function normalBodyPresence(pane) {
  return Object.fromEntries(NORMAL_BODY_SECTIONS.map((s) => [s, !absent(pane, `[data-overview-section="${s}"]`)]))
}

function parseCssPx(value) {
  if (!value || typeof value !== 'string') return null
  const trimmed = value.trim()
  const px = /^(\d+(?:\.\d+)?)px$/i.exec(trimmed)
  if (px) return Number(px[1])
  const rem = /^(\d+(?:\.\d+)?)rem$/i.exec(trimmed)
  if (rem) return Number(rem[1]) * 16
  return null
}

function hasAutoInlineMargin(el) {
  if (!el?.style) return false
  const { margin, marginLeft, marginRight, marginInline } = el.style
  if (marginLeft === 'auto' && marginRight === 'auto') return true
  if (typeof marginInline === 'string' && marginInline.includes('auto')) return true
  if (typeof margin === 'string' && /\bauto\b/.test(margin)) return true
  return false
}

function isCenteredInStart(el, root) {
  if (!el) return false
  if (hasAutoInlineMargin(el)) return true
  let cur = el.parentElement
  while (cur) {
    const st = cur.style
    if (st.alignItems === 'center' || st.justifyContent === 'center' || st.textAlign === 'center') return true
    if (hasAutoInlineMargin(cur)) return true
    if (cur === root) break
    cur = cur.parentElement
  }
  return false
}

/** Palette match set (both raw `antColours` strings and jsdom CSSOM-normalized forms) for a Member name. */
function huePaletteSet(name) {
  const colours = antColours(antIdentity(name))
  const keys = ['o', 'd', 'm', 'l', 'h', 'tile']
  const set = new Set()
  const probe = document.createElement('span')
  for (const k of keys) {
    const raw = colours[k]
    if (!raw) continue
    set.add(raw.trim())
    probe.style.color = ''
    probe.style.color = raw
    if (probe.style.color) set.add(probe.style.color.trim())
  }
  return set
}

function dotColourOf(el) {
  const nodes = [el, ...(el?.querySelectorAll?.('circle, ellipse, rect, path, span, div') ?? [])]
  for (const node of nodes) {
    for (const raw of [
      node.getAttribute?.('fill'),
      node.style?.fill,
      node.style?.background,
      node.style?.backgroundColor,
      node.style?.color,
    ]) {
      if (raw && raw !== 'none' && raw !== 'transparent') return raw.trim()
    }
  }
  return ''
}

function normalizeKeyframes(keyframes) {
  if (Array.isArray(keyframes)) {
    const n = keyframes.length
    return keyframes.map((kf, i) => ({
      ...kf,
      offset: typeof kf.offset === 'number' ? kf.offset : n > 1 ? i / (n - 1) : 0,
    }))
  }
  if (keyframes && typeof keyframes === 'object') {
    const props = Object.keys(keyframes)
    const len = Math.max(0, ...props.map((p) => (Array.isArray(keyframes[p]) ? keyframes[p].length : 1)))
    const out = []
    for (let i = 0; i < len; i += 1) {
      const frame = { offset: len > 1 ? i / (len - 1) : 0 }
      for (const p of props) {
        const val = keyframes[p]
        frame[p] = Array.isArray(val) ? val[i] : val
      }
      if (typeof frame.offset !== 'number') frame.offset = len > 1 ? i / (len - 1) : 0
      out.push(frame)
    }
    return out
  }
  return []
}

function animTiming(options) {
  if (typeof options === 'number') return { duration: options, delay: 0, iterations: 1 }
  return {
    duration: Number(options?.duration ?? 0),
    delay: Number(options?.delay ?? 0),
    iterations: options?.iterations ?? 1,
  }
}

function opacityAtTime(rec, t) {
  const { duration, delay, iterations } = animTiming(rec.options)
  if (!Number.isFinite(duration) || duration <= 0) return 0
  const local = t - delay
  if (local < 0) return 0
  if (iterations !== Infinity && local > duration * iterations) return 0
  const p = (((local % duration) + duration) % duration) / duration
  const frames = normalizeKeyframes(rec.keyframes).filter((f) => f.opacity !== undefined)
  if (!frames.length) return 1
  frames.sort((a, b) => a.offset - b.offset)
  if (p <= frames[0].offset) return Number(frames[0].opacity)
  if (p >= frames[frames.length - 1].offset) return Number(frames[frames.length - 1].opacity)
  for (let i = 0; i < frames.length - 1; i += 1) {
    const a = frames[i]
    const b = frames[i + 1]
    if (p >= a.offset && p <= b.offset) {
      const span = b.offset - a.offset
      const ratio = span > 0 ? (p - a.offset) / span : 0
      return Number(a.opacity) + (Number(b.opacity) - Number(a.opacity)) * ratio
    }
  }
  return 1
}

function animMovesPosition(rec) {
  const frames = normalizeKeyframes(rec.keyframes)
  for (const prop of ['offsetDistance', 'transform', 'translate', 'cx', 'cy', 'left', 'top']) {
    const vals = new Set(frames.map((f) => f[prop]).filter((v) => v !== undefined).map(String))
    if (vals.size >= 2) return true
  }
  return false
}

function phaseAt(rec, t) {
  const { duration, delay } = animTiming(rec.options)
  if (!duration) return 0
  return (((t - delay) % duration) + duration) % duration
}

function circularDist(a, b, period) {
  const d = Math.abs(a - b) % period
  return Math.min(d, period - d)
}

function makeDetail(overrides = {}) {
  return {
    id: 'sw1',
    rev: 1,
    headSeq: 0,
    lastSeq: 0,
    swarm: { id: 'sw1', title: 'Ship checkout', state: 'active', goal: 'Ship checkout' },
    plan: {},
    overview: {
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: null }),
        member('impl-1', { status: 'queued', run_state: 'planned', last_post_seq: null }),
      ],
      counts: { done: 0, review: 0, working: 0, needs_attention: 0, idle: 0, queued: 1 },
    },
    stall: { stalled: false, reason: null, idle_seconds: 0, threshold_seconds: 600 },
    members: [],
    runs: [],
    messages: [],
    olderAvailable: false,
    ...overrides,
  }
}

const EMPTY_ATTENTION = { needsYou: false, lines: [], shownRowReasons: new Set() }

// -- 1. Pure exported helper: overviewStartEligible(detail, attention) ----------------------------

test('1. overviewStartEligible enforces active resolved Swarm, unfiltered non-Lead last_post_seq (including retired), no attention, and no Stall', () => {
  assert.equal(typeof plugin.overviewStartEligible, 'function', 'overviewStartEligible must be exported from desktop/plugin.js')
  const eligible = plugin.overviewStartEligible

  // Eligible cases: active, resolved overview.members array, no non-Lead positive integer last_post_seq, no attention, no stall.
  assert.equal(eligible(makeDetail(), EMPTY_ATTENTION), true, 'active Swarm with zero posts is eligible')
  assert.equal(
    eligible(makeDetail({ overview: { members: [], counts: {} } }), EMPTY_ATTENTION),
    true,
    'resolved active Swarm with zero overview rows is eligible',
  )
  assert.equal(
    eligible(
      makeDetail({
        overview: {
          members: [member('coordinator', { role: 'coordinator', last_post_seq: 4, last_post_preview: 'Kickoff' })],
          counts: {},
        },
      }),
      EMPTY_ATTENTION,
    ),
    true,
    'Lead-only Swarm where Lead posted is eligible',
  )
  assert.equal(
    eligible(
      makeDetail({
        overview: {
          members: [
            member('lead-alt', { role: 'coordinator', last_post_seq: 9 }),
            member('impl-1', { last_post_seq: null, last_post_preview: 'Preview alone does not count' }),
            member('impl-2', { last_post_seq: 0 }),
            member('impl-3', { last_post_seq: -1 }),
            member('impl-4', { last_post_seq: 1.5 }),
            member('impl-5', { last_post_seq: '2' }),
          ],
          counts: {},
        },
        messages: [{ seq: 1, author: 'impl-1', text: 'Visible messages alone do not count' }],
      }),
      EMPTY_ATTENTION,
    ),
    true,
    'role=coordinator post, last_post_preview alone, non-positive/non-integer last_post_seq, and detail.messages do not disqualify',
  )

  // Ineligible: worker post (unfiltered last_post_seq, even with empty detail.messages and null preview).
  assert.equal(
    eligible(
      makeDetail({
        overview: {
          members: [
            member('coordinator', { role: 'coordinator' }),
            member('impl-1', { last_post_seq: 1, last_post_preview: null }),
          ],
          counts: {},
        },
        messages: [],
      }),
      EMPTY_ATTENTION,
    ),
    false,
    'non-Lead positive integer last_post_seq disqualifies even with empty messages and null preview',
  )

  // Ineligible: retired / killed non-Lead author post counts.
  assert.equal(
    eligible(
      makeDetail({
        overview: {
          members: [
            member('coordinator', { role: 'coordinator' }),
            member('old-1', { run_state: 'killed', killed_at: 1_800_000_050, rule: 'member_killed', status: 'done', last_post_seq: 2 }),
          ],
          counts: {},
        },
      }),
      EMPTY_ATTENTION,
    ),
    false,
    'retired non-Lead author with positive integer last_post_seq disqualifies',
  )

  // Ineligible: attention lines or Stall.
  assert.equal(
    eligible(makeDetail(), { needsYou: false, lines: [{ kind: 'lead', member: 'impl-1', reason: 'not_dispatched', seq: null }], shownRowReasons: new Set() }),
    false,
    'non-empty attention.lines disqualifies',
  )
  assert.equal(
    eligible(makeDetail(), { needsYou: true, lines: [{ kind: 'needs_you', seq: null }], shownRowReasons: new Set() }),
    false,
    'needs_you attention line disqualifies',
  )
  assert.equal(
    eligible(makeDetail({ stall: { stalled: true, reason: 'no_activity', idle_seconds: 700, threshold_seconds: 600 } }), EMPTY_ATTENTION),
    false,
    'Stall disqualifies',
  )

  // Ineligible: non-active Swarm states.
  assert.equal(eligible(makeDetail({ swarm: { id: 'sw1', title: 'Ship', state: 'closed' } }), EMPTY_ATTENTION), false, 'closed Swarm is ineligible')
  assert.equal(eligible(makeDetail({ swarm: { id: 'sw1', title: 'Ship', state: 'abandoned' } }), EMPTY_ATTENTION), false, 'abandoned Swarm is ineligible')

  // Ineligible: loading / unresolved / errored / missing overview.members.
  assert.equal(eligible(null, EMPTY_ATTENTION), false, 'null detail is ineligible')
  assert.equal(eligible(undefined, EMPTY_ATTENTION), false, 'undefined detail is ineligible')
  assert.equal(eligible({ id: 'sw1', error: 'error.generic' }, EMPTY_ATTENTION), false, 'errored detail is ineligible')
  assert.equal(eligible(makeDetail({ swarm: null }), EMPTY_ATTENTION), false, 'missing swarm is ineligible')
  assert.equal(eligible(makeDetail({ overview: null }), EMPTY_ATTENTION), false, 'missing overview is ineligible')
  assert.equal(eligible(makeDetail({ overview: {} }), EMPTY_ATTENTION), false, 'missing overview.members array is ineligible')
  assert.equal(eligible(makeDetail({ overview: { members: 'bad' } }), EMPTY_ATTENTION), false, 'non-array overview.members is ineligible')
})

// -- 2. Eligibility and body replacement on real Overview -----------------------------------------

test('2. resolved active Swarm with zero posts or zero worker rows shows start screen replacing Overview body while keeping one live Team below', async (t) => {
  await t.test('active Swarm with workers, rich Plan, and zero worker posts replaces Goal/Copy/Running/Progress/Threads and keeps one Team below', async () => {
    const { pane } = await openOverview({
      goal: 'Ship checkout safely',
      plan: {
        goal: { title: 'Ship checkout safely', summary: 'Keep every step deterministic.' },
        threads: [{ title: 'Checkout', tasks: [{ title: 'Build form', owner: 'impl-1' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: 'Kickoff' }),
        member('impl-1', { status: 'working', run_state: 'running', last_post_seq: null, last_post_preview: 'Preview without seq' }),
        member('impl-2', { status: 'queued', run_state: 'planned', last_post_seq: null }),
      ],
      posts: [{ author: 'coordinator', text: '@impl-1 kickoff' }],
    })

    assert.equal(isStartScreenShown(pane), true, 'start screen is shown for active zero-worker-post Swarm')
    assert.deepEqual(
      normalBodyPresence(pane),
      { attention: false, stall: false, goal: false, running: false, progress: false, threads: false },
      'normal Overview body sections are replaced, not stacked below',
    )
    assert.equal(hasButton(pane, 'Copy to composer'), false, 'Copy to composer action is absent while start screen is shown')
    assert.equal(pane.querySelectorAll('[data-overview-section="team"]').length, 1, 'exactly one Team section renders')

    const heading = startHeadingEl(pane)
    const team = teamSection(pane)
    assert.equal(Boolean(heading && team && (heading.compareDocumentPosition(team) & Node.DOCUMENT_POSITION_FOLLOWING)), true, 'Team sits below the start screen')
    assert.equal(absent(pane, '[data-team-lead]'), false, 'Team keeps Lead row')
    assert.equal(absent(pane, '[data-team-tile="all"]'), false, 'Team keeps All tile')
    assert.equal(absent(pane, '[data-team-tile="impl-1"]'), false, 'Team keeps worker tiles')
    assert.equal(absent(pane, '[data-team-tile="impl-2"]'), false, 'Team keeps queued worker tiles')
  })

  await t.test('resolved active Swarm with zero worker rows (Lead-only) and empty members array are both eligible', async () => {
    const leadOnly = await openOverview({
      goal: 'Zero workers yet',
      members: [member('coordinator', { role: 'coordinator', status: 'working' })],
    })
    assert.equal(isStartScreenShown(leadOnly.pane), true, 'Lead-only active Swarm shows start screen')
    assert.equal(absent(leadOnly.pane, '[data-overview-section="goal"]'), true)
    assert.equal(leadOnly.pane.querySelectorAll('[data-overview-section="team"]').length, 1)

    await cleanup()
    for (const fn of cleanups.splice(0).reverse()) fn()

    const emptyRoster = await openOverview({ goal: 'Empty roster yet', members: [] })
    assert.equal(isStartScreenShown(emptyRoster.pane), true, 'active Swarm with empty overview.members array shows start screen')
    assert.equal(absent(emptyRoster.pane, '[data-overview-section="goal"]'), true)
    assert.equal(emptyRoster.pane.querySelectorAll('[data-overview-section="team"]').length, 1)
  })
})

// -- 3. Immediate exit before 30 s and never shown on loading/error/closed/abandoned --------------

test('3. immediate exit before 30 s on worker post (+28 s active & retired not in visible posts), attention, Stall, closed, abandoned, and never shown on loading/error', async (t) => {
  await t.test('worker checkpoint at +28 s ends start screen at once using unfiltered last_post_seq even when not in visible posts', async () => {
    const clock = installFakeNow()
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', run_state: 'running', last_post_seq: null }),
      member('impl-2', { status: 'working', run_state: 'running', last_post_seq: null }),
    ]
    const { env, pane } = await openOverview({
      goal: 'Checkpoint exit',
      members,
      runs: [run('impl-1')],
    })

    assert.equal(isStartScreenShown(pane), true, 'start screen shown initially')
    assert.equal(liveStartTimers(env).length, 1, '30 s timer armed')

    await clock.advance(env, 28_000)
    assert.equal(isStartScreenShown(pane), true, 'still on start screen at +28 s')

    // Update impl-2's unfiltered overview row with last_post_seq while keeping backend posts empty (not in visible posts).
    env.backend.setMembers('sw1', [
      members[0],
      members[1],
      member('impl-2', { status: 'review', run_state: 'stopped', last_post_seq: 2, last_post_preview: '[checkpoint] api wired' }),
    ])
    await poll(env)

    assert.equal(isStartScreenShown(pane), false, 'worker checkpoint at +28 s exits start screen at once')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, 'normal Goal card appears immediately')
    assert.equal(liveStartTimers(env).length, 0, '30 s timer cancelled on immediate exit')
  })

  await t.test('retired author post at +28 s ends start screen at once even when omitted from visible messages', async () => {
    const clock = installFakeNow()
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', run_state: 'running', last_post_seq: null }),
      member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_020, last_post_seq: null }),
    ]
    const { env, pane } = await openOverview({
      goal: 'Retired checkpoint exit',
      members,
      runs: [run('impl-1')],
    })

    assert.equal(isStartScreenShown(pane), true, 'start screen shown while retired row has no post')
    await clock.advance(env, 28_000)
    assert.equal(isStartScreenShown(pane), true, 'still shown at +28 s')

    // Retired row gets last_post_seq without adding a visible message to detail.messages.
    env.backend.setMembers('sw1', [
      members[0],
      members[1],
      member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_020, last_post_seq: 3, last_post_preview: '[checkpoint] handed off' }),
    ])
    await poll(env)

    assert.equal(isStartScreenShown(pane), false, 'retired author last_post_seq ends start screen at once at +28 s')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false)
    assert.equal(liveStartTimers(env).length, 0, '30 s timer cancelled on retired author exit')
  })

  await t.test('attention line, Stall, closed Swarm, and abandoned Swarm each exit immediately before 30 s and cancel the timer', async () => {
    const cases = [
      {
        label: 'attention row (needs_attention)',
        trigger: (env) => {
          env.backend.setMembers('sw1', [
            member('coordinator', { role: 'coordinator', status: 'working' }),
            member('impl-1', { status: 'needs_attention', run_state: 'stopped', reason: 'not_dispatched', last_post_seq: null }),
          ])
        },
        expectSelector: '[data-overview-section="attention"]',
      },
      {
        label: 'attention line (stall.needs_you without stall.stalled)',
        trigger: (env) => {
          env.backend.setStall('sw1', { stalled: false, needs_you: true })
          env.backend.swarm('sw1').rev += 1
        },
        expectSelector: '[data-overview-section="attention"]',
      },
      {
        label: 'Stall banner',
        trigger: (env) => {
          env.backend.setStall('sw1', { stalled: true, reason: 'no_activity', idle_seconds: 720, threshold_seconds: 600 })
          env.backend.swarm('sw1').rev += 1
        },
        expectSelector: '[data-overview-section="stall"]',
      },
      {
        label: 'closed Swarm',
        trigger: (env) => {
          env.backend.setState('sw1', 'closed')
        },
        expectSelector: '[data-overview-section="goal"]',
      },
      {
        label: 'abandoned Swarm',
        trigger: (env) => {
          env.backend.setState('sw1', 'abandoned')
        },
        expectSelector: '[data-overview-section="goal"]',
      },
    ]

    for (const item of cases) {
      const clock = installFakeNow()
      const { env, pane } = await openOverview({
        goal: `Case ${item.label}`,
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { status: 'working' })],
        runs: [run('impl-1')],
      })
      assert.equal(isStartScreenShown(pane), true, `${item.label}: shown initially`)
      assert.equal(liveStartTimers(env).length, 1, `${item.label}: timer armed initially`)

      await clock.advance(env, 5_000)
      item.trigger(env)
      await poll(env)

      assert.equal(isStartScreenShown(pane), false, `${item.label}: exits immediately before 30 s`)
      assert.equal(absent(pane, item.expectSelector), false, `${item.label}: normal Overview section renders`)
      assert.equal(liveStartTimers(env).length, 0, `${item.label}: timer cancelled`)

      await cleanup()
      for (const fn of cleanups.splice(0).reverse()) fn()
    }
  })

  await t.test('already closed, abandoned, or retired-post Swarms never show start screen', async () => {
    for (const [label, spec] of [
      ['closed', { state: 'closed', members: [member('coordinator', { role: 'coordinator' }), member('impl-1')] }],
      ['abandoned', { state: 'abandoned', members: [member('coordinator', { role: 'coordinator' }), member('impl-1')] }],
      [
        'retired author already posted',
        {
          state: 'active',
          members: [
            member('coordinator', { role: 'coordinator' }),
            member('old-1', { run_state: 'killed', killed_at: 1_800_000_020, status: 'done', last_post_seq: 1 }),
          ],
          posts: [{ author: 'old-1', text: '[done] initial work' }],
        },
      ],
    ]) {
      const { env, pane } = await openOverview({ goal: `Never start: ${label}`, ...spec })
      assert.equal(isStartScreenShown(pane), false, `${label}: start screen is not shown`)
      assert.equal(absent(pane, '[data-overview-section="goal"]'), false, `${label}: normal Overview renders`)
      assert.equal(liveStartTimers(env).length, 0, `${label}: no 30 s timer`)

      await cleanup()
      for (const fn of cleanups.splice(0).reverse()) fn()
    }
  })

  await t.test('unresolved loading detail, errored detail, and missing overview.members never show start screen or start the clock', async () => {
    const clock = installFakeNow()
    const ro = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env = await createEnv({
      swarms: [
        {
          id: 'sw1',
          title: 'Loading swarm',
          goal: 'Loading test',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
          runs: [run('impl-1')],
        },
      ],
    })
    const pane = await openPane(env)

    // Hold the first /swarms/sw1 response to observe true loading state.
    const origHandle = env.backend.handle
    let resolveDetail = null
    env.backend.handle = (p, o) => {
      if (p.startsWith('/swarms/sw1')) {
        return new Promise((resolve) => {
          resolveDetail = () => {
            env.backend.handle = origHandle
            resolve(origHandle(p, o))
          }
        })
      }
      return origHandle(p, o)
    }

    await click(button(pane, /Loading swarm/))
    const pending = env.liveTimeouts().filter((t) => t.ms === 0).map((t) => ((t.live = false), t.fn()))
    await settle()

    assert.equal(isStartScreenShown(pane), false, 'loading detail does not infer zero posts or show start screen')
    assert.equal(absent(pane, '[data-loading-placeholder]'), false, 'loading placeholder is shown')
    assert.equal(liveStartTimers(env).length, 0, 'no timer armed while loading')

    // Advance 40 s while still loading: clock must NOT start before detail resolves.
    await clock.advance(env, 40_000)
    assert.equal(liveStartTimers(env).length, 0, 'still no timer after 40 s of loading')

    // Resolve the detail now -> start screen appears and a full 30 s clock starts NOW.
    await act(async () => {
      resolveDetail()
      await Promise.all(pending)
    })
    await settle()
    await ro.fireWidth(480)

    assert.equal(isStartScreenShown(pane), true, 'start screen appears once active zero-post detail resolves')
    assert.equal(liveStartTimers(env).length, 1, '30 s timer starts after detail resolves')
    await clock.advance(env, 29_999)
    assert.equal(isStartScreenShown(pane), true, 'full 30 s clock ran from resolution, not from loading')
    await clock.advance(env, 1)
    assert.equal(isStartScreenShown(pane), false, 'exits 30 s after resolution')

    // Errored detail (503) never shows start screen.
    await cleanup()
    for (const fn of cleanups.splice(0).reverse()) fn()

    const roErr = installTrackingResizeObserver()
    installLayoutWidth(480)
    const errEnv = await createEnv({
      swarms: [{ id: 'sw1', title: 'Error swarm', members: [member('coordinator', { role: 'coordinator' }), member('impl-1')], runs: [run('impl-1')] }],
    })
    const errPane = await openPane(errEnv)
    const origErrHandle = errEnv.backend.handle
    errEnv.backend.handle = (p, o) => {
      if (p.startsWith('/swarms/sw1')) throw Object.assign(new Error('503 db_unavailable'), { status: 503 })
      return origErrHandle(p, o)
    }
    await click(button(errPane, /Error swarm/))
    await errEnv.advance(0)
    await roErr.fireWidth(480)

    assert.equal(isStartScreenShown(errPane), false, 'errored detail never shows start screen')
    assert.equal(absent(errPane, '[role="alert"]'), false, 'error alert renders instead')
    assert.equal(liveStartTimers(errEnv).length, 0, 'no timer armed on errored detail')

    // Missing overview.members array never shows start screen.
    await cleanup()
    for (const fn of cleanups.splice(0).reverse()) fn()

    const roBad = installTrackingResizeObserver()
    installLayoutWidth(480)
    const badEnv = await createEnv({
      swarms: [{ id: 'sw1', title: 'Malformed overview', members: [member('coordinator', { role: 'coordinator' })] }],
    })
    const badPane = await openPane(badEnv)
    const origBadHandle = badEnv.backend.handle
    badEnv.backend.handle = (p, o) => {
      const res = origBadHandle(p, o)
      if (p.startsWith('/swarms/sw1') && res?.overview) return { ...res, overview: {} }
      return res
    }
    await click(button(badPane, /Malformed overview/))
    await badEnv.advance(0)
    await roBad.fireWidth(480)
    assert.equal(isStartScreenShown(badPane), false, 'missing overview.members array never shows start screen')
  })
})

// -- 4. Zero posts -> Lead briefs -> Plan change keeps screen and clock ---------------------------

test('4. zero posts -> Lead briefs -> Plan change keeps the start screen and preserves the 30 s clock', async () => {
  const clock = installFakeNow()
  const lead = member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: null })
  const w1 = member('impl-1', { status: 'working', run_state: 'running', last_post_seq: null })
  const { env, pane } = await openOverview({
    goal: null,
    plan: {},
    members: [lead, w1],
    runs: [run('impl-1')],
  })

  assert.equal(isStartScreenShown(pane), true, 'starts on start screen with zero posts')
  assert.equal(liveStartTimers(env).length, 1, '30 s timer armed')

  await clock.advance(env, 10_000)
  assert.equal(isStartScreenShown(pane), true, 'still shown at +10 s')

  // Lead posts a brief to @impl-1.
  env.backend.addPost('sw1', { author: 'coordinator', text: '@impl-1 please implement the parser' })
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: '@impl-1 please implement the parser' }),
    w1,
  ])
  await poll(env)
  assert.equal(isStartScreenShown(pane), true, 'Lead brief keeps the start screen')

  await clock.advance(env, 10_000)
  assert.equal(isStartScreenShown(pane), true, 'still shown at +20 s')

  // Lead publishes a Plan revision with Goal and threads.
  env.backend.setPlan('sw1', {
    goal: { title: 'Revised parser goal', summary: 'One clean pass.' },
    threads: [{ title: 'Parser', tasks: [{ title: 'Tokenize', owner: 'impl-1' }] }],
  })
  await poll(env)
  assert.equal(isStartScreenShown(pane), true, 'Plan change keeps the start screen')

  // Remaining time is 10 s (not reset to 30 s by brief or Plan change).
  await clock.advance(env, 9_999)
  assert.equal(isStartScreenShown(pane), true, 'still shown at 29,999 ms')
  await clock.advance(env, 1)
  assert.equal(isStartScreenShown(pane), false, 'exits at exact 30,000 ms (clock was preserved)')
  assert.equal(textOf(pane.querySelector('[data-overview-goal]')), 'Revised parser goal')
})

// -- 5. Fake timers: Run + 30 s with no extra request; no Run / Lead-only Run stays past 30 s -----

test('5. fake timers: started non-Lead Run + 30 s hides screen with zero extra SDK requests; no Run or Lead-only Run stays past 30 s with zero live timers', async (t) => {
  await t.test('started non-Lead Run + 30 s hides screen via pure env.advance (without Date.now mock) and zero extra SDK requests', async () => {
    const { env, pane } = await openOverview({
      goal: 'Timer exit goal',
      members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { status: 'working', run_state: 'running' })],
      runs: [run('impl-1')],
    })

    assert.equal(isStartScreenShown(pane), true, 'start screen shown')
    const armed = liveStartTimers(env)
    assert.equal(armed.length, 1, 'exactly one live start timer')
    assert.equal(armed[0].ms, 30_000, 'initial timer duration is 30,000 ms')

    const restBefore = env.calls.length
    const gatewayBefore = env.fake.requests.length

    await env.advance(29_999)
    assert.equal(isStartScreenShown(pane), true, 'still shown at 29,999 ms')
    assert.equal(liveStartTimers(env).length, 1, 'timer still live before 30 s')

    await env.advance(1)
    assert.equal(isStartScreenShown(pane), false, 'hidden at 30,000 ms')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, 'normal Overview Goal card appears')
    assert.equal(env.calls.length, restBefore, 'zero extra REST requests on 30 s exit')
    assert.equal(env.fake.requests.length, gatewayBefore, 'zero extra gateway requests on 30 s exit')
    assert.equal(liveStartTimers(env).length, 0, 'zero live start timers after exit')

    // Regression: once 30 s hides the start screen while the worker Run stays open with zero worker posts,
    // subsequent ordinary polls and Overview interactions keep normal Overview shown and never re-arm or flash back.
    await poll(env)
    assert.equal(isStartScreenShown(pane), false, 'unchanged poll after 30 s exit does not re-show start screen')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, 'Goal card stays visible after poll')
    assert.equal(liveStartTimers(env).length, 0, 'still zero live start timers after unchanged poll')

    env.backend.setPlan('sw1', { goal: 'Updated timer exit goal' })
    await poll(env)
    assert.equal(isStartScreenShown(pane), false, 'Plan update poll after 30 s exit does not re-show start screen')
    assert.equal(textOf(pane.querySelector('[data-overview-goal]')), 'Updated timer exit goal')
    assert.equal(liveStartTimers(env).length, 0, 'still zero live start timers after Plan update poll')

    const progressBtn = pane.querySelector('[data-overview-section="progress"] button[aria-expanded]')
    assert.equal(progressBtn !== null, true, 'Progress disclosure control is rendered')
    await click(progressBtn)
    assert.equal(progressBtn.getAttribute('aria-expanded'), 'true', 'Progress disclosure toggles cleanly')
    assert.equal(isStartScreenShown(pane), false, 'Overview interaction after 30 s exit does not re-show start screen')
    assert.equal(liveStartTimers(env).length, 0, 'still zero live start timers after Overview interaction')
  })

  await t.test('with no started non-Lead Run (even when run_state is starting or running), screen stays past 30 s with zero live 30 s timers; Run arriving later arms lazily for remaining time', async () => {
    const clock = installFakeNow()
    const { env, pane } = await openOverview({
      goal: 'No run yet',
      members: [
        member('coordinator', { role: 'coordinator' }),
        member('impl-1', { status: 'queued', run_state: 'starting' }),
        member('impl-2', { status: 'working', run_state: 'running' }),
      ],
      runs: [],
    })

    assert.equal(isStartScreenShown(pane), true, 'shown with zero Runs')
    assert.equal(liveStartTimers(env).length, 0, 'no 30 s timer is live when no Run has started')

    await clock.advance(env, 45_000)
    assert.equal(isStartScreenShown(pane), true, 'stays past 30 s when no Run has started')
    assert.equal(liveStartTimers(env).length, 0, 'still zero live 30 s timers after 45 s with no Run')

    await cleanup()
    for (const fn of cleanups.splice(0).reverse()) fn()

    // Lazy arming when Run arrives at +15 s: arms for remaining 15 s and exits at 30 s with zero extra requests.
    const clock2 = installFakeNow()
    const second = await openOverview({
      goal: 'Late run',
      members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { status: 'queued', run_state: 'planned' })],
      runs: [],
    })
    assert.equal(isStartScreenShown(second.pane), true)
    assert.equal(liveStartTimers(second.env).length, 0, 'no timer before Run arrives')

    await clock2.advance(second.env, 15_000)
    assert.equal(isStartScreenShown(second.pane), true)
    assert.equal(liveStartTimers(second.env).length, 0)

    addRun(second.env, 'sw1', 'impl-1')
    await poll(second.env)
    const armedAfter = liveStartTimers(second.env)
    assert.equal(armedAfter.length, 1, 'lazy timer arms once a non-Lead Run arrives')
    assert.equal(armedAfter[0].ms, 15_000, 'lazy timer arms for remaining 15,000 ms')

    const restBefore = second.env.calls.length
    await clock2.advance(second.env, 14_999)
    assert.equal(isStartScreenShown(second.pane), true, 'still shown at 29,999 ms')
    await clock2.advance(second.env, 1)
    assert.equal(isStartScreenShown(second.pane), false, 'hides at 30,000 ms')
    assert.equal(second.env.calls.length, restBefore, 'zero extra REST requests on lazy timer exit')
  })

  await t.test('a Lead-only Run is not a start: stays past 30 s with zero live 30 s timers', async () => {
    const clock = installFakeNow()
    const { env, pane } = await openOverview({
      goal: 'Lead run only',
      members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { status: 'queued', run_state: 'planned' })],
      runs: [run('coordinator')],
    })

    assert.equal(isStartScreenShown(pane), true, 'shown when only Lead has a Run')
    assert.equal(liveStartTimers(env).length, 0, 'no 30 s timer for Lead-only Run')

    await clock.advance(env, 45_000)
    assert.equal(isStartScreenShown(pane), true, 'stays past 30 s with Lead-only Run')
    assert.equal(liveStartTimers(env).length, 0, 'still zero live 30 s timers')
  })
})

// -- 6. Clock starts on first visible, resolved, eligible Overview --------------------------------

test('6. 30 s clock starts only on first visible, resolved, eligible Overview (not hidden pane, background tab, non-Overview tab, or zero-width mount)', async (t) => {
  await t.test('hidden pane delays clock start until pane becomes visible', async () => {
    const clock = installFakeNow()
    const ro = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env = await createEnv({
      swarms: [
        {
          id: 'sw1',
          title: 'Hidden pane swarm',
          goal: 'Hidden test',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
          runs: [run('impl-1')],
        },
      ],
    })
    const pane = await openPane(env)

    // Hide the pane before selecting the Swarm.
    await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
    await selectSwarm(env, pane, /Hidden pane swarm/, { ro, width: 480 })

    assert.equal(liveStartTimers(env).length, 0, 'no 30 s timer while pane is hidden')
    await clock.advance(env, 40_000)
    assert.equal(liveStartTimers(env).length, 0, 'clock did not start while pane was hidden')

    // Reveal the pane -> start screen is shown and full 30 s clock begins now.
    await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(true))
    await settle()
    await ro.fireWidth(480)

    assert.equal(isStartScreenShown(pane), true, 'start screen visible when pane is revealed')
    assert.equal(liveStartTimers(env).length, 1, '30 s timer starts when pane becomes visible')
    await clock.advance(env, 29_999)
    assert.equal(isStartScreenShown(pane), true, 'full 30 s runs from first visible reveal')
    await clock.advance(env, 1)
    assert.equal(isStartScreenShown(pane), false, 'exits 30 s after reveal')
  })

  await t.test('background window (document.visibilityState === hidden) delays clock start until foregrounded', async () => {
    const clock = installFakeNow()
    const ro = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env = await createEnv({
      swarms: [
        {
          id: 'sw1',
          title: 'Background doc swarm',
          goal: 'Doc hidden test',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
          runs: [run('impl-1')],
        },
      ],
    })
    const pane = await openPane(env)

    await setDocumentHidden(true)
    await selectSwarm(env, pane, /Background doc swarm/, { ro, width: 480 })

    assert.equal(liveStartTimers(env).length, 0, 'no 30 s timer while document is hidden')
    await clock.advance(env, 40_000)
    assert.equal(liveStartTimers(env).length, 0, 'clock did not start while document was hidden')

    await setDocumentHidden(false)
    await ro.fireWidth(480)

    assert.equal(isStartScreenShown(pane), true, 'start screen visible on foreground')
    assert.equal(liveStartTimers(env).length, 1, '30 s timer starts on foreground')
    await clock.advance(env, 29_999)
    assert.equal(isStartScreenShown(pane), true, 'full 30 s runs from foreground')
    await clock.advance(env, 1)
    assert.equal(isStartScreenShown(pane), false, 'exits 30 s after foreground')
  })

  await t.test('non-Overview tab selected while detail resolves delays clock start until Overview tab is viewed', async () => {
    const clock = installFakeNow()
    const ro = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env = await createEnv({
      swarms: [
        {
          id: 'sw1',
          title: 'Board first swarm',
          goal: 'Tab gate test',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
          runs: [run('impl-1')],
          posts: [{ author: 'coordinator', text: '@impl-1 kickoff' }],
        },
      ],
    })
    const pane = await openPane(env)

    const origHandle = env.backend.handle
    let resolveDetail = null
    env.backend.handle = (p, o) => {
      if (p.startsWith('/swarms/sw1')) {
        return new Promise((resolve) => {
          resolveDetail = () => {
            env.backend.handle = origHandle
            resolve(origHandle(p, o))
          }
        })
      }
      return origHandle(p, o)
    }

    await click(button(pane, /Board first swarm/))
    const pending = env.liveTimeouts().filter((t) => t.ms === 0).map((t) => ((t.live = false), t.fn()))
    await settle()

    // Switch to Board before detail resolves.
    await click(button(pane, 'Board'))
    await act(async () => {
      resolveDetail()
      await Promise.all(pending)
    })
    await settle()

    assert.equal(liveStartTimers(env).length, 0, 'no 30 s timer while on Board tab')
    await clock.advance(env, 40_000)
    assert.equal(liveStartTimers(env).length, 0, '40 s on Board does not start Overview clock')

    // Switch to Overview now -> full 30 s clock starts.
    await click(button(pane, 'Overview'))
    await ro.fireWidth(480)

    assert.equal(isStartScreenShown(pane), true, 'start screen shown on first visit to Overview')
    assert.equal(liveStartTimers(env).length, 1, '30 s timer starts on first Overview visit')
    await clock.advance(env, 29_999)
    assert.equal(isStartScreenShown(pane), true, 'full 30 s runs from first Overview visit')
    await clock.advance(env, 1)
    assert.equal(isStartScreenShown(pane), false, 'exits 30 s after first Overview visit')
  })

  await t.test('zero-width mount delays clock start until ResizeObserver / layout reports non-zero width, then disconnects its observer', async () => {
    const clock = installFakeNow()
    const { env, pane, ro, layout } = await openOverview(
      {
        goal: 'Zero width test',
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
        runs: [run('impl-1')],
      },
      { width: 0, autoResize: false },
    )

    assert.equal(isStartScreenShown(pane), true, 'start screen renders in DOM')
    assert.equal(liveStartTimers(env).length, 0, 'no 30 s timer at zero width')

    await ro.fireWidth(0, { onlyNonTeam: true })
    await clock.advance(env, 40_000)
    assert.equal(isStartScreenShown(pane), true, 'stays shown after 40 s at zero width')
    assert.equal(liveStartTimers(env).length, 0, 'still no 30 s timer at zero width')

    // Report non-zero width -> clock starts now, and the start-screen ResizeObserver disconnects once known.
    layout.setWidth(380)
    await ro.fireWidth(380, { onlyNonTeam: true })

    assert.equal(liveStartTimers(env).length, 1, '30 s timer starts once non-zero width is observed')
    assert.equal(ro.startCounts().live, 0, 'start-screen ResizeObserver disconnects once width is known')

    await clock.advance(env, 29_999)
    assert.equal(isStartScreenShown(pane), true, 'still shown 29,999 ms after first non-zero width')
    await clock.advance(env, 1)
    assert.equal(isStartScreenShown(pane), false, 'exits 30,000 ms after first non-zero width')
  })
})

// -- 7. Tab round trip keeps clock; Board, Members, Graph show real data --------------------------

test('7. Board, Members, and Graph show real data while Overview shows start screen, and tab round trip keeps elapsed clock', async (t) => {
  await t.test('visiting Board, Members, and Graph shows real data and returning to Overview preserves elapsed time', async () => {
    const clock = installFakeNow()
    const { env, pane, ro } = await openOverview({
      goal: 'Tab round trip goal',
      plan: {
        goal: 'Tab round trip goal',
        threads: [{ title: 'Core', tasks: [{ title: 'Implement core', owner: 'impl-1' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: '@impl-1 build core' }),
        member('impl-1', { status: 'working', run_state: 'running', last_post_seq: null }),
      ],
      runs: [run('impl-1')],
      posts: [{ author: 'coordinator', text: '@impl-1 build core' }],
    })

    assert.equal(isStartScreenShown(pane), true, 'Overview shows start screen at t=0')
    await clock.advance(env, 10_000)

    // Board shows real Lead brief post (not start screen).
    await click(button(pane, 'Board'))
    assert.equal(absent(pane, '[data-seq="1"]'), false, 'Board renders real post #1')
    const post1Text = textOf(pane.querySelector('[data-seq="1"]'))
    assert.match(post1Text, /@impl-1/, 'Board post #1 includes routed @impl-1 mention')
    assert.match(post1Text, /build core/, 'Board post #1 includes brief body text')
    assert.equal(isStartScreenShown(pane), false, 'Board does not render start screen')
    await clock.advance(env, 5_000)

    // Members shows real roster rows.
    await click(button(pane, 'Members'))
    assert.equal(memberRow(pane, 'coordinator') !== null, true, 'Members shows real coordinator row')
    assert.equal(memberRow(pane, 'impl-1') !== null, true, 'Members shows real impl-1 row')
    await clock.advance(env, 5_000)

    // Graph shows real Graph tab and post summary.
    await click(button(pane, 'Graph'))
    assert.equal(absent(pane, '[data-graph-tab]'), false, 'Graph tab renders real Graph view')
    assert.match(textOf(pane.querySelector('[data-graph-summary]')), /\b1\b/)

    // Return to Overview at t=20 s: start screen is still shown, and only 10 s remain (not reset to 30 s).
    await click(button(pane, 'Overview'))
    await ro.fireWidth(480)
    assert.equal(isStartScreenShown(pane), true, 'Overview still shows start screen at t=20 s')

    await clock.advance(env, 9_999)
    assert.equal(isStartScreenShown(pane), true, 'still shown at t=29,999 ms')
    await clock.advance(env, 1)
    assert.equal(isStartScreenShown(pane), false, 'exits at exact t=30,000 ms after round trip')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false)
  })

  await t.test('if 30 s finishes while away on Board, returning to Overview shows normal Overview immediately', async () => {
    const clock = installFakeNow()
    const { env, pane, ro } = await openOverview({
      goal: 'Elapsed while away',
      members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
      runs: [run('impl-1')],
    })

    assert.equal(isStartScreenShown(pane), true)
    await clock.advance(env, 10_000)
    await click(button(pane, 'Board'))
    await clock.advance(env, 25_000)

    await click(button(pane, 'Overview'))
    await ro.fireWidth(480)
    assert.equal(isStartScreenShown(pane), false, 'normal Overview shows immediately when 30 s elapsed while on Board')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false)
  })
})

// -- 8. Swarm switch, scope change, dispose, and fresh reader -------------------------------------

test('8. Swarm switch, scope change, and dispose clear/cancel clock and timer; a fresh reader starts its own clock', async (t) => {
  await t.test('Swarm switch cancels the old timer and starts an independent 30 s clock for the other Swarm', async () => {
    const clock = installFakeNow()
    const ro = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env = await createEnv({
      swarms: [
        {
          id: 'sw1',
          title: 'Alpha swarm',
          goal: 'Alpha goal',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
          runs: [run('impl-1')],
        },
        {
          id: 'sw2',
          title: 'Beta swarm',
          goal: 'Beta goal',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-2')],
          runs: [run('impl-2')],
        },
      ],
    })
    const pane = await openPane(env)

    await selectSwarm(env, pane, /Alpha swarm/, { ro, width: 480 })
    assert.equal(isStartScreenShown(pane), true, 'Alpha shows start screen')
    assert.equal(liveStartTimers(env).length, 1, 'Alpha has 1 live timer')

    await clock.advance(env, 15_000)
    await click(button(pane, 'Swarms'))
    assert.equal(liveStartTimers(env).length, 0, 'leaving Alpha cancels its timer')

    await selectSwarm(env, pane, /Beta swarm/, { ro, width: 480 })
    assert.equal(isStartScreenShown(pane), true, 'Beta shows start screen')
    const betaTimers = liveStartTimers(env)
    assert.equal(betaTimers.length, 1, 'Beta has 1 live timer')
    assert.equal(betaTimers[0].ms, 30_000, 'Beta gets its own fresh 30 s clock')

    await clock.advance(env, 15_000)
    assert.equal(isStartScreenShown(pane), true, 'Beta is still shown 15 s in (does not inherit Alpha elapsed time)')
    await clock.advance(env, 15_000)
    assert.equal(isStartScreenShown(pane), false, 'Beta exits at its own 30 s mark')

    // Switching back to Alpha starts a fresh 30 s clock (Swarm switch cleared Alpha's old clock).
    await click(button(pane, 'Swarms'))
    await selectSwarm(env, pane, /Alpha swarm/, { ro, width: 480 })
    assert.equal(isStartScreenShown(pane), true, 'Alpha shows start screen again after Swarm switch cleared its clock')
    const alphaAgain = liveStartTimers(env)
    assert.equal(alphaAgain.length, 1, 'Alpha gets 1 fresh timer after Swarm switch')
    assert.equal(alphaAgain[0].ms, 30_000, 'Alpha gets a full 30 s clock after Swarm switch')
  })

  await t.test('scope changes (profile, connectionId, focusedSessionOwner) clear the clock and cancel the timer even for the same Swarm id', async () => {
    const scopeChanges = [
      {
        label: 'profile switch',
        move: (env) => env.fake.profile.set('work'),
        back: (env) => env.fake.profile.set('default'),
      },
      {
        label: 'connectionId switch',
        move: (env) => env.fake.connectionId.set('conn-2'),
        back: (env) => env.fake.connectionId.set(null),
      },
      {
        label: 'focusedSessionOwner switch',
        move: (env) => env.fake.focusedSessionOwner.set({ connectionId: 'conn-2', profile: 'work' }),
        back: (env) => env.fake.focusedSessionOwner.set(null),
      },
    ]

    for (const sc of scopeChanges) {
      const clock = installFakeNow()
      const { env, pane, ro } = await openOverview({
        goal: `Scope ${sc.label}`,
        members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
        runs: [run('impl-1')],
      })
      assert.equal(isStartScreenShown(pane), true, `${sc.label}: shown initially`)
      assert.equal(liveStartTimers(env).length, 1, `${sc.label}: 1 timer initially`)

      await clock.advance(env, 20_000)
      await act(async () => sc.move(env))
      await env.advance(0)
      assert.equal(liveStartTimers(env).length, 0, `${sc.label}: scope change cancels timer`)

      // Returning to the original scope and reopening the SAME Swarm id ('sw1') must start a fresh 30 s clock.
      await act(async () => sc.back(env))
      await env.advance(0)
      await selectSwarm(env, pane, /Ship checkout/, { ro, width: 480 })
      assert.equal(isStartScreenShown(pane), true, `${sc.label}: sw1 shows start screen again after scope reset`)
      const freshTimers = liveStartTimers(env)
      assert.equal(freshTimers.length, 1, `${sc.label}: 1 fresh timer`)
      assert.equal(freshTimers[0].ms, 30_000, `${sc.label}: full 30 s clock restarted (old clock cleared)`)

      await clock.advance(env, 15_000)
      assert.equal(isStartScreenShown(pane), true, `${sc.label}: still shown 15 s into fresh clock (would have exited at 10 s if old clock survived)`)

      await cleanup()
      for (const fn of cleanups.splice(0).reverse()) fn()
    }
  })

  await t.test('dispose (env.unload) cancels the live start timer cleanly', async () => {
    const { env, pane } = await openOverview({
      goal: 'Dispose test',
      members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
      runs: [run('impl-1')],
    })
    assert.equal(isStartScreenShown(pane), true)
    assert.equal(liveStartTimers(env).length, 1, 'timer live before dispose')

    await act(async () => {
      env.unload()
    })
    assert.equal(liveStartTimers(env).length, 0, 'dispose cancels the start timer')
  })

  await t.test('a fresh reader (new plugin registration on the same backend) starts its own 30 s clock', async () => {
    const clock = installFakeNow()
    const backend = fakeBackend({
      swarms: [
        {
          id: 'sw1',
          title: 'Shared swarm',
          goal: 'Fresh reader goal',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1')],
          runs: [run('impl-1')],
        },
      ],
    })

    // Reader 1 watches sw1 until 30 s elapses and the start screen leaves.
    const ro1 = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env1 = await createEnv({ backend })
    try {
      const pane1 = await openPane(env1)
      await selectSwarm(env1, pane1, /Shared swarm/, { ro: ro1, width: 480 })
      assert.equal(isStartScreenShown(pane1), true, 'reader 1 starts on start screen')
      await clock.advance(env1, 30_000)
      assert.equal(isStartScreenShown(pane1), false, 'reader 1 exits after 30 s')
    } finally {
      await cleanup()
      env1.unload()
    }

    // Reader 2 registers freshly against the SAME backend and opens the SAME sw1.
    const ro2 = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env2 = await createEnv({ backend })
    const pane2 = await openPane(env2)
    await selectSwarm(env2, pane2, /Shared swarm/, { ro: ro2, width: 480 })

    assert.equal(isStartScreenShown(pane2), true, 'fresh reader starts its own clock and shows start screen')
    const timers2 = liveStartTimers(env2)
    assert.equal(timers2.length, 1, 'fresh reader arms its own 30 s timer')
    assert.equal(timers2[0].ms, 30_000)

    await clock.advance(env2, 29_999)
    assert.equal(isStartScreenShown(pane2), true, 'fresh reader stays shown until its own 30 s elapses')
    await clock.advance(env2, 1)
    assert.equal(isStartScreenShown(pane2), false, 'fresh reader exits after its own 30 s')
  })
})

// -- 9. TeamSection not remounted on exit; Team tile filter behavior ------------------------------

test('9. TeamSection is never remounted on exit; clicking a Team tile keeps start screen, pressed state, and All; exit rule ignores filter', async (t) => {
  await t.test('clicking a Team tile keeps start screen, sets aria-pressed, keeps All, and unfiltered worker post exits without remounting TeamSection', async () => {
    const TEAM_STAMP = Symbol('team-section-identity')
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', run_state: 'running', last_post_seq: null }),
      member('impl-2', { status: 'working', run_state: 'running', last_post_seq: null }),
    ]
    const plan = {
      goal: 'Filter & Team identity',
      threads: [
        { title: 'One', tasks: [{ title: 'Task 1', owner: 'impl-1' }] },
        { title: 'Two', tasks: [{ title: 'Task 2', owner: 'impl-2' }] },
      ],
    }
    const { env, pane, ro } = await openOverview({ plan, members, runs: [run('impl-1')] })

    assert.equal(isStartScreenShown(pane), true)
    const teamBefore = teamSection(pane)
    assert.equal(teamBefore !== null, true, 'TeamSection exists')
    teamBefore[TEAM_STAMP] = 'live-team'
    assert.deepEqual(ro.teamCounts(), { created: 1, disconnected: 0, live: 1 }, 'TeamSection has 1 live ResizeObserver')

    // Click @impl-1 tile: start screen stays, tile is pressed, All stays available.
    await click(pane.querySelector('[data-team-tile="impl-1"]'))
    assert.equal(isStartScreenShown(pane), true, 'clicking Team tile keeps start screen')
    assert.equal(pane.querySelector('[data-team-tile="impl-1"]')?.getAttribute('aria-pressed'), 'true')
    assert.equal(absent(pane, '[data-team-tile="all"]'), false, 'All tile stays available')
    assert.equal(pane.querySelector('[data-team-tile="all"]')?.getAttribute('aria-pressed'), 'false')

    // Filtered-OUT worker (@impl-2) posts: exit rule ignores the filter and leaves at once, WITHOUT remounting TeamSection!
    env.backend.addPost('sw1', { author: 'impl-2', text: 'Task 2 checkpoint' })
    env.backend.setMembers('sw1', [
      members[0],
      members[1],
      member('impl-2', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Task 2 checkpoint' }),
    ])
    await poll(env)

    assert.equal(isStartScreenShown(pane), false, 'filtered-out worker post exits start screen immediately')
    const teamAfter = teamSection(pane)
    assert.equal(teamBefore === teamAfter, true, 'TeamSection DOM element is the exact same instance (not remounted)')
    assert.equal(teamAfter?.[TEAM_STAMP], 'live-team', 'TeamSection stamp survived exit')
    assert.deepEqual(ro.teamCounts(), { created: 1, disconnected: 0, live: 1 }, 'TeamSection ResizeObserver was not recreated')
    assert.equal(pane.querySelector('[data-team-tile="impl-1"]')?.getAttribute('aria-pressed'), 'true', 'Team filter selection survived exit')

    // Clicking All restores unfiltered view cleanly.
    await click(pane.querySelector('[data-team-tile="all"]'))
    assert.equal(pane.querySelector('[data-team-tile="all"]')?.getAttribute('aria-pressed'), 'true')
  })

  await t.test('30 s timer exit also keeps the exact same TeamSection instance without remounting', async () => {
    const TEAM_STAMP = Symbol('team-timer-identity')
    const { env, pane, ro } = await openOverview({
      goal: 'Timer team preservation',
      members: [
        member('coordinator', { role: 'coordinator' }),
        member('impl-1', { status: 'working' }),
        member('impl-2', { status: 'working' }),
        member('gamma', { status: 'working' }),
        member('delta', { status: 'working' }),
      ],
      runs: [run('impl-1')],
    })

    assert.equal(isStartScreenShown(pane), true)
    const teamBefore = teamSection(pane)
    teamBefore[TEAM_STAMP] = 'same-across-30s'
    await ro.fireWidth(120)
    assert.equal(absent(pane, '[data-team-more]'), false, 'TeamSection internal slots state set to narrow (+N)')
    assert.deepEqual(ro.teamCounts(), { created: 1, disconnected: 0, live: 1 })

    await env.advance(30_000)

    assert.equal(isStartScreenShown(pane), false, 'start screen exited at 30 s')
    const teamAfter = teamSection(pane)
    assert.equal(teamBefore === teamAfter, true, 'TeamSection DOM element survived 30 s exit without remount')
    assert.equal(teamAfter?.[TEAM_STAMP], 'same-across-30s')
    assert.deepEqual(ro.teamCounts(), { created: 1, disconnected: 0, live: 1 }, 'TeamSection ResizeObserver untouched across 30 s exit')
    assert.equal(absent(pane, '[data-team-more]'), false, 'TeamSection internal slots state preserved without remount')
  })
})

// -- 10. Picture stage, ants, placeholders, motion, poll stability, reduced motion ----------------

test('10. picture stage, stable row-order ants & placeholders, outbound/return dot motion, poll stability, and reduced motion', async (t) => {
  await t.test('picture stage is aria-hidden, compact (~320x156, centred, shrinks to fit), non-interactive, with 3 curved paths and no SVG animateMotion or style keyframes', async () => {
    const { pane } = await openOverview({
      members: [
        member('coordinator', { role: 'coordinator' }),
        member('w-queued', { status: 'queued', run_state: 'planned' }),
        member('w-idle', { status: 'idle', run_state: 'stopped' }),
        member('impl-1', { status: 'working', run_state: 'running' }),
      ],
    })

    assert.equal(isStartScreenShown(pane), true)
    const root = startRootEl(pane)
    const stage = pictureStageEl(pane)
    assert.equal(stage !== null, true, 'picture stage exists')
    assert.equal(stage.closest('[aria-hidden="true"]') !== null, true, 'picture stage is aria-hidden="true"')
    assert.equal(stage.querySelectorAll('button, a, input, [tabindex]').length, 0, 'picture stage has zero interactive/focusable controls')

    // Compact (~320x156), centred, not full width, shrinks to fit.
    const svg = [...stage.querySelectorAll('svg')].find((el) => el.querySelectorAll('path').length >= 3 && !el.closest('[data-ant]'))
    assert.equal(svg !== null, true, 'picture stage contains an SVG with curved connector paths')
    const vb = (svg.getAttribute('viewBox') ?? '').trim().split(/\s+/).map(Number)
    assert.equal(vb.length, 4, 'SVG has a 4-number viewBox')
    const [, , vbW, vbH] = vb
    assert.equal(vbW >= 260 && vbW <= 380, true, `compact viewBox width ~320 (got ${vbW})`)
    assert.equal(vbH >= 120 && vbH <= 200, true, `compact viewBox height ~156 (got ${vbH})`)
    assert.equal(vbW / vbH >= 1.6 && vbW / vbH <= 2.5, true, `compact aspect ratio ~320/156 (got ${(vbW / vbH).toFixed(2)})`)

    const stageMaxW = parseCssPx(stage.style.maxWidth) ?? parseCssPx(svg.style.maxWidth) ?? parseCssPx(stage.style.width) ?? parseCssPx(svg.style.width)
    assert.equal(stageMaxW !== null && stageMaxW >= 260 && stageMaxW <= 360, true, `stage width bounded ~320 px (got ${stageMaxW})`)
    const shrinks = stage.style.width === '100%' || stage.style.maxWidth === '100%' || svg.style.width === '100%' || svg.style.maxWidth === '100%'
    assert.equal(shrinks, true, 'stage shrinks to fit narrow containers')
    assert.equal(isCenteredInStart(stage, root) || isCenteredInStart(svg, root), true, 'stage is centred')

    // 3 curved Bezier paths joining queen and 3 workers.
    const curvedPaths = [...svg.querySelectorAll('path')].filter((p) => /[QC]/i.test(p.getAttribute('d') ?? ''))
    assert.equal(curvedPaths.length, 3, 'exactly 3 curved paths connect queen to the 3 worker slots')

    // Zero SVG <animateMotion> / <animate> and zero <style> tags (@keyframes).
    assert.equal(pane.querySelectorAll('animateMotion, animate, animateTransform, style').length, 0, 'no SVG animateMotion or injected style tags')
  })

  await t.test('queen stays still; 5-worker roster picks first 3 non-retired non-Lead rows in stable row order (not urgency, not filter) with working pose', async () => {
    // Distinct antHueIndex values: old-1=8, w-queued=4, w-idle=11, impl-1=5, gamma=6, delta=1.
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_010 }),
      member('w-queued', { status: 'queued', run_state: 'planned' }),
      member('w-idle', { status: 'idle', run_state: 'stopped' }),
      member('impl-1', { status: 'working', run_state: 'running' }),
      member('gamma', { status: 'working', run_state: 'running' }),
      member('delta', { status: 'working', run_state: 'running' }),
    ]
    const { pane } = await openOverview({ members })

    const stage = pictureStageEl(pane)
    assert.equal(stage !== null, true)
    const ants = [...stage.querySelectorAll('[data-ant]')]
    const queens = ants.filter((el) => el.getAttribute('data-ant') === 'queen')
    const workers = ants.filter((el) => el.getAttribute('data-ant') !== 'queen')

    assert.equal(queens.length, 1, 'exactly 1 queen in picture')
    assert.equal(queens[0].getAttribute('data-ant-pose'), 'still', 'queen stays still')
    assert.equal(workers.length, 3, 'exactly 3 workers in picture')
    assert.deepEqual(
      workers.map((el) => el.getAttribute('data-ant-pose')),
      ['working', 'working', 'working'],
      'all 3 scene workers use working pose',
    )
    const expectedHues = ['w-queued', 'w-idle', 'impl-1'].map((n) => `hue-${antHueIndex(n)}`)
    assert.deepEqual(
      workers.map((el) => el.getAttribute('data-ant')),
      expectedHues,
      'workers follow stable non-retired row order (skipping retired old-1, ignoring urgency of gamma/delta)',
    )

    // Filtering Team on @gamma must NOT change the picture ants.
    await click(pane.querySelector('[data-team-tile="gamma"]'))
    const workersAfterFilter = [...pictureStageEl(pane).querySelectorAll('[data-ant]')].filter((el) => el.getAttribute('data-ant') !== 'queen')
    assert.deepEqual(
      workersAfterFilter.map((el) => el.getAttribute('data-ant')),
      expectedHues,
      'picture workers are unaffected by Team filter',
    )
  })

  await t.test('smaller teams (1 worker, and all-retired workers) pad to 3 working ants with decorative placeholders absent from Team, counts, and accessible names', async () => {
    // Case A: 1 non-retired worker -> 1 real + 2 decorative placeholders.
    const { pane } = await openOverview({
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('impl-1', { status: 'queued', run_state: 'planned' }),
      ],
    })
    const stage = pictureStageEl(pane)
    assert.equal(stage !== null, true, 'picture stage renders for 1-worker team')
    const ants = [...stage.querySelectorAll('[data-ant]')]
    const workers = ants.filter((el) => el.getAttribute('data-ant') !== 'queen')
    assert.equal(workers.length, 3, '1-worker team pads picture to 3 working ants')
    assert.equal(workers[0].getAttribute('data-ant'), `hue-${antHueIndex('impl-1')}`, 'first slot uses the real worker hue')
    assert.deepEqual(
      workers.map((el) => el.getAttribute('data-ant-pose')),
      ['working', 'working', 'working'],
    )
    const huesBeforeFilter = workers.map((el) => el.getAttribute('data-ant'))

    // Placeholders are absent from Team tiles, Members tab count, and accessible labels.
    assert.deepEqual(
      [...pane.querySelectorAll('[data-team-tile]')].map((el) => el.getAttribute('data-team-tile')),
      ['all', 'impl-1'],
      'Team shows only All and real worker impl-1 (no placeholders)',
    )
    assert.equal(textOf(pane.querySelector('[data-tab="members"] [data-tab-count]')), '1', 'Members tab count excludes placeholders')

    // Filtering Team keeps placeholder identities stable.
    await click(pane.querySelector('[data-team-tile="impl-1"]'))
    const huesAfterFilter = [...pictureStageEl(pane).querySelectorAll('[data-ant]')]
      .filter((el) => el.getAttribute('data-ant') !== 'queen')
      .map((el) => el.getAttribute('data-ant'))
    assert.deepEqual(huesAfterFilter, huesBeforeFilter, 'placeholder identities do not change when filtering')

    // Members tab shows only real Members (no placeholders).
    await click(button(pane, 'Members'))
    assert.deepEqual(
      [...pane.querySelectorAll('[data-member-row]')].map((el) => el.getAttribute('data-member-row')),
      ['coordinator', 'impl-1'],
      'Members tab contains zero placeholders',
    )

    // Case B: all workers retired without posting -> still eligible, 3 placeholders in picture, zero non-retired workers in picture.
    await cleanup()
    for (const fn of cleanups.splice(0).reverse()) fn()

    const retiredOnly = await openOverview({
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('old-1', { status: 'done', run_state: 'killed', killed_at: 1_800_000_020, last_post_seq: null }),
      ],
    })
    assert.equal(isStartScreenShown(retiredOnly.pane), true, 'Swarm with only retired non-posting worker stays eligible')
    const retiredStage = pictureStageEl(retiredOnly.pane)
    const retiredStageWorkers = [...retiredStage.querySelectorAll('[data-ant]')].filter((el) => el.getAttribute('data-ant') !== 'queen')
    assert.equal(retiredStageWorkers.length, 3, 'all-retired team pads to 3 decorative working placeholders')
    assert.deepEqual(
      retiredStageWorkers.map((el) => el.getAttribute('data-ant-pose')),
      ['working', 'working', 'working'],
    )
  })

  await t.test('mid-cycle frame shows outbound (queen hue) and return (worker hue) dots with visible offset; workers bob staggered; queen never animates; animations cancel on exit', async () => {
    const spy = installAnimateSpy({ reduced: false })
    const workerNames = ['w-queued', 'w-idle', 'impl-1'] // Distinct hues: 4, 11, 5; queen hue is 8.
    const { env, pane } = await openOverview({
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('w-queued', { status: 'queued', run_state: 'planned' }),
        member('w-idle', { status: 'idle', run_state: 'stopped' }),
        member('impl-1', { status: 'working', run_state: 'running' }),
      ],
      runs: [run('impl-1')],
    })

    const stage = pictureStageEl(pane)
    assert.equal(stage !== null, true)
    const stageAnims = spy.activeIn(stage)
    const queenAnt = stage.querySelector('[data-ant="queen"]')
    const workerAnts = [...stage.querySelectorAll('[data-ant]')].filter((el) => el.getAttribute('data-ant') !== 'queen')

    // Queen must NOT be animated.
    const queenAnims = stageAnims.filter((r) => r.target === queenAnt || r.target.contains(queenAnt))
    assert.equal(queenAnims.length, 0, 'queen ant never bobs or animates')

    // 3 worker bob animations, staggered (not all identical delay).
    const bobAnims = stageAnims.filter((r) => workerAnts.some((w) => r.target === w || r.target.contains(w)))
    assert.equal(bobAnims.length, 3, 'each of the 3 scene workers has a bob animation')
    assert.equal(bobAnims.every((r) => animTiming(r.options).iterations === Infinity), true, 'worker bob loops infinitely')
    const bobDelays = new Set(bobAnims.map((r) => animTiming(r.options).delay))
    assert.equal(bobDelays.size >= 2, true, 'worker bob delays are staggered')

    // Dot animations: 3 outbound (queen hue) + 3 return (each worker hue).
    const dotAnims = stageAnims.filter((r) => !r.target.matches?.('[data-ant]') && r.target.querySelector?.('[data-ant]') === null)
    const queenPalette = huePaletteSet('coordinator')
    const workerPalettes = workerNames.map((n) => ({ name: n, set: huePaletteSet(n) }))

    const outbound = dotAnims.filter((r) => queenPalette.has(dotColourOf(r.target)))
    const returning = dotAnims.filter((r) => workerPalettes.some((wp) => wp.set.has(dotColourOf(r.target))))

    assert.equal(outbound.length, 3, '3 outbound dots use the queen palette colour')
    assert.equal(returning.length, 3, '3 return dots use the worker palette colours')
    for (const wp of workerPalettes) {
      assert.equal(
        returning.some((r) => wp.set.has(dotColourOf(r.target))),
        true,
        `return dot matches worker ${wp.name} palette`,
      )
    }

    for (const rec of [...outbound, ...returning]) {
      const timing = animTiming(rec.options)
      assert.equal(timing.iterations, Infinity, 'dot animation loops infinitely')
      assert.equal(timing.duration >= 1800 && timing.duration <= 3200, true, `dot cycle ~2.4 s (got ${timing.duration} ms)`)
      assert.equal(animMovesPosition(rec), true, 'dot animation moves along a path')
    }

    // Staggered outbound phases and visible offset between outbound and return.
    const cycleMs = animTiming(outbound[0].options).duration
    const outPhases = outbound.map((r) => phaseAt(r, 3600))
    const retPhases = returning.map((r) => phaseAt(r, 3600))
    assert.equal(new Set(outPhases.map((p) => Math.round(p))).size >= 2, true, 'outbound lanes are staggered')

    // Every outbound/return phase pair has a visible offset (not all in lockstep), and mid-cycle frames show BOTH directions simultaneously.
    const hasOffset = outPhases.some((op) => retPhases.every((rp) => circularDist(op, rp, cycleMs) >= 200)) ||
      outPhases.some((op, idx) => circularDist(op, retPhases[idx], cycleMs) >= 300)
    assert.equal(hasOffset, true, 'outbound and return dots have a visible phase offset')

    let bothVisibleFrames = 0
    for (let t = 3000; t < 3000 + cycleMs; t += 100) {
      const outVisible = outbound.some((r) => opacityAtTime(r, t) > 0.1)
      const retVisible = returning.some((r) => opacityAtTime(r, t) > 0.1)
      if (outVisible && retVisible) bothVisibleFrames += 1
    }
    assert.equal(bothVisibleFrames > 0, true, 'mid-cycle frame shows both outbound (queen hue) and return (worker hue) dots simultaneously')

    // Exiting the start screen cancels every start-screen animation cleanly.
    const startRoot = startRootEl(pane)
    const startAnimsBeforeExit = spy.activeIn(startRoot)
    assert.equal(
      startAnimsBeforeExit.length >= 9,
      true,
      `at least 9 active start-screen animations before exit (got ${startAnimsBeforeExit.length})`,
    )

    await env.advance(30_000)
    assert.equal(isStartScreenShown(pane), false)
    assert.equal(
      startAnimsBeforeExit.every((r) => r.cancelled),
      true,
      'all start-screen animations cancel cleanly on exit',
    )
  })

  await t.test('ordinary polls do not remount the picture or restart animations; exact Animation instances survive a full return cycle across polls', async () => {
    const STAGE_STAMP = Symbol('stage-identity')
    const QUEEN_STAMP = Symbol('queen-identity')
    const clock = installFakeNow()
    const spy = installAnimateSpy({ reduced: false })
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: null }),
      member('w-queued', { status: 'queued', run_state: 'planned' }),
      member('w-idle', { status: 'idle', run_state: 'stopped' }),
      member('impl-1', { status: 'working', run_state: 'running' }),
    ]
    const { env, pane } = await openOverview({ members, runs: [run('impl-1')] })

    const stageBefore = pictureStageEl(pane)
    assert.equal(stageBefore !== null, true, 'picture stage renders before polls')
    const queenBefore = stageBefore.querySelector('[data-ant="queen"]')
    stageBefore[STAGE_STAMP] = 'stable-stage'
    queenBefore[QUEEN_STAMP] = 'stable-queen'
    const animIdsBefore = spy.activeIn(stageBefore).map((r) => r.id)
    assert.equal(animIdsBefore.length >= 9, true, 'picture animations started on initial mount')

    // Advance half a cycle (1.2 s), run an unchanged poll, a Lead brief poll, and a Plan revision poll, then complete the full 2.4 s cycle.
    await clock.advance(env, 1_200)
    await poll(env)

    env.backend.addPost('sw1', { author: 'coordinator', text: '@impl-1 status check' })
    env.backend.setMembers('sw1', [
      member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: 1, last_post_preview: '@impl-1 status check' }),
      ...members.slice(1),
    ])
    await poll(env)

    env.backend.setPlan('sw1', { goal: 'Updated plan mid-cycle' })
    await poll(env)

    await clock.advance(env, 1_400) // Total 2,600 ms > 2,400 ms full return cycle across polls.
    await poll(env)

    const stageAfter = pictureStageEl(pane)
    const queenAfter = stageAfter?.querySelector('[data-ant="queen"]')
    assert.equal(stageBefore === stageAfter, true, 'picture stage DOM node was not remounted across polls')
    assert.equal(stageAfter?.[STAGE_STAMP], 'stable-stage')
    assert.equal(queenBefore === queenAfter, true, 'queen DOM node was not remounted across polls')
    assert.equal(queenAfter?.[QUEEN_STAMP], 'stable-queen')
    assert.deepEqual(
      spy.activeIn(stageAfter).map((r) => r.id),
      animIdsBefore,
      'exact same Animation instances survive polls across a full return cycle without restart',
    )
    assert.equal(spy.countsIn(stageAfter).cancelled, 0, 'zero picture animations were cancelled across polls')
  })

  await t.test('under reduced motion, zero WAAPI animations and zero ant walk tickers are created while text remains readable', async () => {
    const spy = installAnimateSpy({ reduced: true })
    const { env, pane } = await openOverview({
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('impl-1', { status: 'working', run_state: 'running' }),
      ],
    })

    assert.equal(isStartScreenShown(pane), true, 'start screen still renders under reduced motion')
    const startRoot = startRootEl(pane)
    const stage = pictureStageEl(pane)
    assert.equal(spy.allIn(startRoot).length, 0, 'zero animations created inside start screen under reduced motion')
    assert.equal(liveAntTickers(env).length, 0, 'zero ant walk ticker intervals under reduced motion')
    assert.equal(
      [...stage.querySelectorAll('[data-ant-pose="working"]')].every((el) => el.getAttribute('data-ant-frame') === 'walk1'),
      true,
      'working ants hold their first frame under reduced motion',
    )
    assert.equal(textOf(startHeadingEl(pane)), START_HEADING_EN, 'heading stays readable under reduced motion')
    assert.equal(textOf(startRoot).includes(START_STATUS_EN), true, 'status line stays readable without animation')
  })
})

// -- 11. Accessibility, ordered list, 340 px column, and en / pt-BR copy --------------------------

test('11. localized heading, ordered list of 3 steps with decorative ant tiles (<= 340 px column), non-live status line, and exact en / pt-BR copy', async (t) => {
  await t.test('en copy, heading, ol steps, 340 px column cap, role word Coordinator, and non-live status line', async () => {
    const { pane } = await openOverview(
      { members: [member('coordinator', { role: 'coordinator' }), member('impl-1')] },
      { language: 'en' },
    )

    assert.equal(isStartScreenShown(pane), true)
    const root = startRootEl(pane)
    const heading = startHeadingEl(pane)
    assert.equal(heading !== null, true, 'real heading element (h1-h6) renders')
    assert.equal(heading.closest('figcaption') === null, true, 'heading is not an image caption')
    assert.equal(heading.closest('[aria-hidden="true"]') === null, true, 'heading is visible to assistive tech')
    assert.equal(textOf(heading), START_HEADING_EN, 'exact en heading')

    const ol = startListEl(pane)
    assert.equal(ol !== null, true, 'steps render as an ordered list (<ol>)')
    const items = [...ol.querySelectorAll(':scope > li')]
    assert.equal(items.length, 3, 'ordered list has exactly 3 steps')

    // Steps column maxWidth <= 340 px.
    let colMaxW = null
    for (let cur = ol; cur && cur !== tabPanel(pane); cur = cur.parentElement) {
      const w = parseCssPx(cur.style.maxWidth)
      if (w !== null) {
        colMaxW = w
        break
      }
    }
    assert.equal(colMaxW !== null && colMaxW > 0 && colMaxW <= 340, true, `steps column maxWidth <= 340 px (got ${colMaxW})`)

    // Each step has a decorative aria-hidden ant tile.
    for (let i = 0; i < 3; i += 1) {
      const ant = items[i].querySelector('[data-ant]')
      assert.equal(ant !== null, true, `step ${i + 1} renders a decorative ant tile`)
      assert.equal(ant.closest('[aria-hidden="true"]') !== null, true, `step ${i + 1} ant tile is aria-hidden="true"`)
    }

    const [step1, step2, step3] = items.map(textOf)
    assert.match(step1, /One goal/, 'step 1 title is One goal')
    assert.match(step1, /\bCoordinator\b/, 'step 1 uses visible role word Coordinator')
    assert.doesNotMatch(step1, /\bLead\b|@coordinator/, 'step 1 never says Lead or @coordinator')
    assert.match(step1, /tasks?/i, 'step 1 explains splitting into tasks')

    assert.match(step2, /Many workers/, 'step 2 title is Many workers')
    assert.equal(step2.includes('Independent tasks can run in parallel'), true, 'step 2 contains verbatim "Independent tasks can run in parallel"')

    assert.match(step3, /One board/i, 'step 3 title is One board')
    assert.match(step3, /step in.*when asked/i, 'step 3 keeps the hands-off message')

    const startText = textOf(root)
    assert.doesNotMatch(startText, /\bLead\b|@coordinator/, 'start screen never exposes Lead or @coordinator in en')
    assert.equal(startText.includes('first worker update'), true, 'status line contains verbatim "first worker update"')
    assert.equal(startText.includes(START_STATUS_EN), true, 'status line reads "Waiting for the first worker update"')

    // Status line is NOT a live region (no aria-live, role="status", or role="alert" inside start screen).
    assert.equal(root.querySelector('[aria-live], [role="status"], [role="alert"]') === null, true, 'start screen has no live region')
    assert.equal(root.closest('[aria-live], [role="status"], [role="alert"]') === null, true, 'start screen is not inside a live region')
  })

  await t.test('pt-BR copy and live locale switch under language=auto', async () => {
    const { env, pane } = await openOverview(
      { members: [member('coordinator', { role: 'coordinator' }), member('impl-1')] },
      { language: 'auto' },
    )

    assert.equal(textOf(startHeadingEl(pane)), START_HEADING_EN, 'starts in en')

    await act(async () => {
      env.fake.locale = 'pt-BR'
    })
    await settle()

    const root = startRootEl(pane)
    const heading = startHeadingEl(pane)
    assert.equal(textOf(heading), START_HEADING_PT, 'exact pt-BR heading')

    const items = [...startListEl(pane).querySelectorAll(':scope > li')].map(textOf)
    assert.equal(items.length, 3)
    assert.match(items[0], /Um objetivo/, 'pt-BR step 1 title')
    assert.match(items[0], /\bCoordenador\b/, 'pt-BR step 1 uses Coordenador')
    assert.doesNotMatch(items[0], /\bLead\b|@coordinator/, 'pt-BR step 1 never says Lead or @coordinator')
    assert.match(items[0], /tarefas/i, 'pt-BR step 1 mentions tarefas')

    assert.match(items[1], /Muitos workers/, 'pt-BR step 2 title')
    assert.match(items[1], /tarefas independentes.*em paralelo/i, 'pt-BR step 2 explains parallel independent tasks')

    assert.match(items[2], /Um Board/i, 'pt-BR step 3 title')
    assert.match(items[2], /quando for chamado/i, 'pt-BR step 3 keeps hands-off message')

    assert.equal(textOf(root).includes(START_STATUS_PT), true, 'exact pt-BR status line')
    assert.equal(root.querySelector('[aria-live], [role="status"], [role="alert"]') === null, true, 'pt-BR start screen has no live region')

    // Switch back to en.
    await act(async () => {
      env.fake.locale = 'en'
    })
    await settle()
    assert.equal(textOf(startHeadingEl(pane)), START_HEADING_EN, 'switches back to en cleanly')
  })
})

// -- 12. Control: active Swarm where a worker already posted shows normal Overview ----------------

test('12. control: active Swarm with a real worker post shows normal Overview body in en and pt-BR with zero 30 s timers', async () => {
  for (const [language, copyBtn] of [
    ['en', 'Copy to composer'],
    ['pt-BR', 'Copiar para o composer'],
  ]) {
    const { env, pane } = await openOverview(
      {
        goal: 'Already running checkout',
        plan: {
          goal: 'Already running checkout',
          threads: [{ title: 'Checkout', tasks: [{ title: 'Wire payment', owner: 'impl-1' }] }],
        },
        members: [
          member('coordinator', { role: 'coordinator', status: 'working' }),
          member('impl-1', { status: 'working', run_state: 'running', last_post_seq: 1, last_post_preview: 'Wiring payment' }),
        ],
        runs: [run('impl-1')],
        posts: [{ author: 'impl-1', text: 'Wiring payment' }],
      },
      { language },
    )

    assert.equal(isStartScreenShown(pane), false, `${language}: start screen does not show when worker posted`)
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, `${language}: Goal card renders`)
    assert.equal(absent(pane, '[data-overview-section="progress"]'), false, `${language}: Progress card renders`)
    assert.equal(pane.querySelectorAll('[data-overview-section="team"]').length, 1, `${language}: one Team renders`)
    assert.equal(hasButton(pane, copyBtn), true, `${language}: Copy to composer renders`)
    assert.equal(liveStartTimers(env).length, 0, `${language}: zero 30 s timers`)

    await cleanup()
    for (const fn of cleanups.splice(0).reverse()) fn()
  }
})

// -- 13. Temporary ineligibility (Attention or Stall) keeps first-show clock ----------------------

test('13. temporary ineligibility (Attention line or Stall) on the same selected Swarm keeps the first-show clock', async (t) => {
  await t.test('Attention interruption clearing after original 30 s with a started worker Run does not re-show start screen or arm a timer', async () => {
    const clock = installFakeNow()
    const lead = member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: null })
    const { env, pane } = await openOverview({
      goal: 'Attention recovery goal',
      plan: {
        goal: 'Attention recovery goal',
        threads: [{ title: 'Checkout', tasks: [{ title: 'Build form', owner: 'impl-1' }] }],
      },
      members: [
        lead,
        member('impl-1', { status: 'queued', run_state: 'planned', rule: 'awaiting_start', last_post_seq: null }),
      ],
      runs: [],
    })

    assert.equal(isStartScreenShown(pane), true, 'start screen shown at t=0')
    assert.equal(liveStartTimers(env).length, 0, '0 start timers before any worker Run starts')

    // At t=+10 s, an Attention line appears (worker dispatch missing): start screen hides, Attention + Goal show.
    await clock.advance(env, 10_000)
    env.backend.setMembers('sw1', [
      lead,
      member('impl-1', {
        status: 'needs_attention',
        run_state: 'planned',
        rule: 'not_dispatched',
        reason: 'not_dispatched',
        last_post_seq: null,
      }),
    ])
    await poll(env)

    assert.equal(isStartScreenShown(pane), false, 'Attention line hides start screen at t=+10 s')
    assert.equal(absent(pane, '[data-overview-section="attention"]'), false, 'Attention section renders')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, 'Goal card renders while Attention is shown')
    assert.equal(liveStartTimers(env).length, 0, '0 live start timers during Attention')

    // At t=+35 s (past original first show + 30 s), Attention clears and a non-Lead Run starts.
    await clock.advance(env, 25_000)
    env.backend.setMembers('sw1', [
      lead,
      member('impl-1', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: null }),
    ])
    addRun(env, 'sw1', 'impl-1')
    await poll(env)

    assert.equal(isStartScreenShown(pane), false, 'start screen does not return when Attention clears after original 30 s')
    assert.equal(absent(pane, '[data-overview-section="attention"]'), true, 'Attention section cleared')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, 'Goal card stays shown')
    assert.equal(absent(pane, '[data-overview-section="progress"]'), false, 'Progress card stays shown')
    assert.equal(liveStartTimers(env).length, 0, '0 live start timers when recovering past original 30 s')
  })

  await t.test('Stall interruption clearing after original 30 s with a started worker Run does not re-show start screen or arm a timer', async () => {
    const clock = installFakeNow()
    const lead = member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: null })
    const { env, pane } = await openOverview({
      goal: 'Stall recovery goal',
      plan: {
        goal: 'Stall recovery goal',
        threads: [{ title: 'Checkout', tasks: [{ title: 'Build form', owner: 'impl-1' }] }],
      },
      members: [
        lead,
        member('impl-1', { status: 'queued', run_state: 'planned', rule: 'awaiting_start', last_post_seq: null }),
      ],
      runs: [],
    })

    assert.equal(isStartScreenShown(pane), true, 'start screen shown at t=0')
    assert.equal(liveStartTimers(env).length, 0, '0 start timers before any worker Run starts')

    // At t=+600 s, Stall triggers: start screen hides, Stall + Goal show, 0 live start timers.
    await clock.advance(env, 600_000)
    assert.equal(isStartScreenShown(pane), true, 'still on start screen at +600 s with no worker Run')
    env.backend.setStall('sw1', { stalled: true, reason: 'no_activity', idle_seconds: 600, threshold_seconds: 600 })
    env.backend.swarm('sw1').rev += 1
    await poll(env)

    assert.equal(isStartScreenShown(pane), false, 'Stall hides start screen at t=+600 s')
    assert.equal(absent(pane, '[data-overview-section="stall"]'), false, 'Stall banner renders')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, 'Goal card renders during Stall')
    assert.equal(liveStartTimers(env).length, 0, '0 live start timers during Stall')

    // At t=+605 s (past original first show + 30 s), Stall clears and a non-Lead Run starts.
    await clock.advance(env, 5_000)
    env.backend.setStall('sw1', { stalled: false, reason: null, idle_seconds: 0 })
    env.backend.setMembers('sw1', [
      lead,
      member('impl-1', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: null }),
    ])
    addRun(env, 'sw1', 'impl-1')
    await poll(env)

    assert.equal(isStartScreenShown(pane), false, 'start screen does not return when Stall clears after original 30 s')
    assert.equal(absent(pane, '[data-overview-section="stall"]'), true, 'Stall banner cleared')
    assert.equal(absent(pane, '[data-overview-section="goal"]'), false, 'Goal card stays shown')
    assert.equal(absent(pane, '[data-overview-section="progress"]'), false, 'Progress card stays shown')
    assert.equal(liveStartTimers(env).length, 0, '0 live start timers when Stall clears past original 30 s')
  })

  await t.test('recovery before the original 30 s deadline arms only the remaining duration and exits at exact first show + 30 s with zero extra SDK requests', async () => {
    const lead = member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: null })
    const runningWorker = member('impl-1', { status: 'working', run_state: 'running', rule: 'run_active', last_post_seq: null })
    const scenarios = [
      {
        label: 'Attention line',
        interrupt: (env) => {
          env.backend.setMembers('sw1', [
            lead,
            member('impl-1', {
              status: 'needs_attention',
              run_state: 'stopped',
              rule: 'ended_with_unread',
              reason: 'ended_with_unread',
              last_post_seq: null,
            }),
          ])
        },
        recover: (env) => {
          env.backend.setMembers('sw1', [lead, runningWorker])
        },
        expectSelector: '[data-overview-section="attention"]',
      },
      {
        label: 'Stall',
        interrupt: (env) => {
          env.backend.setStall('sw1', { stalled: true, reason: 'no_activity', idle_seconds: 600, threshold_seconds: 600 })
          env.backend.swarm('sw1').rev += 1
        },
        recover: (env) => {
          env.backend.setStall('sw1', { stalled: false, reason: null, idle_seconds: 0 })
          env.backend.swarm('sw1').rev += 1
        },
        expectSelector: '[data-overview-section="stall"]',
      },
    ]

    for (const item of scenarios) {
      const clock = installFakeNow()
      const { env, pane } = await openOverview({
        goal: `Remainder ${item.label}`,
        plan: {
          goal: `Remainder ${item.label}`,
          threads: [{ title: 'Core', tasks: [{ title: 'Build core', owner: 'impl-1' }] }],
        },
        members: [lead, runningWorker],
        runs: [run('impl-1')],
      })

      assert.equal(isStartScreenShown(pane), true, `${item.label}: shown at t=0`)
      const initialTimers = liveStartTimers(env)
      assert.equal(initialTimers.length, 1, `${item.label}: 1 initial timer at t=0`)
      assert.equal(initialTimers[0].ms, 30_000, `${item.label}: initial timer is 30,000 ms`)

      // At t=+10 s, temporary ineligibility hides start screen and cancels the pending timer.
      await clock.advance(env, 10_000)
      item.interrupt(env)
      await poll(env)

      assert.equal(isStartScreenShown(pane), false, `${item.label}: hidden at t=+10 s`)
      assert.equal(absent(pane, item.expectSelector), false, `${item.label}: disqualifying section renders at t=+10 s`)
      assert.equal(liveStartTimers(env).length, 0, `${item.label}: live start timers drop to 0 at t=+10 s`)

      // At t=+18 s, ineligibility clears with worker Run present: start screen returns with ONLY 12,000 ms remainder.
      await clock.advance(env, 8_000)
      item.recover(env)
      await poll(env)

      assert.equal(isStartScreenShown(pane), true, `${item.label}: start screen returns on recovery at t=+18 s`)
      const rearmed = liveStartTimers(env)
      assert.equal(rearmed.length, 1, `${item.label}: one live start timer armed on recovery`)
      assert.equal(rearmed[0].ms, 12_000, `${item.label}: rearmed timer uses only 12,000 ms remainder (30,000 - 18,000), not 30,000`)

      const restBefore = env.calls.length
      const gatewayBefore = env.fake.requests.length

      // Advance +11,999 ms (t=29,999 ms): start screen is still shown.
      await clock.advance(env, 11_999)
      assert.equal(isStartScreenShown(pane), true, `${item.label}: still shown at t=29,999 ms`)
      assert.equal(liveStartTimers(env).length, 1, `${item.label}: remainder timer still live at t=29,999 ms`)

      // Advance +1 ms (t=30,000 ms, exact first show + 30 s): start screen leaves with 0 extra SDK requests.
      await clock.advance(env, 1)
      assert.equal(isStartScreenShown(pane), false, `${item.label}: leaves at exact t=30,000 ms`)
      assert.equal(absent(pane, '[data-overview-section="goal"]'), false, `${item.label}: normal Overview Goal card shows`)
      assert.equal(absent(pane, '[data-overview-section="progress"]'), false, `${item.label}: normal Overview Progress card shows`)
      assert.equal(liveStartTimers(env).length, 0, `${item.label}: 0 live start timers after exit`)
      assert.equal(env.calls.length, restBefore, `${item.label}: 0 extra REST requests on remainder exit`)
      assert.equal(env.fake.requests.length, gatewayBefore, `${item.label}: 0 extra gateway requests on remainder exit`)

      await cleanup()
      for (const fn of cleanups.splice(0).reverse()) fn()
    }
  })

  await t.test('control: switching to another Swarm or returning via the Swarm list clears the clock and starts a fresh 30 s clock', async () => {
    const clock = installFakeNow()
    const ro = installTrackingResizeObserver()
    installLayoutWidth(480)
    const env = await createEnv({
      swarms: [
        {
          id: 'sw1',
          title: 'Alpha swarm',
          goal: 'Alpha goal',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { status: 'working', run_state: 'running' })],
          runs: [run('impl-1')],
        },
        {
          id: 'sw2',
          title: 'Beta swarm',
          goal: 'Beta goal',
          members: [member('coordinator', { role: 'coordinator' }), member('impl-2', { status: 'working', run_state: 'running' })],
          runs: [run('impl-2')],
        },
      ],
    })
    const pane = await openPane(env)

    // Watch Alpha through its full 30 s exit.
    await selectSwarm(env, pane, /Alpha swarm/, { ro, width: 480 })
    assert.equal(isStartScreenShown(pane), true, 'Alpha shows start screen initially')
    await clock.advance(env, 30_000)
    assert.equal(isStartScreenShown(pane), false, 'Alpha exits after 30 s')
    assert.equal(liveStartTimers(env).length, 0, 'Alpha has 0 live timers after exit')

    // Returning to the Swarm list and reopening the SAME Swarm starts a fresh 30 s clock.
    await click(button(pane, 'Swarms'))
    await selectSwarm(env, pane, /Alpha swarm/, { ro, width: 480 })
    assert.equal(isStartScreenShown(pane), true, 'reopening Alpha via Swarm list shows start screen again')
    const reopenedAlpha = liveStartTimers(env)
    assert.equal(reopenedAlpha.length, 1, 'reopening Alpha arms 1 timer')
    assert.equal(reopenedAlpha[0].ms, 30_000, 'reopening Alpha starts a fresh 30,000 ms clock')

    // Switching away to Beta mid-clock cancels Alpha and starts a fresh 30 s clock for Beta.
    await clock.advance(env, 12_000)
    await click(button(pane, 'Swarms'))
    assert.equal(liveStartTimers(env).length, 0, 'leaving Alpha cancels its timer')

    await selectSwarm(env, pane, /Beta swarm/, { ro, width: 480 })
    assert.equal(isStartScreenShown(pane), true, 'Beta shows start screen')
    const betaTimers = liveStartTimers(env)
    assert.equal(betaTimers.length, 1, 'Beta arms 1 timer')
    assert.equal(betaTimers[0].ms, 30_000, 'Beta gets a fresh 30,000 ms clock')

    // Switching back to Alpha starts a fresh 30 s clock that runs the full 30,000 ms.
    await click(button(pane, 'Swarms'))
    await selectSwarm(env, pane, /Alpha swarm/, { ro, width: 480 })
    const alphaAgain = liveStartTimers(env)
    assert.equal(alphaAgain.length, 1, 'returning to Alpha arms 1 timer')
    assert.equal(alphaAgain[0].ms, 30_000, 'returning to Alpha gets a fresh 30,000 ms clock')

    await clock.advance(env, 29_999)
    assert.equal(isStartScreenShown(pane), true, 'Alpha still shown at 29,999 ms of fresh clock')
    await clock.advance(env, 1)
    assert.equal(isStartScreenShown(pane), false, 'Alpha exits at 30,000 ms of fresh clock')
    assert.equal(liveStartTimers(env).length, 0, '0 live start timers after fresh clock exit')
  })
})
