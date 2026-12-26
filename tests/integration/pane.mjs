// Isolated gateway on-screen pane verification (O4: redesign + Classic 5 tabs, restart state,
// Stopped-not-Queued, unread divider, zero errors, and publishable captures).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Deterministic local offline fixtures for external requests made by Hermes Desktop itself
// (never for same-origin gateway URLs or any swarm-board plugin asset, bundle, or API route).
// Serving valid local responses prevents false failures in isolated no-internet runs without
// hiding errors behind a silent filter.
const HOST_OFFLINE_FIXTURES = Object.freeze([
  Object.freeze({
    id: 'host-plugin-catalog',
    method: 'GET',
    match: 'https://nousresearch.github.io/hermes-agent/docs/api/plugins.json',
    expectedShells: Object.freeze(['redesign', 'classic']),
    reason:
      'Hermes Desktop fetches its public plugin catalog JSON from GitHub Pages when opening Hermes Market / Capabilities -> Plugins, which fails offline in the isolated run; an empty JSON array ([]) matches apps/desktop catalog-data.ts parseCatalog() without network access.',
    response: Object.freeze({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      headers: Object.freeze({ 'access-control-allow-origin': '*' }),
      body: '[]',
    }),
  }),
  Object.freeze({
    id: 'host-classic-theme-font-css',
    method: 'GET',
    match: 'https://fonts.googleapis.com/css2?family=Courier+Prime:wght@400;700&display=swap',
    expectedShells: Object.freeze(['classic']),
    reason:
      'Hermes Desktop Classic light theme injects a Google Fonts stylesheet link for Courier Prime (apps/desktop themes/presets.ts), which fails offline in the isolated run; an empty CSS stylesheet satisfies the <link> cleanly without network access.',
    response: Object.freeze({
      status: 200,
      contentType: 'text/css; charset=utf-8',
      headers: Object.freeze({}),
      body: '',
    }),
  }),
])

// Explicit allowlist for any remaining host-only failures that cannot be satisfied locally.
// Schema per entry (when non-empty):
//   {
//     id: string,                          // stable identifier printed in summaries
//     kind: 'console' | 'requestfailed',   // never pageerror, http_errors, or aborted_external
//     urlPattern: string,                  // exact external https:// URL or origin+path
//     messagePrefix?: string,              // required for kind === 'console' (exact prefix)
//     reason: string,                      // why it fails in the isolated offline run
//   }
// Empty by design: both offline host requests (plugin catalog JSON and Classic theme font CSS)
// are satisfied locally by HOST_OFFLINE_FIXTURES above, so zero errors need to be excused.
const ERROR_ALLOWLIST = Object.freeze([])

// URLs matching ORIGIN, loopback hosts, or any protected plugin substring can NEVER match
// HOST_OFFLINE_FIXTURES or ERROR_ALLOWLIST.
const PROTECTED_URL_SUBSTRINGS = Object.freeze([
  '/api/plugins/swarm-board',
  '/api/desktop-plugins/',
  'swarm-board',
])

const ERROR_BUCKETS = Object.freeze([
  'console_errors',
  'console_warnings',
  'page_errors',
  'failed_requests',
  'http_errors',
  'aborted_external',
])

const args = {}
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i].startsWith('--') && i + 1 < process.argv.length) args[process.argv[i].slice(2)] = process.argv[++i]
}
const TMP = args.tmp || process.env.SWARM_BOARD_SMOKE_TMP
const PORT = Number(args.port || process.env.SWARM_BOARD_SMOKE_PORT)
const CHROMIUM = args.chromium || process.env.SWARM_BOARD_CHROMIUM
const HERMES_PY = args['hermes-py'] || process.env.SWARM_BOARD_HERMES_PY
const DESKTOP_DIR = args['desktop-dir'] || process.env.SWARM_BOARD_DESKTOP_DIR || '/usr/local/lib/hermes-agent/apps/desktop'
if (!TMP || !PORT || !CHROMIUM || !HERMES_PY) {
  console.error('pane.mjs requires --tmp, --port, --chromium, and --hermes-py')
  process.exit(2)
}

const NODE_MODULES = process.env.SWARM_BOARD_DESKTOP_NODE_MODULES || path.join(DESKTOP_DIR, 'node_modules')
const { chromium } = createRequire(path.join(NODE_MODULES, 'swarm-board-smoke.cjs'))('@playwright/test')
const SEED_PY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seed.py')
const ORIGIN = `http://127.0.0.1:${PORT}`
const RESULT_PATH = path.join(TMP, 'result.json')
const CAPTURE_DIR = path.join(TMP, 'captures')
const SESSION_TOKEN = readFileSync(path.join(TMP, 'C', 'home', 'webapp', 'session-token'), 'utf8').trim()
const PROFILE = 'default'
const API = '/api/plugins/swarm-board'
const PANE_ID = 'plugin-workspace:swarm-board'
const LEAD_TITLE = 'Alpha Lead Session'
const TARGET_PANE_WIDTH = 900
const READ_MARK_DELAY_MS = 750
const READ_MARK_DWELL_WAIT_MS = READ_MARK_DELAY_MS + 450

// Catalog strings verified against desktop/plugin.js (English locale).
const CATALOG = {
  ruleRunInterrupted: 'No sign of life since Hermes started again',
  interruptedW2: 'Interrupted by a restart: @w2',
  statusQueued: 'Not started',
  statusQueuedPartial: 'Queued',
  // restart.py started the gateway again a moment ago: w2 is calm for stall_minutes (10) after that.
  statusInterrupted: 'Interrupted by a restart',
}

const fixture = JSON.parse(readFileSync(path.join(TMP, 'fixture.json'), 'utf8'))
const alpha = fixture?.profiles?.[PROFILE]?.swarm
if (!alpha?.id || typeof alpha?.goal !== 'string' || !alpha.goal) {
  console.error(`fixture.json (profile=${PROFILE}): expected swarm.id and swarm.goal, got ${JSON.stringify(alpha)}`)
  process.exit(2)
}
const ALPHA_ID = alpha.id
const ALPHA_GOAL = alpha.goal
const READ_MARK_KEY = `hermes.plugin.swarm-board.readMark.[<connection>,<profile>,${JSON.stringify(ALPHA_ID)}]`

let existingResult = {}
try { existingResult = JSON.parse(readFileSync(RESULT_PATH, 'utf8')) } catch { existingResult = {} }
const COMMIT_SHA = typeof existingResult?.commit === 'string' ? existingResult.commit : null

mkdirSync(CAPTURE_DIR, { recursive: true })

