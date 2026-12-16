// Isolated gateway browser smoke test (Part J: Webapp launch, 5 error lists, /health, rev/delta contract).
import { execFileSync } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
  console.error('smoke.mjs requires --tmp, --port, --chromium, and --hermes-py')
  process.exit(2)
}

const NODE_MODULES = process.env.SWARM_BOARD_DESKTOP_NODE_MODULES || path.join(DESKTOP_DIR, 'node_modules')
const { chromium } = createRequire(path.join(NODE_MODULES, 'swarm-board-smoke.cjs'))('@playwright/test')
const SEED_PY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seed.py')
const ORIGIN = `http://127.0.0.1:${PORT}`
const RESULT_PATH = path.join(TMP, 'result.json')
const SESSION_TOKEN = readFileSync(path.join(TMP, 'C', 'home', 'webapp', 'session-token'), 'utf8').trim()
const PROFILE = 'default'
const API = '/api/plugins/swarm-board'
const HEX16 = /^[0-9a-f]{16}$/

const alpha = JSON.parse(readFileSync(path.join(TMP, 'fixture.json'), 'utf8'))?.profiles?.[PROFILE]?.swarm
if (!alpha?.id || typeof alpha?.head_seq !== 'number') {
  console.error(`fixture.json (profile=${PROFILE}): expected swarm.id and numeric swarm.head_seq, got ${JSON.stringify(alpha)}`)
  process.exit(2)
}
const ALPHA_ID = alpha.id
const ALPHA_HEAD = alpha.head_seq