function assert(cond, call, expected, actual) {
  if (!cond) throw new Error(`${call} (profile=${PROFILE}): expected ${expected}, got ${actual}`)
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function mergeResult(patch) {
  let cur = {}
  try { cur = JSON.parse(readFileSync(RESULT_PATH, 'utf8')) } catch { cur = {} }
  for (const [k, v] of Object.entries(patch)) {
    cur[k] = v && typeof v === 'object' && !Array.isArray(v) && cur[k] && typeof cur[k] === 'object' && !Array.isArray(cur[k])
      ? { ...cur[k], ...v } : v
  }
  const tmpFile = `${RESULT_PATH}.tmp`
  writeFileSync(tmpFile, `${JSON.stringify(cur, null, 2)}\n`, 'utf8')
  renameSync(tmpFile, RESULT_PATH)
}

async function apiJson(apiPath, { method = 'GET', body = null } = {}) {
  const headers = { 'X-Hermes-Session-Token': SESSION_TOKEN }
  if (body !== null) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${ORIGIN}${apiPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { parsed = null }
  return { status: res.status, body: parsed, text }
}

async function mintWindowTicket() {
  const res = await apiJson('/api/webapp/window-ticket', { method: 'POST', body: {} })
  assert(res.status === 200, 'POST /api/webapp/window-ticket', 'status 200', String(res.status))
  const ticket = res.body?.ticket
  assert(typeof ticket === 'string' && ticket.length > 0, 'POST /api/webapp/window-ticket', 'non-empty ticket', JSON.stringify(ticket))
  return ticket
}

async function syncUiPreferences() {
  const values = {
    'hermes-onboarding-skipped-v1': '1',
    'hermes.desktop.agentShell.v1': null,
    'hermes.desktop.interfaceMode.v1': 'advanced',
    'hermes-desktop-mode-v1': 'light',
  }
  const prefRes = await apiJson('/api/ui-preferences', { method: 'PATCH', body: { values } })
  assert(prefRes.status === 200, 'PATCH /api/ui-preferences', 'status 200', `${prefRes.status} ${prefRes.text.slice(0, 120)}`)
  const healthRes = await apiJson(`${API}/health?profile=${PROFILE}`)
  assert(healthRes.status === 200 && healthRes.body?.ok === true, 'GET /health', 'status 200 ok=true', `${healthRes.status} ${healthRes.text.slice(0, 120)}`)
  assert(healthRes.body?.config?.language === 'en', 'GET /health', 'config.language="en"', JSON.stringify(healthRes.body?.config?.language))
  return healthRes.body
}

function appendAlphaPost(author, text, minSeq = 0) {
  const out = JSON.parse(
    execFileSync(HERMES_PY, ['-B', SEED_PY, 'post', TMP, '--author', author, '--text', text], {
      encoding: 'utf8',
      timeout: 30_000,
    }).trim(),
  )
  assert(Number.isInteger(out?.seq) && out.seq > minSeq, 'seed.py post', `integer seq>${minSeq}`, JSON.stringify(out?.seq))
  return out
}

async function waitUntil(fn, timeoutMs, label, stepMs = 100) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  const extra = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : ''
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${extra}`)
}

async function waitFrames(page, count = 3) {
  await page.evaluate(
    (n) => new Promise((resolve) => {
      let i = 0
      const step = () => {
        i += 1
        if (i >= n) resolve(true)
        else requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    }),
    count,
  )
}

async function settleForShot(page, ms = 150) {
  await page.evaluate(() => {
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
  })
  await page.mouse.move(6, 180)
  await page.evaluate(() => document.fonts.ready.then(() => true))
  await waitFrames(page, 3)
  await page.waitForTimeout(ms)
}

async function setPaneWidth(page, pane, widthPx = TARGET_PANE_WIDTH) {
  await page.evaluate((w) => {
    const el = document.querySelector('[data-swarm-board-pane]')
    if (!el) return
    const own = el.getBoundingClientRect().width
    let zone = el
    for (let cur = el.parentElement; cur; cur = cur.parentElement) {
      const cw = cur.getBoundingClientRect().width
      if (cw === 0) continue
      if (cw - own > 4) break
      zone = cur
    }
    zone.style.flex = `0 0 ${w}px`
    zone.style.width = `${w}px`
    zone.style.minWidth = `${w}px`
    zone.style.maxWidth = `${w}px`
  }, widthPx)
  await waitFrames(page, 4)
  await page.waitForTimeout(200)
  const box = await pane.boundingBox()
  assert(box && box.width > 0, 'setPaneWidth', 'non-empty pane box', JSON.stringify(box))
  return Math.round(box.width * 10) / 10
}

async function capturePane(page, pane, filename, meta) {
  await settleForShot(page)
  const box = await pane.boundingBox()
  assert(box && box.width > 0 && box.height > 0, `capture ${filename}`, 'visible pane box', JSON.stringify(box))
  const outPath = path.join(CAPTURE_DIR, filename)
  await page.screenshot({
    path: outPath,
    animations: 'disabled',
    caret: 'hide',
    clip: { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, 1400) },
  })
  const entry = {
    filename,
    shell: meta.shell,
    tab: meta.tab,
    description: meta.description,
    width_px: Math.round(box.width * 10) / 10,
    height_px: Math.round(Math.min(box.height, 1400) * 10) / 10,
    sha256: sha256File(outPath),
  }
  captures.push(entry)
  return entry
}

async function captureMembersRows(page, pane, filename) {
  await settleForShot(page)
  const clip = await page.evaluate(() => {
    const paneEl = document.querySelector('[data-swarm-board-pane]')
    const w1 = paneEl?.querySelector('[data-member-row="w1"]')
    const w2 = paneEl?.querySelector('[data-member-row="w2"]')
    if (!paneEl || !w1 || !w2) return null
    const pr = paneEl.getBoundingClientRect()
    const r1 = w1.getBoundingClientRect()
    const r2 = w2.getBoundingClientRect()
    const padTop = 36
    const padBottom = 16
    const top = Math.max(pr.top, Math.min(r1.top, r2.top) - padTop)
    const bottom = Math.min(pr.bottom, Math.max(r1.bottom, r2.bottom) + padBottom)
    return { x: pr.x, y: top, width: pr.width, height: Math.max(40, bottom - top) }
  })
  assert(clip && clip.width > 0 && clip.height > 0, `capture ${filename}`, 'visible w1/w2 rows clip', JSON.stringify(clip))
  const outPath = path.join(CAPTURE_DIR, filename)
  await page.screenshot({ path: outPath, animations: 'disabled', caret: 'hide', clip })
  const entry = {
    filename,
    shell: 'redesign',
    tab: 'members',
    description: 'Alpha w1 and w2 Members rows after gateway restart',
    width_px: Math.round(clip.width * 10) / 10,
    height_px: Math.round(clip.height * 10) / 10,
    sha256: sha256File(outPath),
  }
  captures.push(entry)
  return entry
}

async function hoverTooltipText(page, targetLocator, label) {
  await page.mouse.move(6, 180)
  await page.waitForTimeout(150)
  await targetLocator.scrollIntoViewIfNeeded()
  await targetLocator.hover()
  const tipText = await waitUntil(async () => {
    return page.evaluate(() => {
      const tip = document.querySelector('[data-slot="tooltip-label"], [data-slot="tooltip-content"], [role="tooltip"]')
      if (!tip) return null
      const text = (tip.textContent || '').replace(/\s+/g, ' ').trim()
      return text || null
    })
  }, 5_000, `${label} tooltip`)
  await page.mouse.move(6, 180)
  await waitUntil(async () => {
    return page.evaluate(() => !document.querySelector('[data-slot="tooltip-content"]'))
  }, 3_000, `${label} tooltip close`).catch(() => {})
  return tipText
}

const HOST_OFFLINE_FIXTURES_BY_URL = new Map(HOST_OFFLINE_FIXTURES.map((entry) => [entry.match, entry]))

function makeErrorBuckets() {
  return {
    console_errors: [],
    console_warnings: [],
    page_errors: [],
    failed_requests: [],
    http_errors: [],
    aborted_external: [],
  }
}

function bucketCounts(buckets) {
  return Object.fromEntries(ERROR_BUCKETS.map((k) => [k, buckets[k].length]))
}

function isSameOriginUrl(url) {
  if (!url) return false
  if (url === ORIGIN || url.startsWith(`${ORIGIN}/`)) return true
  try {
    return new URL(url).origin === ORIGIN
  } catch {
    return false
  }
}

function isProtectedUrl(url) {
  if (!url) return false
  if (isSameOriginUrl(url)) return true
  try {
    const parsed = new URL(url)
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1' || parsed.hostname === '[::1]') {
      return true
    }
  } catch {
    // Non-URL strings still undergo protected substring matching below.
  }
  const lower = url.toLowerCase()
  return PROTECTED_URL_SUBSTRINGS.some((needle) => lower.includes(needle))
}

function containsProtectedText(text) {
  if (!text) return false
  const lower = text.toLowerCase()
  return PROTECTED_URL_SUBSTRINGS.some((needle) => lower.includes(needle))
}

function urlMatchesPattern(url, urlPattern) {
  if (!url || !urlPattern) return false
  if (url === urlPattern) return true
  if (!urlPattern.includes('?')) {
    try {
      const u = new URL(url)
      const p = new URL(urlPattern)
      return u.origin === p.origin && u.pathname === p.pathname
    } catch {
      return false
    }
  }
  return false
}

function validateOfflinePolicies() {
  const fixtureIds = new Set()
  const fixtureUrls = new Set()
  for (const entry of HOST_OFFLINE_FIXTURES) {
    assert(typeof entry?.id === 'string' && entry.id.length > 0, 'HOST_OFFLINE_FIXTURES', 'non-empty id', JSON.stringify(entry))
    assert(!fixtureIds.has(entry.id), 'HOST_OFFLINE_FIXTURES', `unique id ${entry.id}`, 'duplicate id')
    fixtureIds.add(entry.id)
    assert(entry.method === 'GET', `HOST_OFFLINE_FIXTURES[${entry.id}]`, 'method "GET"', JSON.stringify(entry.method))
    assert(
      typeof entry.match === 'string' && entry.match.startsWith('https://') && !entry.match.includes('*'),
      `HOST_OFFLINE_FIXTURES[${entry.id}]`,
      'exact https:// match URL without wildcards',
      JSON.stringify(entry.match),
    )
    assert(!fixtureUrls.has(entry.match), 'HOST_OFFLINE_FIXTURES', `unique match URL ${entry.match}`, 'duplicate match URL')
    fixtureUrls.add(entry.match)
    assert(Boolean(URL.parse(entry.match)), `HOST_OFFLINE_FIXTURES[${entry.id}]`, 'valid URL', JSON.stringify(entry.match))
    assert(
      !isProtectedUrl(entry.match),
      `HOST_OFFLINE_FIXTURES[${entry.id}]`,
      'non-origin, non-plugin URL',
      JSON.stringify(entry.match),
    )
    assert(
      typeof entry.reason === 'string' && entry.reason.trim().length > 0,
      `HOST_OFFLINE_FIXTURES[${entry.id}]`,
      'non-empty reason',
      JSON.stringify(entry.reason),
    )
    assert(
      Number.isInteger(entry.response?.status)
        && typeof entry.response?.contentType === 'string'
        && typeof entry.response?.body === 'string',
      `HOST_OFFLINE_FIXTURES[${entry.id}]`,
      'response { status, contentType, body }',
      JSON.stringify(entry.response),
    )
  }

  const allowIds = new Set()
  for (const entry of ERROR_ALLOWLIST) {
    assert(typeof entry?.id === 'string' && entry.id.length > 0, 'ERROR_ALLOWLIST', 'non-empty id', JSON.stringify(entry))
    assert(!allowIds.has(entry.id), 'ERROR_ALLOWLIST', `unique id ${entry.id}`, 'duplicate id')
    allowIds.add(entry.id)
    assert(
      entry.kind === 'console' || entry.kind === 'requestfailed',
      `ERROR_ALLOWLIST[${entry.id}]`,
      'kind "console" | "requestfailed"',
      JSON.stringify(entry.kind),
    )
    assert(
      typeof entry.urlPattern === 'string' && entry.urlPattern.startsWith('https://') && !entry.urlPattern.includes('*'),
      `ERROR_ALLOWLIST[${entry.id}]`,
      'narrow https:// urlPattern without wildcards',
      JSON.stringify(entry.urlPattern),
    )
    assert(Boolean(URL.parse(entry.urlPattern)), `ERROR_ALLOWLIST[${entry.id}]`, 'valid URL', JSON.stringify(entry.urlPattern))
    assert(
      !isProtectedUrl(entry.urlPattern),
      `ERROR_ALLOWLIST[${entry.id}]`,
      'non-origin, non-plugin urlPattern',
      JSON.stringify(entry.urlPattern),
    )
    assert(
      typeof entry.reason === 'string' && entry.reason.trim().length > 0,
      `ERROR_ALLOWLIST[${entry.id}]`,
      'non-empty reason',
      JSON.stringify(entry.reason),
    )
    if (entry.kind === 'console') {
      assert(
        typeof entry.messagePrefix === 'string' && entry.messagePrefix.length > 0,
        `ERROR_ALLOWLIST[${entry.id}]`,
        'exact non-empty messagePrefix',
        JSON.stringify(entry.messagePrefix),
      )
    }
  }
}

function matchOfflineFixture(url, method) {
  const entry = HOST_OFFLINE_FIXTURES_BY_URL.get(url) || null
  if (!entry || entry.method !== method) return null
  assert(
    !isProtectedUrl(url),
    'HOST_OFFLINE_FIXTURES runtime guard',
    'never match same-origin or plugin URL',
    `${entry.id} matched ${url}`,
  )
  return entry
}

function matchAllowlist(kind, item) {
  if (isProtectedUrl(item.url)) {
    for (const entry of ERROR_ALLOWLIST) {
      assert(
        !(entry.kind === kind && urlMatchesPattern(item.url, entry.urlPattern)),
        'ERROR_ALLOWLIST runtime guard',
        'never match same-origin or plugin URL',
        `${entry.id} matched ${item.url}`,
      )
    }
    return null
  }
  if (kind === 'console' && containsProtectedText(item.text)) {
    return null
  }
  for (const entry of ERROR_ALLOWLIST) {
    if (entry.kind !== kind) continue
    if (!urlMatchesPattern(item.url, entry.urlPattern)) continue
    if (kind === 'console' && !item.text.startsWith(entry.messagePrefix)) continue
    return entry
  }
  return null
}

validateOfflinePolicies()

const rawErrors = makeErrorBuckets()
const errors = makeErrorBuckets()
const allowlistedItems = []
const shellTrackers = []
const shellErrorSummaries = {}
const checks = {}
const captures = []
const summary = {
  commit: COMMIT_SHA,
  theme: 'light',
  language: 'en',
  pane_width_px: TARGET_PANE_WIDTH,
  shells: {},
  restart_state: {},
  stopped_not_queued: {},
  unread_divider: {},
  captures,
  error_counts: {},
  raw_error_counts: {},
  errors,
  raw_errors: rawErrors,
  shell_error_summaries: shellErrorSummaries,
  offline_fixtures: {
    manifest: HOST_OFFLINE_FIXTURES.map((f) => ({
      id: f.id,
      method: f.method,
      match: f.match,
      expected_shells: [...f.expectedShells],
      reason: f.reason,
      response_status: f.response.status,
      response_content_type: f.response.contentType,
    })),
    counts: {},
    stale_ids: [],
    matches: [],
  },
  error_allowlist: {
    manifest: ERROR_ALLOWLIST.map((a) => ({
      id: a.id,
      kind: a.kind,
      url_pattern: a.urlPattern,
      message_prefix: a.messagePrefix ?? null,
      reason: a.reason,
    })),
    counts: {},
    stale_ids: [],
    items: allowlistedItems,
  },
  checks,
}

function createShellErrorTracker(shellLabel) {
  const tracker = {
    shell: shellLabel,
    raw: makeErrorBuckets(),
    unallowed: makeErrorBuckets(),
    fixtureCounts: Object.fromEntries(HOST_OFFLINE_FIXTURES.map((f) => [f.id, 0])),
    fixtureMatches: [],
    allowlistCounts: Object.fromEntries(ERROR_ALLOWLIST.map((a) => [a.id, 0])),
    allowlistedItems: [],
    printed: false,
  }
  shellTrackers.push(tracker)
  return tracker
}

function recordRawAndUnallowed(tracker, bucket, item) {
  tracker.raw[bucket].push(item)
  rawErrors[bucket].push(item)
  tracker.unallowed[bucket].push(item)
  errors[bucket].push(item)
}

function recordAllowlisted(tracker, entry, kind, item) {
  tracker.allowlistCounts[entry.id] += 1
  const fullText = kind === 'console'
    ? `[${item.type}] ${item.text}`
    : `${item.method} ${item.resourceType} ${item.error} ${item.url}`
  const record = {
    shell: tracker.shell,
    entry_id: entry.id,
    kind,
    reason: entry.reason,
    url: item.url,
    full_text: fullText,
    item,
  }
  tracker.allowlistedItems.push(record)
  allowlistedItems.push(record)
}

function finalizeAndPrintShellSummary(tracker) {
  if (tracker.printed) return
  tracker.printed = true
  const rawCounts = bucketCounts(tracker.raw)
  const unallowedCounts = bucketCounts(tracker.unallowed)
  const fixtureText = HOST_OFFLINE_FIXTURES.map((f) => {
    const count = tracker.fixtureCounts[f.id]
    const expected = f.expectedShells.join(',')
    return `${f.id}=${count}(expected:${expected})`
  }).join(', ')
  const allowlistText = ERROR_ALLOWLIST.length === 0
    ? 'allowlist=empty (0 entries)'
    : `allowlist[${ERROR_ALLOWLIST.map((a) => {
      const count = tracker.allowlistCounts[a.id]
      return `${a.id}=${count}${count === 0 ? '(unmatched)' : ''}`
    }).join(', ')}]`

  shellErrorSummaries[tracker.shell] = {
    shell: tracker.shell,
    raw_counts: rawCounts,
    unallowed_counts: unallowedCounts,
    fixture_counts: { ...tracker.fixtureCounts },
    fixture_matches: [...tracker.fixtureMatches],
    allowlist_counts: { ...tracker.allowlistCounts },
    allowlisted_items: [...tracker.allowlistedItems],
    raw: tracker.raw,
    unallowed: tracker.unallowed,
  }

  console.log(
    `pane_shell_summary[${tracker.shell}]:`
      + ` raw_console_errors=${rawCounts.console_errors}`
      + ` raw_console_warnings=${rawCounts.console_warnings}`
      + ` raw_failed_requests=${rawCounts.failed_requests}`
      + ` raw_page_errors=${rawCounts.page_errors}`
      + ` raw_http_errors=${rawCounts.http_errors}`
      + ` raw_aborted_external=${rawCounts.aborted_external}`
      + ` | unallowed_console_errors=${unallowedCounts.console_errors}`
      + ` unallowed_console_warnings=${unallowedCounts.console_warnings}`
      + ` unallowed_failed_requests=${unallowedCounts.failed_requests}`
      + ` unallowed_page_errors=${unallowedCounts.page_errors}`
      + ` unallowed_http_errors=${unallowedCounts.http_errors}`
      + ` unallowed_aborted_external=${unallowedCounts.aborted_external}`
      + ` | fixtures[${fixtureText}]`
      + ` | ${allowlistText}`,
  )
  for (const item of tracker.allowlistedItems) {
    console.log(
      `pane_allowlisted[${tracker.shell}]: entry=${item.entry_id} kind=${item.kind} url=${item.url}`
        + ` reason=${JSON.stringify(item.reason)} text=${JSON.stringify(item.full_text)}`,
    )
  }
  for (const bucket of ERROR_BUCKETS) {
    for (const item of tracker.unallowed[bucket]) {
      console.error(`pane_unallowed[${tracker.shell}]: bucket=${bucket} item=${JSON.stringify(item)}`)
    }
  }
}

function buildRunErrorReport() {
  for (const tracker of shellTrackers) {
    finalizeAndPrintShellSummary(tracker)
  }
  const runFixtureCounts = Object.fromEntries(HOST_OFFLINE_FIXTURES.map((f) => [f.id, 0]))
  const runAllowlistCounts = Object.fromEntries(ERROR_ALLOWLIST.map((a) => [a.id, 0]))
  const runFixtureMatches = []
  for (const tracker of shellTrackers) {
    for (const f of HOST_OFFLINE_FIXTURES) {
      runFixtureCounts[f.id] += tracker.fixtureCounts[f.id]
    }
    for (const a of ERROR_ALLOWLIST) {
      runAllowlistCounts[a.id] += tracker.allowlistCounts[a.id]
    }
    for (const m of tracker.fixtureMatches) {
      runFixtureMatches.push(m)
    }
  }
  const staleFixtureIds = HOST_OFFLINE_FIXTURES.filter((f) => runFixtureCounts[f.id] === 0).map((f) => f.id)
  const staleAllowlistIds = ERROR_ALLOWLIST.filter((a) => runAllowlistCounts[a.id] === 0).map((a) => a.id)

  summary.error_counts = bucketCounts(errors)
  summary.raw_error_counts = bucketCounts(rawErrors)
  summary.offline_fixtures.counts = runFixtureCounts
  summary.offline_fixtures.stale_ids = staleFixtureIds
  summary.offline_fixtures.matches = runFixtureMatches
  summary.error_allowlist.counts = runAllowlistCounts
  summary.error_allowlist.stale_ids = staleAllowlistIds

  return { runFixtureCounts, runAllowlistCounts, staleFixtureIds, staleAllowlistIds }
}

async function runCheck(name, fn) {
  try {
    const detail = await fn()
    checks[name] = { pass: true, detail }
    console.log(`ok    ${name}: ${detail}`)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    checks[name] = { pass: false, detail: msg }
    console.error(`FAIL  ${name}: ${msg}`)
    return false
  }
}

async function dismissSplashes(page) {
  for (const label of ['Let’s get to work', "Let's get to work", 'No thanks']) {
    const btn = page.getByRole('button', { name: label, exact: true }).first()
    if ((await btn.count()) > 0 && (await btn.isVisible())) {
      await btn.click()
      await page.waitForTimeout(300)
    }
  }
  const welcomeAction = page.locator('button.discovery-welcome-action:visible').first()
  if ((await welcomeAction.count()) > 0) {
    await welcomeAction.click()
    await page.waitForTimeout(300)
  }
}

async function launchShellSession(profileTag, shellMode, { resetProfile = false, shellLabel = profileTag } = {}) {
  const profileDir = path.join(TMP, 'C', `chrome-pane-${profileTag}`)
  if (resetProfile) rmSync(profileDir, { recursive: true, force: true })
  const ticket = await mintWindowTicket()
  const shellTracker = createShellErrorTracker(shellLabel)
  const ctx = await chromium.launchPersistentContext(profileDir, {
    executablePath: CHROMIUM,
    headless: true,
    viewport: { width: 1800, height: 960 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
    reducedMotion: 'reduce',
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
    env: { ...process.env },
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-background-networking',
      '--disable-component-update',
      '--no-first-run',
      '--disable-default-apps',
      '--no-proxy-server',
    ],
  })
  let trackErrors = true
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    trackErrors = false
    finalizeAndPrintShellSummary(shellTracker)
    await ctx.close()
  }

  try {
    await ctx.route('**/*', (route) => {
      const req = route.request()
      const url = req.url()
      if (isSameOriginUrl(url)) return route.continue()
      const fixtureEntry = matchOfflineFixture(url, req.method())
      if (fixtureEntry) {
        if (trackErrors) {
          shellTracker.fixtureCounts[fixtureEntry.id] += 1
          shellTracker.fixtureMatches.push({ shell: shellLabel, entry_id: fixtureEntry.id, url })
        }
        return route.fulfill({
          status: fixtureEntry.response.status,
          contentType: fixtureEntry.response.contentType,
          headers: fixtureEntry.response.headers || {},
          body: fixtureEntry.response.body,
        })
      }
      if (trackErrors) {
        recordRawAndUnallowed(shellTracker, 'aborted_external', {
          shell: shellLabel,
          url,
          method: req.method(),
          resourceType: req.resourceType(),
        })
      }
      return route.abort()
    })
    const page = ctx.pages()[0] || (await ctx.newPage())
    page.setDefaultTimeout(25_000)
    page.on('console', (m) => {
      if (!trackErrors) return
      const type = m.type()
      if (type !== 'error' && type !== 'assert' && type !== 'warning') return
      const item = {
        shell: shellLabel,
        type,
        text: m.text(),
        url: m.location()?.url || '',
      }
      const bucket = type === 'warning' ? 'console_warnings' : 'console_errors'
      shellTracker.raw[bucket].push(item)
      rawErrors[bucket].push(item)
      const matched = matchAllowlist('console', item)
      if (matched) {
        recordAllowlisted(shellTracker, matched, 'console', item)
      } else {
        shellTracker.unallowed[bucket].push(item)
        errors[bucket].push(item)
      }
    })
    page.on('pageerror', (err) => {
      if (!trackErrors) return
      const item = {
        shell: shellLabel,
        message: String(err instanceof Error ? (err.stack || err.message) : err),
      }
      recordRawAndUnallowed(shellTracker, 'page_errors', item)
    })
    page.on('requestfailed', (req) => {
      if (!trackErrors) return
      const item = {
        shell: shellLabel,
        url: req.url(),
        method: req.method(),
        resourceType: req.resourceType(),
        error: req.failure()?.errorText || 'failed',
      }
      shellTracker.raw.failed_requests.push(item)
      rawErrors.failed_requests.push(item)
      const matched = matchAllowlist('requestfailed', item)
      if (matched) {
        recordAllowlisted(shellTracker, matched, 'requestfailed', item)
      } else {
        shellTracker.unallowed.failed_requests.push(item)
        errors.failed_requests.push(item)
      }
    })
    page.on('response', (res) => {
      if (!trackErrors || res.status() < 400) return
      const item = {
        shell: shellLabel,
        url: res.url(),
        status: res.status(),
        statusText: res.statusText(),
      }
      recordRawAndUnallowed(shellTracker, 'http_errors', item)
    })

    const query = encodeURIComponent(`shell=${shellMode}`)
    await page.goto(`${ORIGIN}/webapp/launch#ticket=${ticket}&query=${query}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(
      () => !location.pathname.endsWith('/webapp/launch') && !location.hash.includes('ticket='),
      { timeout: 25_000 },
    )

    const readyBtn = shellMode === 'classic'
      ? page.getByRole('button', { name: 'Capabilities', exact: true }).first()
      : page.getByRole('button', { name: 'Chats', exact: true }).first()
    await readyBtn.waitFor({ state: 'visible', timeout: 30_000 })

    // Wait for sessions/welcome splash to settle so RenameSplash does not cover /capabilities mid-navigation.
    if (shellMode === 'redesign') {
      await waitUntil(async () => {
        if ((await page.locator('button.discovery-welcome-action:visible').count()) > 0) return true
        const leadBtn = page.getByRole('button', { name: LEAD_TITLE, exact: true }).first()
        return (await leadBtn.count()) > 0 && (await leadBtn.isVisible())
      }, 8_000, 'redesign sessions or welcome splash settled').catch(() => {})
      await page.waitForTimeout(400)
    }
    await dismissSplashes(page)
    await page.waitForTimeout(400)

    return { ctx, page, pane: page.locator('[data-swarm-board-pane]'), close }
  } catch (err) {
    await close()
    throw err
  }
}

async function enableDesktopPlugin(page, shellMode) {
  const btn = (name) => page.getByRole('button', { name, exact: true })
  if (shellMode === 'redesign') {
    await btn('Hermes Market').first().click()
    await page.waitForTimeout(400)
    await dismissSplashes(page)
    const searchInput = page.locator('input[aria-label="Search plugins"], input[placeholder="Search plugins"]').first()
    const sawSearch = await searchInput.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true).catch(() => false)
    if (!sawSearch) {
      await dismissSplashes(page)
      const pluginsTab = page.locator('button:visible, [role="tab"]:visible').filter({ hasText: /^Plugins\b/ }).first()
      if ((await pluginsTab.count()) > 0) {
        await pluginsTab.click()
      }
      await searchInput.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {})
    }
    if ((await searchInput.count()) > 0 && (await searchInput.isVisible())) {
      await searchInput.fill('Swarm Board')
      await page.waitForTimeout(350)
    } else {
      const installedBtn = page.locator('button:visible').filter({ hasText: /^Installed\b/ }).first()
      if ((await installedBtn.count()) > 0 && (await installedBtn.getAttribute('aria-pressed')) !== 'true') {
        await installedBtn.click()
        await page.waitForTimeout(350)
      }
    }
  } else {
    await btn('Capabilities').first().click()
    await page.waitForTimeout(400)
    if ((await btn('Plugins').count()) > 0 && (await btn('Plugins').first().isVisible())) {
      await btn('Plugins').first().click()
      await page.waitForTimeout(400)
    }
  }

  const sw = page.getByRole('switch', { name: 'Desktop: Swarm Board', exact: true })
  let foundControl = null
  try {
    foundControl = await waitUntil(async () => {
      if ((await page.locator('[data-slot="workspace-page-layer"][data-route-covered]').count()) > 0) {
        await dismissSplashes(page)
      }
      if ((await sw.count()) > 0 && (await sw.first().isVisible())) return 'switch'
      const visRowBtn = page.locator('button:visible').filter({ hasText: 'Swarm Board' })
      if ((await visRowBtn.count()) > 0) return 'button'
      // Cards below the fold can sit inside content-visibility:auto; scroll the card into view if mounted.
      const scrolled = await page.evaluate(() => {
        const btnEl = [...document.querySelectorAll('button')].find(
          (el) => (el.getAttribute('aria-label') === 'Swarm Board' || (el.textContent || '').includes('Swarm Board'))
            && !el.closest('[hidden]'),
        )
        if (!btnEl) return false
        ;(btnEl.closest('[data-catalog-card]') || btnEl).scrollIntoView({ block: 'center' })
        return true
      })
      if (scrolled && (await visRowBtn.count()) > 0) return 'button'
      return null
    }, 20_000, `Swarm Board entry or Desktop switch (${shellMode})`)
  } catch (err) {
    const diag = await page.evaluate(() => ({
      url: location.href,
      inputs: [...document.querySelectorAll('input')].map((el) => el.getAttribute('aria-label') || el.placeholder || el.type).slice(0, 8),
      swarmButtons: [...document.querySelectorAll('button')].filter((el) =>
        (el.getAttribute('aria-label') || '').includes('Swarm') || (el.textContent || '').includes('Swarm'),
      ).map((el) => {
        const r = el.getBoundingClientRect()
        return { text: (el.textContent || '').trim().slice(0, 40), aria: el.getAttribute('aria-label'), hidden: Boolean(el.closest('[hidden]')), w: Math.round(r.width), h: Math.round(r.height) }
      }),
    })).catch(() => null)
    throw new Error(`${err instanceof Error ? err.message : String(err)} diag=${JSON.stringify(diag)}`)
  }

  if (foundControl === 'button') {
    await page.locator('button:visible').filter({ hasText: 'Swarm Board' }).first().click()
  }
  await sw.first().waitFor({ state: 'visible', timeout: 25_000 })
  const wasChecked = (await sw.first().getAttribute('aria-checked')) === 'true'
  if (!wasChecked) await sw.first().click()
  await waitUntil(async () => (await sw.first().getAttribute('aria-checked')) === 'true', 10_000, 'Desktop: Swarm Board switch checked')
  await page.waitForTimeout(500)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)

  if (shellMode === 'redesign') {
    if ((await btn('Chats').count()) > 0 && (await btn('Chats').first().isVisible())) {
      await btn('Chats').first().click()
      await page.waitForTimeout(400)
    }
  } else {
    const leadVisible = (await btn(LEAD_TITLE).count()) > 0 && (await btn(LEAD_TITLE).first().isVisible())
    if (!leadVisible && (await btn('Capabilities').count()) > 0 && (await btn('Capabilities').first().isVisible())) {
      await btn('Capabilities').first().click()
      await page.waitForTimeout(400)
    }
  }

  if ((await btn(LEAD_TITLE).count()) > 0 && (await btn(LEAD_TITLE).first().isVisible())) {
    await btn(LEAD_TITLE).first().click()
    await page.waitForTimeout(500)
  }
  return { toggled: !wasChecked }
}