function assert(cond, call, profile, expected, actual) {
  if (!cond) throw new Error(`${call} (profile=${profile}): expected ${expected}, got ${actual}`)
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

async function mintWindowTicket() {
  const res = await fetch(`${ORIGIN}/api/webapp/window-ticket`, {
    method: 'POST',
    headers: { 'X-Hermes-Session-Token': SESSION_TOKEN, 'Content-Type': 'application/json' },
    body: '{}',
  })
  const text = await res.text()
  assert(res.status === 200, 'POST /api/webapp/window-ticket', PROFILE, 'status 200', String(res.status))
  const { ticket } = JSON.parse(text)
  assert(Boolean(ticket), 'POST /api/webapp/window-ticket', PROFILE, 'non-empty ticket', JSON.stringify(ticket))
  return ticket
}

async function nodeFetchJson(apiPath) {
  const res = await fetch(`${ORIGIN}${apiPath}`, { headers: { 'X-Hermes-Session-Token': SESSION_TOKEN } })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { body = null }
  return { status: res.status, body, text }
}

async function pageFetchJson(page, apiPath, pageToken) {
  return page.evaluate(async ({ url, tok }) => {
    const res = await fetch(url, { credentials: 'same-origin', headers: { 'X-Hermes-Session-Token': tok } })
    const text = await res.text()
    let body = null
    try { body = JSON.parse(text) } catch { body = null }
    return { status: res.status, body, text }
  }, { url: apiPath, tok: pageToken })
}

function appendAlphaPost(minSeq) {
  const call = 'seed.py post'
  const out = JSON.parse(execFileSync(HERMES_PY, ['-B', SEED_PY, 'post', TMP], { encoding: 'utf8', timeout: 30_000 }).trim())
  assert(Number.isInteger(out?.seq) && out.seq > minSeq, call, PROFILE, `integer seq>${minSeq}`, JSON.stringify(out?.seq))
  assert(Number.isInteger(out?.rev), call, PROFILE, 'integer rev', JSON.stringify(out?.rev))
  assert(typeof out?.author === 'string' && out.author.length > 0, call, PROFILE, 'non-empty author', JSON.stringify(out?.author))
  assert(typeof out?.text === 'string' && out.text.length > 0, call, PROFILE, 'non-empty text', JSON.stringify(out?.text))
  return out
}

function assertListBody(call, b, prevRev = null) {
  assert(b.unchanged === false, call, PROFILE, 'unchanged=false', JSON.stringify(b.unchanged))
  const revOk = typeof b.rev === 'string' && HEX16.test(b.rev) && (prevRev === null || b.rev !== prevRev)
  assert(revOk, call, PROFILE, prevRev ? `16-hex rev !== ${prevRev}` : '16-hex rev', JSON.stringify(b.rev))
  const ids = Array.isArray(b.swarms) ? b.swarms.map((s) => s?.id) : []
  assert(ids.includes(ALPHA_ID), call, PROFILE, `swarms containing ${ALPHA_ID}`, JSON.stringify(ids))
  return ids
}

const errors = { console_errors: [], page_errors: [], failed_requests: [], http_errors: [], aborted_external: [] }
const checks = {}
let contractPath = 'unknown'
let ctx

async function runCheck(name, fn) {
  try {
    const detail = await fn()
    checks[name] = { pass: true, detail }
    console.log(`ok    ${name} (${contractPath}): ${detail}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    checks[name] = { pass: false, detail: msg }
    console.error(`FAIL  ${name} (${contractPath}): ${msg}`)
  }
}

try {
  const ticket = await mintWindowTicket()
  ctx = await chromium.launchPersistentContext(path.join(TMP, 'C', 'chrome'), {
    executablePath: CHROMIUM, headless: true, viewport: { width: 1280, height: 800 },
    locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', env: { ...process.env },
    args: ['--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-component-update', '--no-first-run', '--disable-default-apps', '--no-proxy-server'],
  })
  await ctx.route('**/*', (route) => {
    const url = route.request().url()
    if (url.startsWith(`${ORIGIN}/`) || url === ORIGIN) return route.continue()
    errors.aborted_external.push(url)
    return route.abort()
  })
  const page = ctx.pages()[0] || (await ctx.newPage())
  page.setDefaultTimeout(25_000)
  page.on('console', (m) => { if (m.type() === 'error') errors.console_errors.push({ text: m.text().slice(0, 500), url: m.location()?.url || '' }) })
  page.on('pageerror', (err) => errors.page_errors.push(String(err).slice(0, 500)))
  page.on('requestfailed', (req) => errors.failed_requests.push({ url: req.url(), error: req.failure()?.errorText || 'failed' }))
  page.on('response', (res) => { if (res.status() >= 400) errors.http_errors.push({ url: res.url(), status: res.status() }) })

  await page.goto(`${ORIGIN}/webapp/launch#ticket=${ticket}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !location.pathname.endsWith('/webapp/launch') && !location.hash.includes('ticket='), { timeout: 25_000 })
  await page.waitForTimeout(1500)

  const pageToken = await page.evaluate(() => sessionStorage.getItem(`hermes.webapp.session.v1:${JSON.stringify([location.origin, ''])}`) || '')
  contractPath = pageToken ? 'page' : 'node'
  const fetchJson = pageToken ? (u) => pageFetchJson(page, u, pageToken) : (u) => nodeFetchJson(u)
  const getOk = async (url) => {
    const call = `GET ${url}`
    const res = await fetchJson(url)
    assert(res.status === 200, call, PROFILE, 'status 200', String(res.status))
    return { call, b: res.body || {} }
  }
  const checkDetailUnchanged = (name, rev, since) => runCheck(name, async () => {
    assert(rev !== null && since !== null, name, PROFILE, 'rev and head_seq', `${rev}/${since}`)
    const { call, b } = await getOk(`${API}/swarms/${ALPHA_ID}?profile=${PROFILE}&rev=${rev}&since=${since}`)
    assert(b.unchanged === true, call, PROFILE, 'unchanged=true', JSON.stringify(b.unchanged))
    assert(b.rev === rev, call, PROFILE, `rev=${rev}`, JSON.stringify(b.rev))
    return `status=200 unchanged=true rev=${b.rev} since=${since}`
  })

  await runCheck('health', async () => {
    const { call, b } = await getOk(`${API}/health?profile=${PROFILE}`)
    assert(b.ok === true, call, PROFILE, 'ok=true', JSON.stringify(b.ok))
    assert(b.plugin === 'swarm-board', call, PROFILE, 'plugin="swarm-board"', JSON.stringify(b.plugin))
    assert(typeof b.db?.active_swarms === 'number' && b.db.active_swarms >= 1, call, PROFILE, 'db.active_swarms>=1', JSON.stringify(b.db?.active_swarms))
    assert(b.unconfirmed_runs === 1, call, PROFILE, 'unconfirmed_runs=1', JSON.stringify(b.unconfirmed_runs))
    return `status=200 active_swarms=${b.db.active_swarms} unconfirmed_runs=${b.unconfirmed_runs}`
  })

  let listRev = null, detailRev = null, oldHead = null, newDetailRev = null, newSeq = null

  await runCheck('list_initial', async () => {
    const { call, b } = await getOk(`${API}/swarms?profile=${PROFILE}`)
    const ids = assertListBody(call, b)
    listRev = b.rev
    return `status=200 rev=${b.rev} swarms=${ids.length}`
  })

  await runCheck('detail_initial', async () => {
    const { call, b } = await getOk(`${API}/swarms/${ALPHA_ID}?profile=${PROFILE}`)
    assert(b.unchanged === false, call, PROFILE, 'unchanged=false', JSON.stringify(b.unchanged))
    assert(b.mode === 'full', call, PROFILE, 'mode="full"', JSON.stringify(b.mode))
    assert(b.id === ALPHA_ID, call, PROFILE, `id=${JSON.stringify(ALPHA_ID)}`, JSON.stringify(b.id))
    assert(Number.isInteger(b.rev), call, PROFILE, 'integer rev', JSON.stringify(b.rev))
    assert(b.head_seq === ALPHA_HEAD, call, PROFILE, `head_seq=${ALPHA_HEAD}`, JSON.stringify(b.head_seq))
    detailRev = b.rev
    oldHead = b.head_seq
    return `status=200 mode=${b.mode} rev=${b.rev} head_seq=${b.head_seq}`
  })

  await runCheck('list_unchanged', async () => {
    assert(listRev !== null, 'list_unchanged', PROFILE, 'initial list rev', 'null')
    const { call, b } = await getOk(`${API}/swarms?profile=${PROFILE}&rev=${encodeURIComponent(listRev)}`)
    assert(b.unchanged === true, call, PROFILE, 'unchanged=true', JSON.stringify(b.unchanged))
    assert(b.rev === listRev, call, PROFILE, `rev=${JSON.stringify(listRev)}`, JSON.stringify(b.rev))
    return `status=200 unchanged=true rev=${b.rev}`
  })

  await checkDetailUnchanged('detail_unchanged', detailRev, oldHead)

  const post = appendAlphaPost(oldHead ?? ALPHA_HEAD)

  await runCheck('list_changed', async () => {
    assert(listRev !== null, 'list_changed', PROFILE, 'initial list rev', 'null')
    const { call, b } = await getOk(`${API}/swarms?profile=${PROFILE}&rev=${encodeURIComponent(listRev)}`)
    assertListBody(call, b, listRev)
    return `status=200 unchanged=false rev=${listRev}->${b.rev}`
  })

  await runCheck('detail_delta', async () => {
    assert(detailRev !== null && oldHead !== null, 'detail_delta', PROFILE, 'initial detail rev/head_seq', `${detailRev}/${oldHead}`)
    const { call, b } = await getOk(`${API}/swarms/${ALPHA_ID}?profile=${PROFILE}&rev=${detailRev}&since=${oldHead}`)
    assert(b.unchanged === false, call, PROFILE, 'unchanged=false', JSON.stringify(b.unchanged))
    assert(b.mode === 'delta', call, PROFILE, 'mode="delta"', JSON.stringify(b.mode))
    assert(b.head_seq === post.seq, call, PROFILE, `head_seq=${post.seq}`, JSON.stringify(b.head_seq))
    assert(Number.isInteger(b.rev) && b.rev !== detailRev && b.rev === post.rev, call, PROFILE, `rev=${post.rev} (!== ${detailRev})`, JSON.stringify(b.rev))
    const expSeqs = Array.from({ length: post.seq - oldHead }, (_, i) => oldHead + 1 + i)
    const msgs = Array.isArray(b.messages) ? b.messages : null
    const gotSeqs = msgs ? msgs.map((m) => m?.seq) : null
    assert(msgs !== null && gotSeqs.length === expSeqs.length && gotSeqs.every((s, i) => s === expSeqs[i]), call, PROFILE, `message seqs=${JSON.stringify(expSeqs)}`, JSON.stringify(gotSeqs))
    const added = msgs[msgs.length - 1]
    assert(added?.seq === post.seq && added?.author === post.author && added?.text === post.text, call, PROFILE, `post seq=${post.seq} author=${JSON.stringify(post.author)} text=${JSON.stringify(post.text)}`, JSON.stringify({ seq: added?.seq, author: added?.author, text: added?.text }))
    newDetailRev = b.rev
    newSeq = b.head_seq
    return `status=200 mode=delta rev=${detailRev}->${b.rev} seqs=${JSON.stringify(gotSeqs)}`
  })

  await checkDetailUnchanged('detail_unchanged_after_delta', newDetailRev, newSeq)

  const bad = Object.entries(errors).filter(([, list]) => list.length > 0)
  const zeroDetail = bad.length === 0
    ? 'all 5 error lists empty'
    : `browser positive phase (profile=${PROFILE}): expected 0 errors across 5 lists, got ${bad.map(([k, list]) => `${k}=${list.length} (${JSON.stringify(list[0])})`).join('; ')}`
  checks.zero_errors = { pass: bad.length === 0, detail: zeroDetail }
  console[bad.length === 0 ? 'log' : 'error'](`${bad.length === 0 ? 'ok   ' : 'FAIL '} zero_errors: ${zeroDetail}`)
} finally {
  if (ctx) await ctx.close()
  mergeResult({ checks, errors, contract_path: contractPath, browser_executable: CHROMIUM })
}

process.exit(Object.values(checks).length > 0 && Object.values(checks).every((c) => c.pass) ? 0 : 1)