async function openPaneFromPalette(page, pane) {
  const cmdInput = page.locator('[data-slot="command-input"]').first()
  await page.keyboard.press('Control+k')
  await cmdInput.waitFor({ state: 'visible', timeout: 10_000 })
  await cmdInput.fill('')
  await page.keyboard.type('swarm', { delay: 20 })
  await waitFrames(page, 3)

  const found = await waitUntil(async () => {
    const info = await page.evaluate(() => {
      const items = [...document.querySelectorAll('[data-slot="command-item"]')]
      const rows = items.map((el, index) => {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
        const ant = el.querySelector('[data-ant]')
        return {
          index,
          text,
          selected: el.getAttribute('data-selected') === 'true',
          value: el.getAttribute('data-value') || '',
          antType: ant ? ant.getAttribute('data-ant') : null,
          antPose: ant ? ant.getAttribute('data-ant-pose') : null,
          hasKbd: Boolean(el.querySelector('kbd')),
        }
      })
      const row = rows.find((r) => r.text === 'Swarm Board' && r.antType === 'queen' && !r.value.includes('sp-plugin:')) || null
      return { rows, row }
    })
    return info.row ? info : null
  }, 10_000, 'Swarm Board row in command palette')

  if (!found.row.selected) {
    for (let i = 0; i < found.rows.length; i += 1) {
      await page.keyboard.press('ArrowDown')
      await page.waitForTimeout(80)
      const isSelected = await page.evaluate(() => {
        const sel = document.querySelector('[data-slot="command-item"][data-selected="true"]')
        return Boolean(
          sel
          && (sel.textContent || '').replace(/\s+/g, ' ').trim() === 'Swarm Board'
          && sel.querySelector('[data-ant="queen"]'),
        )
      })
      if (isSelected) break
    }
  }
  await page.keyboard.press('Enter')
  await pane.waitFor({ state: 'visible', timeout: 20_000 })
  return found.row
}

async function selectAlphaSwarm(page, pane) {
  // The pane opens on the Swarm of the chat in focus, and on the list when no chat is.
  const row = pane.locator(`[data-swarm-row="${ALPHA_ID}"]`).first()
  await row.or(pane.locator('[data-swarm-title]')).first().waitFor({ state: 'visible', timeout: 20_000 })
  if (await row.isVisible()) await row.click()
  await pane.locator(`[data-swarm-title][title$="${ALPHA_ID}"]`).waitFor({ state: 'visible', timeout: 20_000 })
  await pane.locator('[role="tab"][data-tab="overview"]').click()
  await pane.locator('[data-overview-section="goal"] [data-overview-goal]').waitFor({ state: 'visible', timeout: 20_000 })
  await waitFrames(page, 3)
}

async function clickTabAndVerifySelected(page, pane, tabId) {
  const tab = pane.locator(`[role="tab"][data-tab="${tabId}"]`).first()
  await tab.waitFor({ state: 'visible', timeout: 15_000 })
  await tab.click()
  await waitUntil(async () => (await tab.getAttribute('aria-selected')) === 'true', 10_000, `tab ${tabId} aria-selected=true`)
  await waitFrames(page, 2)
  return tab
}

async function closeSwarmPane(page, pane) {
  const hostTab = page.locator(`[data-tree-tab="${PANE_ID}"]`).first()
  await hostTab.waitFor({ state: 'visible', timeout: 10_000 })
  await hostTab.hover()
  await page.waitForTimeout(150)
  const closeBtn = hostTab.locator('button[aria-label*="Close"], button[title*="Close"], button').last()
  await closeBtn.click({ force: true })
  await waitUntil(async () => (await pane.count()) === 0, 10_000, 'Swarm Board pane unmount')
  await waitFrames(page, 3)
}

async function verifyAllFiveTabs(page, pane, shellTag) {
  const prefix = `pane_${shellTag}_tab`
  const tabRecords = {}
  const shotPrefix = shellTag
  let restartOverviewLine = null
  let restartBoardInfo = null
  let restartMembersInfo = null
  let w1OverviewInfo = null

  // 1) Overview tab
  await runCheck(`${prefix}_overview`, async () => {
    await clickTabAndVerifySelected(page, pane, 'overview')
    await pane.locator('[data-overview-section="goal"] [data-overview-goal]').waitFor({ state: 'visible', timeout: 15_000 })
    await pane.locator('[data-overview-section="team"] [data-team-tile="w1"]').waitFor({ state: 'visible', timeout: 15_000 })
    const info = await page.evaluate(() => {
      const root = document.querySelector('[data-swarm-board-pane]')
      const goal = root?.querySelector('[data-overview-section="goal"] [data-overview-goal]')?.textContent?.replace(/\s+/g, ' ').trim() || ''
      const w2Line = root?.querySelector('[data-interrupted-line]')
      const w2LineText = w2Line ? (w2Line.textContent || '').replace(/\s+/g, ' ').trim() : null
      const w1Tile = root?.querySelector('[data-overview-section="team"] [data-team-tile="w1"]')
      const w2Tile = root?.querySelector('[data-overview-section="team"] [data-team-tile="w2"]')
      return {
        goal,
        w2LineText,
        w1TileText: w1Tile ? (w1Tile.textContent || '').replace(/\s+/g, ' ').trim() : null,
        w1TileAria: w1Tile ? w1Tile.getAttribute('aria-label') : null,
        hasW2Tile: Boolean(w2Tile),
      }
    })
    assert(info.goal === ALPHA_GOAL, `${shellTag} overview`, `goal=${JSON.stringify(ALPHA_GOAL)}`, JSON.stringify(info.goal))
    assert(Boolean(info.w1TileText) && info.hasW2Tile, `${shellTag} overview`, 'w1 and w2 team tiles', JSON.stringify(info))
    restartOverviewLine = info.w2LineText
    w1OverviewInfo = { tileText: info.w1TileText, tileAria: info.w1TileAria }
    const shot = await capturePane(page, pane, `${shotPrefix}-overview.png`, {
      shell: shellTag,
      tab: 'overview',
      description: `${shellTag} shell Overview tab (900px, light, en)`,
    })
    tabRecords.overview = { aria_selected: true, marker: `[data-overview-goal]=${info.goal}`, file: shot.filename, sha256: shot.sha256 }
    return `aria-selected=true goal=${JSON.stringify(info.goal)} shot=${shot.filename}`
  })

  // 2) Board tab
  await runCheck(`${prefix}_board`, async () => {
    await clickTabAndVerifySelected(page, pane, 'board')
    await pane.locator('[data-board-feed] article[data-seq]').first().waitFor({ state: 'visible', timeout: 15_000 })
    const info = await page.evaluate(() => {
      const feed = document.querySelector('[data-swarm-board-pane] [data-board-feed]')
      const posts = [...(feed?.querySelectorAll('article[data-seq]') || [])].map((el) => ({
        seq: Number(el.getAttribute('data-seq')),
        body: (el.querySelector('[data-post-body]')?.textContent || '').replace(/\s+/g, ' ').trim(),
      }))
      return {
        count: posts.length,
        nonEmptyCount: posts.filter((p) => p.body.length > 0).length,
        doneSeqs: posts.filter((p) => p.body.toLowerCase().includes('[done]')).map((p) => p.seq),
        newestSeq: posts[0]?.seq ?? null,
        newestFirst: posts.every((p, i) => i === 0 || p.seq < posts[i - 1].seq),
      }
    })
    assert(info.count >= 6 && info.nonEmptyCount === info.count, `${shellTag} board`, '>=6 non-empty article[data-seq] posts', JSON.stringify(info))
    assert(info.newestFirst, `${shellTag} board`, 'posts in descending seq order (newest first)', JSON.stringify(info))
    restartBoardInfo = info
    const shot = await capturePane(page, pane, `${shotPrefix}-board.png`, {
      shell: shellTag,
      tab: 'board',
      description: `${shellTag} shell Board tab (900px, light, en)`,
    })
    tabRecords.board = { aria_selected: true, marker: `[data-board-feed] posts=${info.count} newest=#${info.newestSeq}`, file: shot.filename, sha256: shot.sha256 }
    return `aria-selected=true posts=${info.count} newest=#${info.newestSeq} shot=${shot.filename}`
  })

  // 3) Members tab
  await runCheck(`${prefix}_members`, async () => {
    await clickTabAndVerifySelected(page, pane, 'members')
    await pane.locator('[data-member-row="w2"]').waitFor({ state: 'visible', timeout: 15_000 })
    await pane.locator('[data-member-row="w1"]').waitFor({ state: 'visible', timeout: 15_000 })
    const info = await page.evaluate(() => {
      const root = document.querySelector('[data-swarm-board-pane]')
      const readRow = (name) => {
        const row = root?.querySelector(`[data-member-row="${name}"]`)
        if (!row) return null
        const statusEl = row.querySelector('[data-member-control="status"]')
        const groupEl = row.closest('[data-member-group]')
        return {
          name,
          group: groupEl ? groupEl.getAttribute('data-member-group') : null,
          statusText: statusEl ? (statusEl.textContent || '').replace(/\s+/g, ' ').trim() : null,
          dataStatus: statusEl ? statusEl.getAttribute('data-status') : null,
          rowText: (row.textContent || '').replace(/\s+/g, ' ').trim(),
        }
      }
      return {
        coordinator: readRow('coordinator'),
        w1: readRow('w1'),
        w2: readRow('w2'),
      }
    })
    assert(
      Boolean(info.coordinator?.statusText && info.w1?.statusText && info.w2?.statusText),
      `${shellTag} members`,
      'coordinator, w1, w2 rows with status labels',
      JSON.stringify(info),
    )
    if (shellTag === 'redesign') {
      const w2Tip = await hoverTooltipText(page, pane.locator('[data-member-row="w2"] [data-member-control="status"]').first(), 'w2 status')
      const w1Tip = await hoverTooltipText(page, pane.locator('[data-member-row="w1"] [data-member-control="status"]').first(), 'w1 status')
      restartMembersInfo = { ...info, w2Tip, w1Tip }
    }
    const shot = await capturePane(page, pane, `${shotPrefix}-members.png`, {
      shell: shellTag,
      tab: 'members',
      description: `${shellTag} shell Members tab (900px, light, en)`,
    })
    tabRecords.members = {
      aria_selected: true,
      marker: `rows=coordinator,w1(${info.w1.statusText}),w2(${info.w2.statusText})`,
      file: shot.filename,
      sha256: shot.sha256,
    }
    return `aria-selected=true w1=${JSON.stringify(info.w1.statusText)} w2=${JSON.stringify(info.w2.statusText)} shot=${shot.filename}`
  })

  // 4) Graph tab
  await runCheck(`${prefix}_graph`, async () => {
    await clickTabAndVerifySelected(page, pane, 'graph')
    await pane.locator('[data-graph-tab] [data-colony-map] [data-colony-svg]').waitFor({ state: 'visible', timeout: 20_000 })
    const info = await waitUntil(async () => {
      const state = await page.evaluate(() => {
        const root = document.querySelector('[data-swarm-board-pane] [data-graph-tab]')
        if (!root) return null
        const summaryText = (root.querySelector('[data-graph-summary]')?.textContent || '').replace(/\s+/g, ' ').trim()
        const hasColonySvg = Boolean(root.querySelector('[data-colony-map] [data-colony-svg]'))
        const hasHub = Boolean(root.querySelector('[data-colony-cell="hub"]'))
        const activeView = root.querySelector('[data-graph-view][aria-pressed="true"]')?.getAttribute('data-graph-view') || null
        if (!summaryText || !hasColonySvg || !hasHub) return null
        return { summaryText, hasColonySvg, hasHub, activeView }
      })
      return state
    }, 15_000, `${shellTag} graph colony map`)
    const shot = await capturePane(page, pane, `${shotPrefix}-graph.png`, {
      shell: shellTag,
      tab: 'graph',
      description: `${shellTag} shell Graph tab (900px, light, en)`,
    })
    tabRecords.graph = {
      aria_selected: true,
      marker: `[data-colony-map] view=${info.activeView} summary=${info.summaryText}`,
      file: shot.filename,
      sha256: shot.sha256,
    }
    return `aria-selected=true view=${info.activeView} summary=${JSON.stringify(info.summaryText)} shot=${shot.filename}`
  })

  // 5) History (Raw) tab
  await runCheck(`${prefix}_history`, async () => {
    await clickTabAndVerifySelected(page, pane, 'history')
    await pane.locator('[data-raw-segment="history"]').waitFor({ state: 'visible', timeout: 15_000 })
    await pane.locator('[data-audit-event]').first().waitFor({ state: 'visible', timeout: 15_000 })
    const info = await page.evaluate(() => {
      const root = document.querySelector('[data-swarm-board-pane]')
      const segPressed = root?.querySelector('[data-raw-segment="history"]')?.getAttribute('aria-pressed')
      const events = [...(root?.querySelectorAll('[data-audit-event]') || [])].map((el) =>
        (el.textContent || '').replace(/\s+/g, ' ').trim(),
      )
      return {
        segPressed,
        eventCount: events.length,
        nonEmptyCount: events.filter((t) => t.length > 0).length,
      }
    })
    assert(
      info.segPressed === 'true' && info.eventCount >= 1 && info.nonEmptyCount === info.eventCount,
      `${shellTag} history`,
      'history segment aria-pressed=true and >=1 non-empty [data-audit-event]',
      JSON.stringify(info),
    )
    const shot = await capturePane(page, pane, `${shotPrefix}-history.png`, {
      shell: shellTag,
      tab: 'history',
      description: `${shellTag} shell History/Raw tab (900px, light, en)`,
    })
    tabRecords.history = {
      aria_selected: true,
      marker: `[data-raw-segment="history"] audit_events=${info.eventCount}`,
      file: shot.filename,
      sha256: shot.sha256,
    }
    return `aria-selected=true audit_events=${info.eventCount} shot=${shot.filename}`
  })

  return { tabRecords, restartOverviewLine, restartBoardInfo, restartMembersInfo, w1OverviewInfo }
}

async function readLocalMark(page) {
  return page.evaluate((id) => {
    const isMark = (key) => key.startsWith('hermes.plugin.swarm-board.readMark.[') && key.endsWith(`,${JSON.stringify(id)}]`)
    const key = Object.keys(localStorage).find(isMark)
    if (!key) return null
    const raw = localStorage.getItem(key)
    try { return JSON.parse(raw) } catch { return raw }
  }, ALPHA_ID)
}

// The Board shows the newest post first: the newest edge is the top of the feed, the oldest post is at its end.
async function scrollFeedToOldestAndVerifyAway(page) {
  await page.evaluate(() => {
    const feed = document.querySelector('[data-swarm-board-pane] [data-board-feed]')
    if (!feed) throw new Error('missing [data-board-feed]')
    feed.scrollTop = feed.scrollHeight
  })
  await waitUntil(async () => {
    return page.evaluate(() => {
      const paneEl = document.querySelector('[data-swarm-board-pane]')
      const feed = paneEl?.querySelector('[data-board-feed]')
      const oldest = [...(feed?.querySelectorAll('article[data-seq]') || [])].at(-1)
      if (!oldest) return false
      const latestBtn = paneEl.querySelector('[data-jump-latest]')
      return oldest.getBoundingClientRect().bottom <= feed.getBoundingClientRect().bottom + 2 && Boolean(latestBtn)
    })
  }, 10_000, 'Board feed scrolled down to the oldest post with Latest button visible')
}

async function waitForUnreadDivider(page, when) {
  return waitUntil(async () => {
    return page.evaluate(() => {
      const div = document.querySelector('[data-swarm-board-pane] [data-board-feed] [data-unread-divider]')
      if (!div) return null
      const neighbour = (el) => ({
        tag: el?.tagName?.toLowerCase() || null,
        seq: el?.getAttribute('data-seq') ? Number(el.getAttribute('data-seq')) : null,
      })
      return {
        text: (div.textContent || '').replace(/\s+/g, ' ').trim(),
        above: neighbour(div.previousElementSibling),
        below: neighbour(div.nextElementSibling),
      }
    })
  }, 10_000, `[data-unread-divider] ${when}`)
}

function assertDividerPlacement(info, call, oldestUnreadSeq, newestReadSeq) {
  assert(
    info.above.tag === 'article' && info.above.seq === oldestUnreadSeq
      && info.below.tag === 'article' && info.below.seq === newestReadSeq,
    call,
    `directly below article[data-seq="${oldestUnreadSeq}"] (oldest unread) and above article[data-seq="${newestReadSeq}"] (newest read)`,
    JSON.stringify(info),
  )
}

async function ensureDividerVisibleForCapture(page) {
  await page.evaluate(() => {
    const feed = document.querySelector('[data-swarm-board-pane] [data-board-feed]')
    const div = feed?.querySelector('[data-unread-divider]')
    if (!feed || !div) return
    const fr = feed.getBoundingClientRect()
    const dr = div.getBoundingClientRect()
    if (dr.top < fr.top + 8 || dr.bottom > fr.bottom - 8) {
      div.scrollIntoView({ block: 'center' })
    }
  })
}

async function main() {
  await syncUiPreferences()

  // =========================================================================
  // Phase 1: Redesigned shell (criteria 6, 9, 10, plus 5-tab & restart PNGs)
  // =========================================================================
  let session = null
  try {
    session = await launchShellSession('redesign', 'redesign', { resetProfile: true, shellLabel: 'redesign' })
    const { page, pane } = session

    const redesignReady = await runCheck('pane_redesign_shell', async () => {
      const switchRes = await enableDesktopPlugin(page, 'redesign')
      const palRow = await openPaneFromPalette(page, pane)
      const placement = await page.evaluate((paneId) => {
        const shell = document.documentElement.dataset.shell || null
        const paneEl = document.querySelector('[data-swarm-board-pane]')
        const swarmTab = document.querySelector(`[data-tree-tab="${paneId}"]`)
        const overviewTab = document.querySelector('[data-tree-tab="portal-overview"]')
        const swarmGroup = swarmTab?.closest('[data-tree-group]')?.getAttribute('data-tree-group') || null
        const overviewGroup = overviewTab?.closest('[data-tree-group]')?.getAttribute('data-tree-group') || null
        const paneGroup = paneEl?.closest('[data-tree-group]')?.getAttribute('data-tree-group') || null
        const wsGroup = document.querySelector('[data-tree-group][data-zone-pane="workspace"]')?.getAttribute('data-tree-group')
          || document.querySelector('[data-tree-group="grp-main"]')?.getAttribute('data-tree-group')
          || null
        return { shell, swarmGroup, overviewGroup, paneGroup, wsGroup, hasSwarmTab: Boolean(swarmTab), hasOverviewTab: Boolean(overviewTab) }
      }, PANE_ID)
      assert(placement.shell === 'portal', 'redesign shell', 'dataset.shell="portal"', JSON.stringify(placement.shell))
      assert(
        placement.hasSwarmTab && placement.hasOverviewTab && placement.swarmGroup && placement.swarmGroup === placement.overviewGroup && placement.paneGroup === placement.swarmGroup,
        'redesign tool-panel placement',
        'Swarm Board tab in portal-overview tool-panel group (no separate right dock)',
        JSON.stringify(placement),
      )
      await selectAlphaSwarm(page, pane)
      const measuredWidth = await setPaneWidth(page, pane, TARGET_PANE_WIDTH)
      summary.shells.redesign = {
        shell: placement.shell,
        placement,
        palette_row: palRow.text,
        switch_toggled: switchRes.toggled,
        pane_width: measuredWidth,
        tabs: {},
      }
      return `shell=${placement.shell} group=${placement.swarmGroup}==portal-overview width=${measuredWidth}px`
    })

    if (redesignReady) {
      const res = await verifyAllFiveTabs(page, pane, 'redesign')
      summary.shells.redesign.tabs = res.tabRecords

      // Criterion 9: Restart state on screen (w2 interrupted in Overview + Members, no fabricated [done] on Board)
      await runCheck('pane_restart_w2_interrupted', async () => {
        const lineText = res.restartOverviewLine || ''
        assert(
          lineText === CATALOG.interruptedW2,
          'Overview line of the restart',
          JSON.stringify(CATALOG.interruptedW2),
          JSON.stringify(lineText),
        )
        const w2 = res.restartMembersInfo?.w2
        const w2Tip = res.restartMembersInfo?.w2Tip || ''
        assert(
          w2?.dataStatus === 'idle' && w2?.statusText === CATALOG.statusInterrupted,
          'Members w2 status',
          `data-status="idle" text=${JSON.stringify(CATALOG.statusInterrupted)}`,
          JSON.stringify(w2),
        )
        assert(
          w2Tip.includes(CATALOG.ruleRunInterrupted),
          'Members w2 tooltip',
          `text containing ${JSON.stringify(CATALOG.ruleRunInterrupted)}`,
          JSON.stringify(w2Tip),
        )
        const boardDone = res.restartBoardInfo?.doneSeqs ?? null
        assert(Array.isArray(boardDone) && boardDone.length === 0, 'Board [done] posts', '0 fabricated [done] posts', JSON.stringify(boardDone))

        // Capture focused PNG of w1/w2 Members rows after restart
        await clickTabAndVerifySelected(page, pane, 'members')
        await pane.locator('[data-member-row="w2"]').waitFor({ state: 'visible', timeout: 15_000 })
        await pane.locator('[data-member-row="w1"]').waitFor({ state: 'visible', timeout: 15_000 })
        const rowsShot = await captureMembersRows(page, pane, 'members-w1-w2-after-restart.png')
        summary.restart_state = {
          w2_overview_line_text: lineText,
          w2_members_status: w2.statusText,
          w2_members_data_status: w2.dataStatus,
          w2_members_tip_text: w2Tip,
          board_post_count: res.restartBoardInfo.count,
          board_done_post_count: boardDone.length,
          capture: { filename: rowsShot.filename, sha256: rowsShot.sha256 },
        }
        return `overview=${JSON.stringify(lineText)} members_tip=${JSON.stringify(w2Tip)} done_posts=0 shot=${rowsShot.filename}`
      })

      // Criterion 10: Stopped, not Queued (Alpha w1 Members row & Overview tile never read catalog queued label)
      await runCheck('pane_w1_stopped_not_queued', async () => {
        const w1 = res.restartMembersInfo?.w1
        const w1Tip = res.restartMembersInfo?.w1Tip || ''
        const tileText = res.w1OverviewInfo?.tileText || ''
        const tileAria = res.w1OverviewInfo?.tileAria || ''
        assert(Boolean(w1?.statusText), 'Members w1 row', 'non-empty status text', JSON.stringify(w1))
        assert(w1.dataStatus !== 'queued', 'Members w1 data-status', '!== "queued"', JSON.stringify(w1.dataStatus))
        const queuedLabels = [CATALOG.statusQueued, CATALOG.statusQueuedPartial]
        for (const forbidden of queuedLabels) {
          assert(w1.statusText !== forbidden, 'Members w1 status', `not ${JSON.stringify(forbidden)}`, JSON.stringify(w1.statusText))
          assert(!tileText.includes(forbidden), 'Overview w1 tile text', `not containing ${JSON.stringify(forbidden)}`, JSON.stringify(tileText))
          assert(!tileAria.includes(forbidden), 'Overview w1 tile aria-label', `not containing ${JSON.stringify(forbidden)}`, JSON.stringify(tileAria))
        }
        summary.stopped_not_queued = {
          queued_catalog_labels: queuedLabels,
          w1_members_label: w1.statusText,
          w1_members_data_status: w1.dataStatus,
          w1_members_group: w1.group,
          w1_members_tip_text: w1Tip,
          w1_overview_tile_text: tileText,
          w1_overview_tile_aria_label: tileAria,
        }
        return `members=${JSON.stringify(w1.statusText)} (data-status=${w1.dataStatus}, group=${w1.group}) overview_aria=${JSON.stringify(tileAria)}`
      })
    }
  } finally {
    if (session) await session.close()
  }

  // =========================================================================
  // Phase 2: Classic shell placement + 5 tabs (criterion 7)
  // =========================================================================
  session = null
  try {
    session = await launchShellSession('classic', 'classic', { resetProfile: true, shellLabel: 'classic' })
    const { page, pane } = session

    const classicReady = await runCheck('pane_classic_placement', async () => {
      const switchRes = await enableDesktopPlugin(page, 'classic')
      const palRow = await openPaneFromPalette(page, pane)
      const placement = await page.evaluate(() => {
        const shell = document.documentElement.dataset.shell || 'classic'
        const paneEl = document.querySelector('[data-swarm-board-pane]')
        const paneGroupEl = paneEl?.closest('[data-tree-group]') || null
        const paneGroup = paneGroupEl?.getAttribute('data-tree-group') || null
        const pr = paneEl?.getBoundingClientRect()
        let wsEl = document.querySelector('[data-tree-group][data-zone-pane="workspace"]')
          || document.querySelector('[data-tree-tab="workspace"]')?.closest('[data-tree-group]')
          || document.querySelector('[data-tree-group="grp-main"]')
          || document.querySelector('[data-pane-host="workspace"]')
        if (!wsEl && pr) {
          const leftGroups = [...document.querySelectorAll('[data-tree-group]:not([data-pane-host])')]
            .filter((el) => el !== paneGroupEl)
            .map((el) => ({ el, r: el.getBoundingClientRect() }))
            .filter(({ r }) => r.width >= 200 && r.height >= 200 && r.right <= pr.left + 8)
            .sort((a, b) => b.r.right - a.r.right)
          wsEl = leftGroups[0]?.el || null
        }
        const wr = wsEl?.getBoundingClientRect()
        const wsGroup = wsEl?.getAttribute('data-tree-group') || null
        return {
          shell,
          paneGroup,
          wsGroup,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          paneBox: pr ? { x: Math.round(pr.x), y: Math.round(pr.y), width: Math.round(pr.width), height: Math.round(pr.height), right: Math.round(pr.right) } : null,
          wsBox: wr ? { x: Math.round(wr.x), y: Math.round(wr.y), width: Math.round(wr.width), height: Math.round(wr.height), right: Math.round(wr.right) } : null,
        }
      })
      assert(placement.shell === 'classic', 'classic shell', 'shell="classic"', JSON.stringify(placement.shell))
      assert(
        Boolean(placement.paneBox && placement.wsBox && placement.wsBox.width > 0 && placement.paneBox.width >= 300),
        'classic geometry',
        'visible workspace and pane (>=300px)',
        JSON.stringify(placement),
      )
      assert(
        placement.paneBox.x >= placement.wsBox.right - 8
          && (placement.viewport.width - placement.paneBox.right) <= 80
          && Boolean(placement.paneGroup && placement.wsGroup && placement.paneGroup !== placement.wsGroup),
        'classic right-of-workspace tile',
        `pane.x >= ws.right (${placement.wsBox.right}) on right edge in distinct group`,
        JSON.stringify(placement),
      )
      await selectAlphaSwarm(page, pane)
      const measuredWidth = await setPaneWidth(page, pane, TARGET_PANE_WIDTH)
      summary.shells.classic = {
        shell: placement.shell,
        placement,
        palette_row: palRow.text,
        switch_toggled: switchRes.toggled,
        pane_width: measuredWidth,
        tabs: {},
      }
      return `shell=${placement.shell} pane.x=${placement.paneBox.x} >= ws.right=${placement.wsBox.right} width=${measuredWidth}px`
    })

    if (classicReady) {
      const res = await verifyAllFiveTabs(page, pane, 'classic')
      summary.shells.classic.tabs = res.tabRecords
    }
  } finally {
    if (session) await session.close()
  }

  // =========================================================================
  // Phase 3: Unread divider (criterion 11a tab round-trip & 11b close/reopen)
  // =========================================================================
  let lastSeq = 0
  for (let i = 1; i <= 30; i += 1) {
    const author = i % 2 === 0 ? 'coordinator' : 'w1'
    const res = appendAlphaPost(author, `Alpha routine progress update ${i} of 30.`, lastSeq)
    lastSeq = res.seq
  }

  session = null
  try {
    // Reuse the redesign browser profile where Desktop: Swarm Board is already enabled.
    session = await launchShellSession('redesign', 'redesign', { resetProfile: false, shellLabel: 'redesign-unread-divider' })
    const { page, pane } = session

    const palOk = await page.evaluate(() => document.documentElement.dataset.shell === 'portal')
    assert(palOk, 'unread divider session', 'portal shell', String(palOk))
    await openPaneFromPalette(page, pane)
    await selectAlphaSwarm(page, pane)
    await setPaneWidth(page, pane, TARGET_PANE_WIDTH)

    // Criterion 11(a): Leave to Overview and return to Board
    let afterASeq = lastSeq
    await runCheck('pane_unread_divider_tab_return', async () => {
      await clickTabAndVerifySelected(page, pane, 'board')
      const feedGeom = await waitUntil(async () => {
        return page.evaluate((expSeq) => {
          const feed = document.querySelector('[data-swarm-board-pane] [data-board-feed]')
          if (!feed) return null
          const posts = [...feed.querySelectorAll('article[data-seq]')]
          const newestSeq = posts.length ? Number(posts[0].getAttribute('data-seq')) : 0
          if (newestSeq < expSeq) return null
          const scrollHeight = Math.round(feed.scrollHeight)
          const clientHeight = Math.round(feed.clientHeight)
          const distFromNewest = Math.round(feed.scrollTop)
          if (scrollHeight <= clientHeight + 80 || distFromNewest > 24) return null
          return { newestSeq, scrollHeight, clientHeight, distFromNewest }
        }, lastSeq)
      }, 20_000, `Board at the top showing seq ${lastSeq} first with scrollable overflow`)

      // Wait past read-mark dwell and verify localStorage key recorded lastSeq
      const markRecorded = await waitUntil(async () => {
        const v = await readLocalMark(page)
        return v === feedGeom.newestSeq ? v : null
      }, 10_000, `${READ_MARK_KEY} === ${feedGeom.newestSeq}`)

      // Scroll down to the oldest post, append 2 neutral posts, wait past dwell, confirm mark stayed unchanged
      await scrollFeedToOldestAndVerifyAway(page)
      const p1 = appendAlphaPost('w1', 'Alpha follow-up notice 1.', markRecorded)
      const p2 = appendAlphaPost('coordinator', 'Alpha follow-up notice 2.', p1.seq)
      afterASeq = p2.seq

      await waitUntil(async () => {
        return page.evaluate((expSeq) => {
          const feed = document.querySelector('[data-swarm-board-pane] [data-board-feed]')
          return Boolean(feed?.querySelector(`article[data-seq="${expSeq}"]`))
        }, p2.seq)
      }, 15_000, `Board live poll received seq ${p2.seq}`)
      await page.waitForTimeout(READ_MARK_DWELL_WAIT_MS)
      const markWhileAway = await readLocalMark(page)
      assert(markWhileAway === markRecorded, 'unread divider (a) away from the newest post', `mark unchanged (${markRecorded})`, JSON.stringify(markWhileAway))

      // Leave to Overview and return to Board
      await clickTabAndVerifySelected(page, pane, 'overview')
      await pane.locator('[data-overview-section="goal"]').waitFor({ state: 'visible', timeout: 10_000 })
      const markBeforeReturn = await readLocalMark(page)
      assert(markBeforeReturn === markRecorded, 'unread divider (a) on Overview', `mark=${markRecorded}`, JSON.stringify(markBeforeReturn))

      await clickTabAndVerifySelected(page, pane, 'board')
      const dividerInfo = await waitForUnreadDivider(page, 'after returning from Overview')
      assertDividerPlacement(dividerInfo, 'unread divider (a) placement', p1.seq, markRecorded)

      await ensureDividerVisibleForCapture(page)
      const shot = await capturePane(page, pane, 'unread-divider-tab-return.png', {
        shell: 'redesign',
        tab: 'board',
        description: `Unread divider after Overview round-trip between unread #${p1.seq} and read #${markRecorded}`,
      })
      summary.unread_divider = {
        appended_initial_count: 30,
        storage_key: READ_MARK_KEY,
        feed_scroll_height: feedGeom.scrollHeight,
        feed_client_height: feedGeom.clientHeight,
        tab_return: {
          mark_recorded: markRecorded,
          mark_while_away: markWhileAway,
          mark_before_return: markBeforeReturn,
          appended_seqs: [p1.seq, p2.seq],
          divider_present: true,
          divider_text: dividerInfo.text,
          oldest_unread_seq: dividerInfo.above.seq,
          newest_read_seq: dividerInfo.below.seq,
          file: shot.filename,
          sha256: shot.sha256,
        },
      }
      return `mark=${markRecorded} (unchanged while away) divider_between=#${dividerInfo.above.seq}/#${dividerInfo.below.seq} shot=${shot.filename}`
    })

    // Criterion 11(b): Separately close the pane and reopen from command palette
    await runCheck('pane_unread_divider_reopen', async () => {
      // Advance read mark to afterASeq at the newest edge (the top) first so (b) checks tab-place retention independently
      const latestBtn = pane.locator('[data-jump-latest]').first()
      if ((await latestBtn.count()) > 0 && (await latestBtn.isVisible())) {
        await latestBtn.click()
      } else {
        await page.evaluate(() => {
          const feed = document.querySelector('[data-swarm-board-pane] [data-board-feed]')
          if (feed) feed.scrollTop = 0
        })
      }
      const markRecorded = await waitUntil(async () => {
        const v = await readLocalMark(page)
        return v === afterASeq ? v : null
      }, 10_000, `${READ_MARK_KEY} === ${afterASeq} before close/reopen`)

      await scrollFeedToOldestAndVerifyAway(page)
      const p3 = appendAlphaPost('w1', 'Alpha reopen notice 1.', markRecorded)
      const p4 = appendAlphaPost('coordinator', 'Alpha reopen notice 2.', p3.seq)

      await waitUntil(async () => {
        return page.evaluate((expSeq) => {
          const feed = document.querySelector('[data-swarm-board-pane] [data-board-feed]')
          return Boolean(feed?.querySelector(`article[data-seq="${expSeq}"]`))
        }, p4.seq)
      }, 15_000, `Board live poll received seq ${p4.seq}`)
      await page.waitForTimeout(READ_MARK_DWELL_WAIT_MS)
      const markWhileAway = await readLocalMark(page)
      assert(markWhileAway === markRecorded, 'unread divider (b) away from the newest post', `mark unchanged (${markRecorded})`, JSON.stringify(markWhileAway))

      // Close pane and reopen from command palette
      await closeSwarmPane(page, pane)
      const markBeforeReopen = await readLocalMark(page)
      assert(markBeforeReopen === markRecorded, 'unread divider (b) after close', `mark=${markRecorded}`, JSON.stringify(markBeforeReopen))

      await openPaneFromPalette(page, pane)
      await selectAlphaSwarm(page, pane)
      await setPaneWidth(page, pane, TARGET_PANE_WIDTH)
      await clickTabAndVerifySelected(page, pane, 'board')

      const dividerInfo = await waitForUnreadDivider(page, 'after closing and reopening pane')
      assertDividerPlacement(dividerInfo, 'unread divider (b) placement', p3.seq, markRecorded)

      await ensureDividerVisibleForCapture(page)
      const shot = await capturePane(page, pane, 'unread-divider-reopen.png', {
        shell: 'redesign',
        tab: 'board',
        description: `Unread divider after pane close and palette reopen between unread #${p3.seq} and read #${markRecorded}`,
      })
      summary.unread_divider.reopen = {
        mark_recorded: markRecorded,
        mark_while_away: markWhileAway,
        mark_before_reopen: markBeforeReopen,
        appended_seqs: [p3.seq, p4.seq],
        divider_present: true,
        divider_text: dividerInfo.text,
        oldest_unread_seq: dividerInfo.above.seq,
        newest_read_seq: dividerInfo.below.seq,
        file: shot.filename,
        sha256: shot.sha256,
      }
      return `mark=${markRecorded} (unchanged while away) divider_between=#${dividerInfo.above.seq}/#${dividerInfo.below.seq} shot=${shot.filename}`
    })
  } finally {
    if (session) await session.close()
  }

  // =========================================================================
  // Criterion 8: Zero unallowed errors across all strict listeners on all flows
  // =========================================================================
  const { runFixtureCounts, runAllowlistCounts, staleFixtureIds, staleAllowlistIds } = buildRunErrorReport()
  const runFixtureText = HOST_OFFLINE_FIXTURES.map((f) => `${f.id}=${runFixtureCounts[f.id]}`).join(', ')
  const runAllowlistText = ERROR_ALLOWLIST.length === 0
    ? 'allowlist=empty (0 entries)'
    : `allowlist[${ERROR_ALLOWLIST.map((a) => {
      const count = runAllowlistCounts[a.id]
      return `${a.id}=${count}${count === 0 ? '(unmatched)' : ''}`
    }).join(', ')}]`
  const staleFixturesLabel = staleFixtureIds.length === 0 ? '0' : `${staleFixtureIds.length}(${staleFixtureIds.join(',')})`
  const staleAllowlistLabel = staleAllowlistIds.length === 0 ? '0' : `${staleAllowlistIds.length}(${staleAllowlistIds.join(',')})`
  const unallowedTotal = Object.values(summary.error_counts).reduce((acc, n) => acc + n, 0)
  const rawTotal = Object.values(summary.raw_error_counts).reduce((acc, n) => acc + n, 0)
  const fixtureTotal = Object.values(runFixtureCounts).reduce((acc, n) => acc + n, 0)
  console.log(
    `pane_run_summary: shells=${shellTrackers.map((t) => t.shell).join(',')}`
      + ` | raw_console_errors=${summary.raw_error_counts.console_errors}`
      + ` raw_console_warnings=${summary.raw_error_counts.console_warnings}`
      + ` raw_failed_requests=${summary.raw_error_counts.failed_requests}`
      + ` raw_page_errors=${summary.raw_error_counts.page_errors}`
      + ` raw_http_errors=${summary.raw_error_counts.http_errors}`
      + ` raw_aborted_external=${summary.raw_error_counts.aborted_external}`
      + ` | unallowed_total=${unallowedTotal}`
      + ` | fixtures[${runFixtureText}] stale_fixtures=${staleFixturesLabel}`
      + ` | ${runAllowlistText} stale_allowlist=${staleAllowlistLabel}`,
  )

  const bad = Object.entries(errors).filter(([, list]) => list.length > 0)
  const zeroDetail = bad.length === 0
    ? `0 unallowed errors across redesign, classic, and redesign-unread-divider (raw_total=${rawTotal}, allowlisted=${allowlistedItems.length}, local_fixtures_served=${fixtureTotal})`
    : `expected 0 unallowed errors across ${ERROR_BUCKETS.length} error lists, got ${bad.map(([k, list]) => `${k}=${list.length} (${JSON.stringify(list[0])})`).join('; ')} (raw_total=${rawTotal}, allowlisted=${allowlistedItems.length})`
  checks.pane_zero_errors = { pass: bad.length === 0, detail: zeroDetail }
  console[bad.length === 0 ? 'log' : 'error'](`${bad.length === 0 ? 'ok   ' : 'FAIL '} pane_zero_errors: ${zeroDetail}`)
}

try {
  await main()
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err)
  checks.pane_fatal = { pass: false, detail: msg }
  console.error(`FAIL  pane_fatal: ${msg}`)
} finally {
  buildRunErrorReport()
  writeFileSync(path.join(CAPTURE_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  mergeResult({
    checks,
    pane_errors: errors,
    pane_raw_errors: rawErrors,
    pane: {
      captures: captures.length,
      error_counts: summary.error_counts,
      raw_error_counts: summary.raw_error_counts,
      shell_error_summaries: shellErrorSummaries,
      offline_fixtures: summary.offline_fixtures,
      error_allowlist: summary.error_allowlist,
    },
  })
}

process.exit(Object.values(checks).length > 0 && Object.values(checks).every((c) => c.pass) ? 0 : 1)
