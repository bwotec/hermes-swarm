// Swarm Board: the read-only Hermes Desktop pane for a Lead's Swarms.
//
// Plain uncompiled ESM: the Desktop loader rewrites only `@hermes/plugin-sdk` and `react` and
// refuses relative imports, so the whole UI lives in this one file. Every backend call is a GET
// through `ctx.rest`; every timer goes through `ctx.setInterval` / `ctx.setTimeout`, so the host
// clears them on unload. Board text is written by models and is always rendered as React text.
//
// The file is cut into sections, each opened by a `// == <name> ===` banner, so work on one feature
// stays in one region. A section holds its own catalog block (`addMessages`, English and pt-BR side
// by side), its own styles (`addStyles`) and its own views; Shared comes first. Reserved sections are
// empty until their feature lands. Views reach the controller of their registration through
// `useBoard()`.
import * as SDK from '@hermes/plugin-sdk'
import * as React from 'react'

// == Shared =======================================================================================

const h = React.createElement
const { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = React

const PLUGIN_ID = 'swarm-board'
const PANE_ID = `plugin-workspace:${PLUGIN_ID}` // the pane id sdk/open-workspace.ts registers
const LEAD_NAME = 'coordinator' // the Lead's own Member slot (COORDINATOR_NAME in swarm_board/core/models.py)
const NOTICE_MS = 5000
const VISIBLE_MS = 1500
const HIDDEN_MS = 10000
const MAX_DELTA_PAGES = 20
const EARLIER_LIMIT = 100
const NEAR_BOTTOM_PX = 24 // within this distance of the end, the Board counts as "at the latest post"
const LATEST_THRESHOLD_PX = 80 // show the floating Latest button only when the end is further away than this
const MAX_EARLIER_PAGES = 50
const TRANSCRIPT_LIMIT = 100 // rows per session.transcript page (the gateway allows 1..500)
const MAX_TRANSCRIPT_PAGES = 20 // pages read back to back in one poll
const TRANSCRIPT_MS = 3000 // tail of a running worker; host.request should not be polled faster

// Host theme variables only, from the `--ui-*` family Hermes defines in styles.css `@layer base :root`
// (not `@theme inline`, whose variables exist at runtime only when the app happens to use them).
// Small text stays on --ui-text-primary / --ui-text-secondary: --ui-text-tertiary is under 4.5:1.
const RADIUS = 'calc(var(--radius-scalar) * 0.625rem)'
const RADIUS_SM = 'calc(var(--radius-scalar) * 0.5rem)'
// The host's own attention ink: the redesign's token, else the classic warning ink
// (the same fallback chain as `--color-ds-warning` in apps/desktop/src/app/redesign/tokens/tailwind.css).
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
// Shared portal tokens (redesign tokens with Classic `--ui-*` fallbacks). Quiet text uses the redesign's
// 72% nav ink, else Classic's secondary ink (the redesign's 60% inks measure 4.29:1 on the live light pane).
const QUIET_INK = 'var(--portal-nav-ink, var(--ui-text-secondary))'
const CARD_BG = 'var(--portal-surface-card, var(--ui-bg-card))'
const CONTROL_BG = 'var(--portal-surface-control, var(--ui-bg-tertiary))'
const STAGE_BG = 'var(--portal-surface-stage, var(--ui-bg-chrome))'
const DIVIDER = 'var(--portal-stroke-divider, var(--ui-stroke-secondary))'
const CONTROL_STROKE = 'var(--portal-stroke-control, var(--ui-stroke-primary))'
const CARD_RADIUS = 'var(--portal-radius-tile, calc(var(--radius-scalar) * 0.75rem))'
const CHIP_RADIUS = 'var(--portal-radius-chip, calc(var(--radius-scalar) * 0.375rem))'
const CONTROL_RADIUS = 'var(--portal-radius-control, calc(var(--radius-scalar) * 0.25rem))'
/** The loudest status style: a solid attention fill with the page surface as ink. */
const LOUD = {
  display: 'inline-block',
  background: ATTENTION,
  color: 'var(--ui-bg-chrome)',
  fontWeight: 600,
  borderRadius: RADIUS_SM,
  padding: '0 0.375rem',
}
/** A region that scrolls by itself inside the fixed pane. */
const SCROLL = { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.5rem' }

// -- catalog and styles: each section adds its own block ---------------------------------------

export const MESSAGES = { en: {}, 'pt-BR': {} }
/** Merge one section's catalog block into MESSAGES; a key belongs to exactly one block. */
function addMessages(block) {
  for (const language of Object.keys(MESSAGES)) Object.assign(MESSAGES[language], block[language])
}

/** The pane's styles, by name; each section adds its own. */
const S = {}
const addStyles = (block) => Object.assign(S, block)

addStyles({
  view: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', gap: '0.5rem' },
  scroll: SCROLL,
  stack: { display: 'flex', flexDirection: 'column', gap: '0.5rem' },
  row: { display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' },
  rowTitle: { fontWeight: 600, overflowWrap: 'anywhere' },
  muted: { color: 'var(--ui-text-secondary)' },
  urgent: { color: 'var(--ui-red)', fontWeight: 600 },
  loud: LOUD,
  postText: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  link: {
    font: 'inherit',
    color: 'var(--ui-accent)',
    background: 'none',
    border: 'none',
    padding: 0,
    cursor: 'pointer',
    textDecoration: 'underline',
  },
  notice: {
    border: '1px solid var(--ui-stroke-primary)',
    borderRadius: RADIUS,
    background: 'var(--ui-bg-tertiary)',
    color: 'var(--ui-text-primary)',
    padding: '0.375rem 0.5rem',
  },
})

addMessages({
  en: {
    'list.loading': 'Checking for Swarms…',
    'state.active': 'Active',
    'state.closed': 'Closed',
    'state.abandoned': 'Abandoned',
    'notice.inComposer': 'Added to the composer. Nothing was sent.',
    'notice.copied': 'Copied to the clipboard. Open a chat and paste it.',
    'notice.copyFailed': 'Could not reach the composer or the clipboard.',
    'notice.closeCopied': 'Copied the close command. Run it in a terminal: it shows a preview and changes nothing.',
    'status.working': 'Working',
    'status.lead_ended': 'Lead ended',
    'status.review': 'In review',
    'status.needs_attention': 'Needs attention',
    'status.done': 'Done',
    'status.idle': 'Stopped',
    'status.queued': 'Not started',
    'status.reported_done': 'Reported done · Run still open',
    'status.standing_by_after_run': 'Standing by after a Run',
    'role.coordinator': 'Coordinator',
    'role.worker': 'Worker',
    'role.verifier': 'Verifier',
    'role.scout': 'Scout',
    'run.planned': 'planned',
    'run.starting': 'starting',
    'run.running': 'running',
    'run.stopped': 'stopped',
    'run.killed': 'retired',
    'run.unknown': 'unknown',
    'member.tip': 'Rule: {rule} · Run: {run}',
    'rule.swarm_closed': 'The Swarm is no longer active',
    'rule.member_killed': 'Retired from the Board; retiring does not stop a running subagent',
    'rule.latest_post_done': 'The latest post reports completion',
    'rule.checkpoint_awaiting_review': 'The Member stopped and its latest post is a [checkpoint]',
    'rule.run_unconfirmed': 'The Run is open but has no recent post',
    'rule.run_active': 'The Member is marked as running',
    'rule.ended_with_unread': 'The last Run ended with unread mentions',
    'rule.stopped_with_unread_mentions': 'The Member is stopped and has unread mentions',
    'rule.unanswered_question': 'No one has mentioned the Member since the question',
    'rule.run_ended': 'The last Run stopped and the latest post is not a [done] report',
    'rule.not_dispatched': 'The latest task was not dispatched',
    'rule.awaiting_start': 'Waiting for the Member to start',
    'error.not_found': 'This Swarm was not found in the active profile.',
    'error.bad_request': 'The Swarm Board backend rejected the request.',
    'error.method_not_allowed': 'The Swarm Board backend is read-only.',
    'error.db_unavailable': 'The Swarm database is busy or unavailable. Retrying.',
    'error.generic': 'Could not reach the Swarm Board backend. Retrying.',
    'error.refused': 'The Swarm Board backend refused access for the active profile. Retrying.',
  },
  'pt-BR': {
    'list.loading': 'Procurando Swarms…',
    'state.active': 'Ativo',
    'state.closed': 'Encerrado',
    'state.abandoned': 'Abandonado',
    'notice.inComposer': 'Adicionado ao composer. Nada foi enviado.',
    'notice.copied': 'Copiado para a área de transferência. Abra um chat e cole.',
    'notice.copyFailed': 'Não foi possível acessar o composer nem a área de transferência.',
    'notice.closeCopied': 'Comando copiado. Rode-o em um terminal: ele mostra uma prévia e não muda nada.',
    'status.working': 'Trabalhando',
    'status.lead_ended': 'Lead terminou',
    'status.review': 'Em revisão',
    'status.needs_attention': 'Precisa de atenção',
    'status.done': 'Concluído',
    'status.idle': 'Parado',
    'status.queued': 'Não iniciado',
    'status.reported_done': 'Conclusão informada · Run ainda aberto',
    'status.standing_by_after_run': 'Em espera após um Run',
    'role.coordinator': 'Coordenador',
    'role.worker': 'Executor',
    'role.verifier': 'Verificador',
    'role.scout': 'Explorador',
    'run.planned': 'planejado',
    'run.starting': 'iniciando',
    'run.running': 'em execução',
    'run.stopped': 'parado',
    'run.killed': 'retirado',
    'run.unknown': 'desconhecido',
    'member.tip': 'Regra: {rule} · Execução: {run}',
    'rule.swarm_closed': 'O Swarm não está mais ativo',
    'rule.member_killed': 'Retirado do Board; retirar não encerra um subagente em execução',
    'rule.latest_post_done': 'A última publicação informa que o trabalho foi concluído',
    'rule.checkpoint_awaiting_review': 'O Membro parou e a publicação mais recente dele é um [checkpoint]',
    'rule.run_unconfirmed': 'A execução está aberta, mas não há publicação recente',
    'rule.run_active': 'O Membro consta como em execução',
    'rule.ended_with_unread': 'A última execução terminou com menções não lidas',
    'rule.stopped_with_unread_mentions': 'O Membro está parado e tem menções não lidas',
    'rule.unanswered_question': 'Ninguém mencionou o Membro desde a pergunta',
    'rule.run_ended': 'A última execução parou e a publicação mais recente não é um relatório [done]',
    'rule.not_dispatched': 'A tarefa mais recente não foi enviada',
    'rule.awaiting_start': 'Aguardando o início do trabalho do Membro',
    'error.not_found': 'Este Swarm não foi encontrado no perfil ativo.',
    'error.bad_request': 'O backend do Swarm Board recusou o pedido.',
    'error.method_not_allowed': 'O backend do Swarm Board é somente leitura.',
    'error.db_unavailable': 'O banco do Swarm está ocupado ou indisponível. Tentando de novo.',
    'error.generic': 'Não foi possível acessar o backend do Swarm Board. Tentando de novo.',
    'error.refused': 'O backend do Swarm Board recusou o acesso do perfil ativo. Tentando de novo.',
  },
})

// -- i18n -------------------------------------------------------------------------------------

/** `key` in `language`, else English, else the key itself; `{name}` placeholders come from `vars`. */
const lookup = (language, key) => MESSAGES[language]?.[key] ?? MESSAGES.en[key]

/** `vars.n === 1` picks the `<key>.one` singular when a catalog has it; 0 and every other n keep `<key>`. */
export function translate(language, key, vars) {
  const template = (vars?.n === 1 ? lookup(language, `${key}.one`) : undefined) ?? lookup(language, key) ?? key
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole))
}

const PORTUGUESE_NAMES = new Set(['portuguese', 'português', 'portugues', 'brazilian', 'brasileiro'])
const isPortuguese = (value) => {
  const tag = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return tag.startsWith('pt') || PORTUGUESE_NAMES.has(tag)
}

/** The plugin's `language` setting (`auto` | `en` | `pt-BR`) resolved against the Desktop locale and Hermes language. */
export function resolveLanguage(setting, hostLocale, hermesLanguage) {
  if (setting === 'en' || setting === 'pt-BR') return setting
  return isPortuguese(hostLocale) || isPortuguese(hermesLanguage) ? 'pt-BR' : 'en'
}

// -- store ------------------------------------------------------------------------------------

export function createStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    get: () => state,
    set(patch) {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
      for (const fn of [...listeners]) fn()
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

const enc = encodeURIComponent
/** The pane is open, in front of its zone and the window is not hidden. */
export const paneOnScreen = (s) => s.paneOpen && s.paneShown && !s.docHidden
export const isActive = (summary) => summary.state === 'active'
const lastSeqOf = (messages, fallback) => (messages?.length ? messages[messages.length - 1].seq : fallback)

export function fullDetail(id, res) {
  return {
    id,
    rev: res.rev,
    headSeq: res.head_seq,
    lastSeq: lastSeqOf(res.messages, res.head_seq),
    swarm: res.swarm,
    plan: res.plan ?? {},
    overview: res.overview,
    stall: res.stall,
    stallEpisode: res.stall_episode ?? null,
    leadEnded: res.lead_ended ?? null,
    members: res.members ?? [],
    runs: res.runs ?? [],
    messages: res.messages ?? [],
    olderAvailable: Boolean(res.has_more),
  }
}

export function deltaDetail(prev, res) {
  const fresh = (res.messages ?? []).filter((m) => m.seq > prev.lastSeq)
  return {
    ...prev,
    rev: res.rev,
    headSeq: res.head_seq,
    lastSeq: lastSeqOf(fresh, prev.lastSeq),
    swarm: res.swarm,
    plan: res.plan ?? {},
    overview: res.overview,
    stall: res.stall,
    stallEpisode: res.stall_episode ?? null,
    leadEnded: res.lead_ended ?? null,
    members: res.members ?? [],
    runs: res.runs ?? [],
    messages: fresh.length ? [...prev.messages, ...fresh] : prev.messages,
  }
}

/** Structural value equality for JSON-shaped poll snapshots (`overview`, `stall`). */
function sameData(a, b) {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => sameData(v, b[i]))
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((k) => Object.hasOwn(b, k) && sameData(a[k], b[k]))
}

/** Thrown for an answer that arrived after a profile or connection switch; it is never shown. */
const STALE = Symbol('stale answer')

const ERROR_CODES = ['not_found', 'bad_request', 'method_not_allowed', 'db_unavailable']

/** The backend's `{"detail": {"code"}}`, whether the host hands it over parsed, as a string, or in the message. */
export function errorKey(error) {
  let body = error?.body
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body)
    } catch {
      body = null
    }
  }
  const code = body?.detail?.code ?? /"code"\s*:\s*"(\w+)"/.exec(String(error?.message ?? ''))?.[1]
  return ERROR_CODES.includes(code) ? `error.${code}` : 'error.generic'
}

const REFUSALS = ['not_found', 'profile_mismatch', 'invalid_params']

/** A gateway JSON-RPC 4001 refusal (JsonRpcGatewayError: `code`, `data.reason`) as the reason we have
 *  words for, any other 4001 reason as `invalid_params` (the "refused the request" text); null otherwise. */
function refusalOf(error) {
  if (error?.code !== 4001) return null
  const reason = error?.data?.reason ?? error?.message
  return REFUSALS.includes(reason) ? reason : 'invalid_params'
}

const TRANSIENT_NAMES = ['BrowserNetworkError', 'BrowserTimeoutError', 'TimeoutError']
const TRANSIENT_MESSAGE =
  /\b(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b|sock[e]t hang up|network request failed|timed out/i

/** HTTP status code (100-599) from numeric status fields or an Electron IPC message prefix. */
function httpStatusOf(error) {
  for (const candidate of [error?.status, error?.statusCode]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
      return candidate
    }
  }
  const match = /(?:^|Error: )([1-5]\d\d)\b/.exec(String(error?.message ?? ''))
  return match ? Number(match[1]) : null
}

/** Classify a backend read failure: only transient outages keep the last good view on screen. */
export function failureKind(error) {
  const status = httpStatusOf(error)
  if (status !== null) {
    if ((status >= 500 && status <= 599) || status === 408) return 'transient'
    if (status === 401 || status === 403 || status === 404) return 'refused'
    return 'unknown'
  }
  const key = errorKey(error)
  if (key === 'error.db_unavailable') return 'transient'
  if (key === 'error.not_found') return 'refused'
  const msg = String(error?.message ?? '')
  if (TRANSIENT_NAMES.includes(error?.name)) return 'transient'
  if (error?.name === 'TypeError' && /fetch/i.test(msg)) return 'transient'
  if (TRANSIENT_MESSAGE.test(msg)) return 'transient'
  return 'unknown'
}

/** `t('<prefix>.<value>')`, or the raw value when the catalog has no word for it. */
export function labelOf(t, prefix, value) {
  const key = `${prefix}.${value}`
  const text = t(key)
  return text === key ? String(value ?? '') : text
}

export function formatTime(seconds, language) {
  if (typeof seconds !== 'number') return ''
  const date = new Date(seconds * 1000)
  if (Number.isNaN(date.getTime())) return ''
  try {
    const cache = (formatTime.cache ??= new Map())
    const key = language ?? ''
    let fmt = cache.get(key)
    if (!fmt) {
      fmt = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' })
      cache.set(key, fmt)
    }
    return fmt.format(date)
  } catch {
    return date.toISOString()
  }
}

const PREVIEW_CHARS = 120
const PREVIEW_LEADING_MENTION_RE =
  /^@[A-Za-z0-9][A-Za-z0-9_-]{0,23}(?![A-Za-z0-9_-]|\.[A-Za-z0-9])(?:[,:;]+|…|\.\.\.)?(?:\s+|$)/
const PREVIEW_LEADING_MARKER_RE = /^\[(?:done|checkpoint)\][,:;]*(?:\s+|$)/i
const PREVIEW_LEADING_SEP_RE = /^[—–]\s+/
const PREVIEW_LEADING_MD_RE = /^(?:#{1,6}|[-*])\s+/
const PREVIEW_LEADING_SEQ_RE = /^(#[1-9][0-9]{0,8})(?![\p{L}\p{N}_-])([,:;]?)(?:\s+|$)/u

/** The head of a post for a one-glance preview, cut with an ellipsis. */
export function preview(text) {
  const source = String(text ?? '')
  const chars = Array.from(source)
  return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join('').trimEnd()}…` : source
}

/** Find maximal backtick runs and non-overlapping closed code-span pairs in O(N). */
function scanCodeSpans(str) {
  const runs = []
  for (const m of str.matchAll(/`+/g)) runs.push({ start: m.index, len: m[0].length })
  const nextSame = new Int32Array(runs.length).fill(-1)
  const seen = new Map()
  for (let r = runs.length - 1; r >= 0; r -= 1) {
    if (seen.has(runs[r].len)) nextSame[r] = seen.get(runs[r].len)
    seen.set(runs[r].len, r)
  }
  const pairs = []
  for (let r = 0; r < runs.length; ) {
    const close = nextSame[r]
    if (close !== -1) {
      pairs.push([r, close])
      r = close + 1
    } else r += 1
  }
  return { runs, pairs }
}

/** Segment text into O(N) `{ kind: 'text' | 'code', value }` pieces with backticks removed. */
function segmentCodeSpans(str) {
  if (!str.includes('`')) return str ? [{ kind: 'text', value: str }] : []
  const { runs, pairs } = scanCodeSpans(str)
  const segs = []
  const pushText = (value) => {
    if (!value) return
    const prev = segs[segs.length - 1]
    if (prev?.kind === 'text') prev.value += value
    else segs.push({ kind: 'text', value })
  }
  let pos = 0
  let p = 0
  for (let r = 0; r < runs.length; ) {
    const run = runs[r]
    pushText(str.slice(pos, run.start))
    if (p < pairs.length && pairs[p][0] === r) {
      const close = runs[pairs[p][1]]
      segs.push({ kind: 'code', value: str.slice(run.start + run.len, close.start) })
      pos = close.start + close.len
      r = pairs[p++][1] + 1
    } else if (p === pairs.length) {
      const tail = str.slice(run.start + run.len)
      if (tail) segs.push({ kind: 'code', value: tail })
      pos = str.length
      break
    } else {
      pos = run.start + run.len
      r += 1
    }
  }
  pushText(str.slice(pos))
  return segs
}

/** Strip leading noise and backtick delimiters from one-line previews. */
export function cleanPreview(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return ''
  let rest = trimmed
  const keptSeqs = []
  let strippedLead = false
  for (;;) {
    rest = rest.trimStart()
    let m
    if ((m = PREVIEW_LEADING_MENTION_RE.exec(rest)) || (m = PREVIEW_LEADING_MARKER_RE.exec(rest))) {
      rest = rest.slice(m[0].length)
      strippedLead = true
    } else if ((strippedLead && (m = PREVIEW_LEADING_SEP_RE.exec(rest))) || (m = PREVIEW_LEADING_MD_RE.exec(rest))) {
      rest = rest.slice(m[0].length)
    } else if ((m = PREVIEW_LEADING_SEQ_RE.exec(rest))) {
      keptSeqs.push({ seq: m[1], punct: m[2] })
      rest = rest.slice(m[0].length)
    } else break
  }

  const seqPrefix = keptSeqs
    .map((item, idx) => (!rest && idx === keptSeqs.length - 1 ? item.seq : `${item.seq}${item.punct}`))
    .join(' ')
  const segs = segmentCodeSpans(rest)
  if (seqPrefix) {
    const prefixText = segs.length ? `${seqPrefix} ` : seqPrefix
    if (segs[0]?.kind === 'text') segs[0].value = prefixText + segs[0].value
    else segs.unshift({ kind: 'text', value: prefixText })
  }

  for (const seg of segs) {
    if (seg.kind === 'text') seg.value = seg.value.replace(/\s+/g, ' ')
  }

  if (segs[0]?.kind === 'text') segs[0].value = segs[0].value.trimStart()
  if (segs[segs.length - 1]?.kind === 'text') segs[segs.length - 1].value = segs[segs.length - 1].value.trimEnd()
  return segs.some((s) => /\S/.test(s.value)) ? segs.map((s) => s.value).join('') : trimmed
}

/** Resolve one-line preview text (cleaned before clipping) and verbatim raw hover text for an overview row. */
function resolvePreview(row, messages) {
  const rawFact = typeof row?.last_post_preview === 'string' ? row.last_post_preview : ''
  const factLen = Array.from(rawFact).length
  const hasFact = rawFact.trim().length > 0
  const seq = row?.last_post_seq
  const post = (!hasFact || factLen === PREVIEW_CHARS) && seq && Array.isArray(messages) ? messages.find((m) => m.seq === seq) : null

  if (hasFact && factLen === PREVIEW_CHARS) {
    if (post) {
      const rawPost = String(post.text ?? '')
      const cleaned = cleanPreview(rawPost)
      return cleaned ? { text: preview(cleaned), raw: rawPost || rawFact } : null
    }
    // An unloaded stored prefix of exactly PREVIEW_CHARS (120) is shown as cut:
    // the engine stores only the 120-character prefix and no original length,
    // so an unloaded exact-120 post cannot be distinguished from a longer one.
    const cleaned = cleanPreview(rawFact)
    return cleaned ? { text: cleaned.endsWith('…') ? cleaned : `${cleaned}…`, raw: rawFact } : null
  }
  if (hasFact) {
    const cleaned = cleanPreview(rawFact)
    return cleaned ? { text: factLen > PREVIEW_CHARS ? preview(cleaned) : cleaned, raw: rawFact } : null
  }
  if (post) {
    const rawPost = String(post.text ?? '')
    const cleaned = rawPost.trim() ? cleanPreview(rawPost) : ''
    return cleaned ? { text: preview(cleaned), raw: rawPost } : null
  }
  return null
}

const isLeadMember = (entry) => entry?.name === LEAD_NAME || entry?.role === 'coordinator'

/** The detail's Overview rows as the pane shows them: once Hermes recorded the Lead session's end
 *  (`lead_ended`), the Lead's row reads `lead_ended` instead of its stored running state. A label only:
 *  the Plan models take the stored rows, so a Lead-owned task keeps its completion. */
const shownOverviewRows = (detail) => {
  const rows = detail.overview?.members ?? []
  return detail.leadEnded === true ? rows.map((row) => (isLeadMember(row) ? { ...row, status: 'lead_ended' } : row)) : rows
}

function isKilledMember(member, status = null) {
  return (
    member?.killed_at != null ||
    member?.run_state === 'killed' ||
    status?.killed_at != null ||
    status?.run_state === 'killed' ||
    status?.rule === 'member_killed' ||
    status?.replay_state === 'retired'
  )
}

/** Whether an Overview or Replay row records an authored Board post, independent of cleaned preview text. */
function hasAuthoredPost(row) {
  if (typeof row?.last_post_seq === 'number' && Number.isInteger(row.last_post_seq) && row.last_post_seq > 0) {
    return true
  }
  return typeof row?.last_post_preview === 'string' && row.last_post_preview.trim().length > 0
}

/** Shared Member presentation (pose, completion mark, localized wording, semantic tone, verified-Done flag). */
export function resolveMemberState(member, status, t, options = {}) {
  const { fallbackCode = 'queued', waitingKey = 'members.waitingOn', keepLegacyRetiredWord = false } = options
  const killed = isKilledMember(member, status)
  const isLead = isLeadMember(member) || isLeadMember(status)
  const replayState = status?.replay_state ?? null
  const code = status?.status ?? fallbackCode
  const runState = member?.run_state ?? status?.run_state ?? null
  const isDone = replayState ? replayState === 'done' : code === 'done'
  const reportedDoneOpen = !killed && !isLead && isDone && runState === 'running'
  const parkedAfterRun =
    !killed &&
    !isLead &&
    !replayState &&
    code === 'idle' &&
    runState === 'stopped' &&
    status?.rule !== 'not_dispatched' &&
    status?.rule !== 'awaiting_start'
  const verifiedDone = !killed && isDone && !reportedDoneOpen
  const waiting = !killed && !replayState && Array.isArray(status?.waiting_on) ? status.waiting_on.filter(Boolean) : []

  let text
  let dataStatus
  let tone
  if (replayState) {
    text =
      replayState === 'retired'
        ? t('members.retired')
        : reportedDoneOpen
          ? t('status.reported_done')
          : labelOf(t, 'colony.state', replayState)
    dataStatus = replayState === 'retired' ? 'retired' : code
    tone = replayState === 'working' ? 'working' : 'quiet'
  } else if (killed) {
    text = keepLegacyRetiredWord ? labelOf(t, 'status', code) : t('members.retired')
    dataStatus = 'retired'
    tone = 'quiet'
  } else if (waiting.length > 0 && waitingKey) {
    text = t(waitingKey, { names: waiting.map((n) => `@${n}`).join(', ') })
    dataStatus = status?.status ?? 'needs_attention'
    tone = 'attention'
  } else if (reportedDoneOpen) {
    text = t('status.reported_done')
    dataStatus = code
    tone = 'quiet'
  } else if (parkedAfterRun) {
    text = t('status.standing_by_after_run')
    dataStatus = code
    tone = 'quiet'
  } else {
    text = labelOf(t, 'status', code)
    dataStatus = code
    tone = code === 'working' ? 'working' : code === 'needs_attention' || code === 'review' ? 'attention' : 'quiet'
  }

  const markTone = antMarkTone(member, status, options)
  return {
    pose: antPose(member, status, options),
    doneMark: markTone === 'done',
    markTone,
    killed,
    isLead,
    code,
    reportedDoneOpen,
    parkedAfterRun,
    verifiedDone,
    waiting,
    text,
    dataStatus,
    tone,
  }
}

/** `Closed` / `Encerrado` for a live, non-retired, idle Lead on a `closed` Swarm; `null` otherwise. */
export function closedLeadLabel(member, row, swarmState, t) {
  if (swarmState !== 'closed') return null
  if (!(isLeadMember(member) || isLeadMember(row))) return null
  if (isKilledMember(member, row)) return null
  if (row?.replay_state || row?.status !== 'idle') return null
  return labelOf(t, 'state', 'closed')
}

// -- controller -------------------------------------------------------------------------------

function createSwarmBoard(ctx) {
  const rawStore = createStore({
    language: 'auto',
    hostLocale: 'en',
    hermesLanguage: null,
    models: null,
    listRev: null,
    swarms: [],
    listOpenedAt: 0,
    listSettledSeq: 0,
    paneOpen: false,
    selectedId: null,
    detail: null,
    history: null,
    tab: 'overview',
    notice: null,
    draftStatus: null,
    raw: null,
    focusMember: null,
    boardScope: null,
    jump: null,
    boardVisit: initialBoardVisit(null),
    listError: null,
    lastReadAt: null,
    paneShown: true,
    docHidden: false,
    transcript: null, // the open Worker Transcript Viewer, see openTranscript
    failedPolls: 0, // polls failed in a row; the header says Reconnecting from RECONNECTING_AFTER on
    emptyScene: pickEmptyScene(), // empty-state scene picked once per plugin load; never stored or reset
    ackVersion: 0, // bumped when the viewer acknowledges a Stall episode or undoes it, to re-render
  })
  const store = {
    ...rawStore,
    set(patch) {
      rawStore.set((s) => {
        const next = typeof patch === 'function' ? patch(s) : patch
        if (!next || !('focusSeq' in next)) return next
        const { focusSeq: _focusSeq, ...rest } = next
        const targetId = 'selectedId' in rest ? rest.selectedId : s.selectedId
        return {
          ...rest,
          boardVisit: reduceBoardVisit(rest.boardVisit ?? s.boardVisit, targetId, { type: 'clearHighlight' }),
        }
      })
    },
  }

  const t = (key, vars) =>
    translate(resolveLanguage(store.get().language, store.get().hostLocale, store.get().hermesLanguage), key, vars)

  // `ctx.rest` follows the host's active profile and connection. Every answer is applied only if
  // it belongs to the scope (generation) that asked for it, so a switch can never paint old data.
  let generation = 0
  let historySelectionEpoch = 0
  let disposed = false
  let jumpTokenSeq = 0
  let jumpActive = null
  const pageInFlight = new Map()
  function resetHistoryScope() {
    historySelectionEpoch += 1
    jumpActive = null
    pageInFlight.clear()
  }
  const rest = async (requestPath) => {
    const asked = generation
    const res = await ctx.rest(requestPath)
    if (asked !== generation || disposed) throw STALE
    return res
  }

  async function loadHealth() {
    const health = await rest('/health')
    const str = (v) => (typeof v === 'string' ? v : null)
    const bool = (v) => (typeof v === 'boolean' ? v : null)
    const rawValues = health?.member_models_values
    const proto = rawValues && typeof rawValues === 'object' ? Object.getPrototypeOf(rawValues) : null
    const values =
      rawValues && typeof rawValues === 'object' && !Array.isArray(rawValues) && (proto === Object.prototype || proto === null)
        ? rawValues
        : null
    store.set({
      language: health?.config?.language ?? 'auto',
      hermesLanguage: health?.config?.hermes_language ?? null,
      models: {
        mode: str(health?.config?.member_models),
        effectiveMode: str(health?.member_models_effective),
        available: bool(health?.member_models_available),
        reason: str(health?.member_models_reason),
        message: str(health?.member_models_message),
        values,
        defaultRoute: str(health?.default_route),
        modelRoutes: bool(health?.model_routes),
      },
    })
  }

  let revalidate = false
  let lastGoodAt = null
  let listReadSeq = 0
  function setVisibility(patch) {
    let needRefresh = false
    let clearedDraft = false
    store.set((s) => {
      const next = { ...s, ...patch }
      const revealed = !paneOnScreen(s) && paneOnScreen(next)
      const opening = revealed || (!s.paneOpen && next.paneOpen)
      if (revealed && !s.swarms.length) needRefresh = true
      if (opening) {
        if (!s.swarms.length) clearedDraft = true
        return {
          ...patch,
          listOpenedAt: listReadSeq,
          ...(!s.swarms.length ? { listError: null, ...(s.draftStatus !== null ? { draftStatus: null } : {}) } : {}),
        }
      }
      return patch
    })
    if (clearedDraft) cancelDraftTimer()
    return needRefresh
  }
  async function pollList(readSeq) {
    const { listRev } = store.get()
    const res = await rest(listRev ? `/swarms?rev=${enc(listRev)}` : '/swarms')
    if (res.unchanged) {
      const s = store.get()
      if (s.listSettledSeq <= s.listOpenedAt || s.listError !== null) {
        store.set((cur) => ({
          listSettledSeq: Math.max(cur.listSettledSeq, readSeq),
          listError: null,
        }))
      }
      return
    }
    const swarms = res.swarms ?? []
    const cur = store.get()
    // A selected Swarm the fresh list no longer holds is re-validated at once, not trusted.
    if (cur.selectedId && !swarms.some((s) => s.id === cur.selectedId)) revalidate = true
    if (cur.swarms.length > 0 && !swarms.length && paneOnScreen(cur) && readSeq <= cur.listOpenedAt) again = true
    const dropDraft = swarms.some(isActive) || !cur.swarms.length !== !swarms.length
    if (dropDraft) cancelDraftTimer()
    store.set((s) => ({
      listRev: res.rev,
      swarms,
      listSettledSeq: Math.max(s.listSettledSeq, readSeq),
      listError: null,
      ...(dropDraft && s.draftStatus !== null ? { draftStatus: null } : {}),
    }))
  }

  /** Replace the selected Swarm's detail (and sync `history` when messages or coverage changed). */
  function setDetail(id, update, syncHistory = true) {
    store.set((s) => {
      if (s.selectedId !== id) return {}
      const prev = s.detail?.id === id ? s.detail : null
      const next = update(prev)
      if (next === prev) return {}
      if (!next || next.error || !syncHistory) return { detail: next }
      const needHistory =
        s.history?.id !== id || !prev || next.messages !== prev.messages || next.olderAvailable !== prev.olderAvailable
      return needHistory ? { detail: next, history: mergeDetailIntoHistory(s.history, next) } : { detail: next }
    })
  }

  /** Map a non-transient backend error to its catalog key (`isList` treats 404 as generic). */
  function refusalErrorKey(error, isList = false) {
    const status = httpStatusOf(error)
    if (status === 401 || status === 403) return 'error.refused'
    if (status === 404) return isList ? 'error.generic' : 'error.not_found'
    const key = errorKey(error)
    return isList && key === 'error.not_found' ? 'error.generic' : key
  }

  /** State update that clears a selected Swarm to an error, ending any jump, held visit, or full-history load. */
  function failDetailPatch(s, id, key) {
    if (!id || s.selectedId !== id) return {}
    const prev = s.detail?.id === id ? s.detail : null
    return {
      detail: { id, error: key, hadDetail: Boolean(prev && (!prev.error || prev.hadDetail)) },
      raw: s.raw?.id === id ? null : s.raw,
      jump: null,
      boardVisit: initialBoardVisit(id),
      ...(s.history?.id === id && s.history.loading
        ? { history: { ...s.history, token: null, loading: false, stopped: 'error' } }
        : {}),
    }
  }

  /** The backend refused the selected Swarm: drop everything of it from the pane, keep the notice.
   *  Returns whether the poll counts as failed (a stale answer never does). */
  function failSelected(id, error, key = errorKey(error)) {
    if (error === STALE) return false
    if (store.get().selectedId === id) {
      resetHistoryScope()
      store.set((s) => failDetailPatch(s, id, key))
    }
    return true
  }

  /** Handle a detail poll failure: every failure clears the Swarm; only a transient one counts as a failed poll. */
  function failPoll(id, error) {
    if (error === STALE) return false
    if (failureKind(error) === 'transient') return failSelected(id, error)
    failSelected(id, error, refusalErrorKey(error))
    return false
  }

  /** Each detail read returns true when it ran and failed, so `tick` can count it. */
  async function loadFull(id) {
    try {
      const res = await rest(`/swarms/${enc(id)}`)
      setDetail(id, () => fullDetail(id, res))
    } catch (error) {
      return failPoll(id, error)
    }
    return false
  }

  async function pollDetail() {
    const { selectedId: id, detail, swarms } = store.get()
    if (!id) return
    const current = detail?.id === id ? detail : null
    const summary = swarms.find((s) => s.id === id)
    if (revalidate) {
      revalidate = false
      return loadFull(id)
    }
    if (!current || (current.error && summary)) return loadFull(id)
    if (current.error) return
    // Paused: a Swarm that is no longer active only changes when its rev does.
    if (summary && !isActive(summary) && summary.rev === current.rev) return
    let { rev, lastSeq } = current
    try {
      for (let page = 0; page < MAX_DELTA_PAGES; page += 1) {
        const res = await rest(`/swarms/${enc(id)}?rev=${enc(rev)}&since=${lastSeq}`)
        if (res.unchanged) {
          const cur = store.get()
          const prev = cur.selectedId === id && cur.detail?.id === id ? cur.detail : null
          const leadEnded = res.lead_ended ?? null
          const stallEpisode = res.stall_episode ?? null
          if (
            !prev ||
            (sameData(prev.overview, res.overview) &&
              sameData(prev.stall, res.stall) &&
              prev.leadEnded === leadEnded &&
              prev.stallEpisode === stallEpisode)
          ) {
            return false
          }
          setDetail(id, (p) => p && { ...p, overview: res.overview, stall: res.stall, stallEpisode, leadEnded }, false)
          return false
        }
        if (res.mode !== 'delta') return setDetail(id, () => fullDetail(id, res))
        setDetail(id, (prev) => prev && deltaDetail(prev, res))
        const next = store.get().detail
        if (!res.has_more || !res.messages?.length || next?.id !== id) return
        ;({ rev, lastSeq } = next)
      }
    } catch (error) {
      return failPoll(id, error)
    }
    return false
  }

  let busy = false
  let again = false
  let restartInterval = false
  async function tick() {
    if (disposed) return
    if (busy) {
      again = true
      return
    }
    busy = true
    const scope = generation
    const readSeq = (listReadSeq += 1)
    try {
      await pollList(readSeq)
      // A tick fails when the list poll or the selected Swarm's detail poll failed transiently; a poll
      // that did not run is not a failure, so the count returns to 0 once every poll that ran succeeds.
      const detailFailed = store.get().paneOpen && (await pollDetail())
      if (scope === generation && !disposed) {
        if (detailFailed) {
          store.set((s) => ({ failedPolls: s.failedPolls + 1, lastReadAt: lastGoodAt }))
        } else {
          lastGoodAt = Math.floor(Date.now() / 1000)
          if (store.get().failedPolls || store.get().lastReadAt === null) {
            store.set({ failedPolls: 0, lastReadAt: lastGoodAt, listError: null })
          }
        }
      }
    } catch (error) {
      if (error === STALE || scope !== generation || disposed) {
        // Ignore stale answers from an earlier profile or connection scope.
      } else if (failureKind(error) === 'transient') {
        const key = errorKey(error)
        if (!store.get().swarms.length) cancelDraftTimer()
        store.set((s) => ({
          listSettledSeq: Math.max(s.listSettledSeq, readSeq),
          listError: readSeq >= s.listSettledSeq ? key : s.listError,
          failedPolls: s.failedPolls + 1,
          lastReadAt: lastGoodAt,
          ...(!s.swarms.length && s.draftStatus !== null ? { draftStatus: null } : {}),
        }))
      } else {
        lastGoodAt = null
        const key = refusalErrorKey(error, true)
        if (store.get().selectedId) resetHistoryScope()
        cancelDraftTimer()
        store.set((s) => ({
          swarms: [],
          listRev: null,
          listSettledSeq: Math.max(s.listSettledSeq, readSeq),
          listError: key,
          lastReadAt: null,
          failedPolls: 0,
          ...(s.draftStatus !== null ? { draftStatus: null } : {}),
          ...failDetailPatch(s, s.selectedId, key),
        }))
      }
    } finally {
      busy = false
    }
    if (again) {
      again = false
      return tick()
    } else if (restartInterval) {
      restartInterval = false
      reschedule(true)
    }
  }

  /** The host moved `ctx.rest` to another profile or connection: forget everything of the old one. */
  function resetScope() {
    generation += 1
    resetHistoryScope()
    cancelDraftTimer()
    clearStartClocks()
    revalidate = false
    lastGoodAt = null
    store.set({
      language: 'auto',
      hermesLanguage: null,
      models: null,
      listRev: null,
      swarms: [],
      listOpenedAt: listReadSeq,
      listSettledSeq: 0,
      listError: null,
      lastReadAt: null,
      failedPolls: 0,
      selectedId: null,
      detail: null,
      history: null,
      raw: null,
      focusMember: null,
      boardScope: null,
      jump: null,
      boardVisit: initialBoardVisit(null),
      tab: 'overview',
      notice: null,
      draftStatus: null,
      transcript: null,
    })
    stopTranscriptTimer()
    ctx.setTimeout(() => refresh(), 0)
  }
  const hostState = SDK.host?.state
  /** `host.state.profile`, normalized like the host's normalizeProfileKey ('' is 'default'). */
  const activeProfile = () => String(hostState?.profile?.get?.() ?? '').trim() || 'default'
  /** The [connection, profile] ctx.rest reads this pane from. Desktop 1.0.3+ (the one with
   *  `gatewayProfile`) sends it to the focused chat's owner, each empty half falling back to the
   *  window's connection and gateway profile; older hosts send it by the window's connection and
   *  profile alone, though they already expose `focusedSessionOwner`. */
  function restScope() {
    const connection = String(hostState?.connectionId?.get?.() ?? '')
    const gateway = hostState?.gatewayProfile
    if (typeof gateway?.get !== 'function') return [connection, activeProfile()]
    const owner = hostState?.focusedSessionOwner?.get?.()
    const own = owner && typeof owner === 'object' ? owner : {}
    return [
      String(own.connectionId ?? '').trim() || connection,
      String(own.profile ?? '').trim() || String(gateway.get() ?? '').trim() || 'default',
    ]
  }
  let scopeKey = null
  const onScope = () => {
    const ownerAtom = hostState?.focusedSessionOwner
    let key = `${hostState?.connectionId?.get?.() ?? ''}\u0000${hostState?.profile?.get?.() ?? ''}`
    if (typeof ownerAtom?.get === 'function') {
      const owner = ownerAtom.get()
      key += owner && typeof owner === 'object'
        ? `\u00001\u0000${owner.connectionId ?? ''}\u0000${owner.profile ?? ''}`
        : '\u00000'
    }
    key += `\u0000${hostState?.gatewayProfile?.get?.() ?? ''}`
    if (scopeKey !== null && key !== scopeKey) resetScope()
    scopeKey = key
  }
  for (const scopeAtom of [hostState?.profile, hostState?.connectionId, hostState?.focusedSessionOwner, hostState?.gatewayProfile]) {
    if (typeof scopeAtom?.subscribe === 'function') ctx.onDispose(scopeAtom.subscribe(onScope))
  }

  // Cadence: 1.5 s while the pane is on screen, 10 s otherwise. With no active Swarm only the
  // cheap list poll runs (so the status chip can appear); the detail poll pauses.
  let interval = null
  function reschedule(force = false) {
    if (disposed) return
    const s = store.get()
    const ms = paneOnScreen(s) && s.swarms.some(isActive) ? VISIBLE_MS : HIDDEN_MS
    if (!force && interval?.ms === ms) return
    interval?.dispose()
    interval = { ms, dispose: ctx.setInterval(() => tick(), ms) }
  }
  const unsubscribe = store.subscribe(reschedule)
  let closeWorkspace = null
  ctx.onDispose(() => {
    disposed = true
    jumpActive = null
    pageInFlight.clear()
    unsubscribe()
    interval?.dispose()
    clearNotice?.()
    cancelDraftTimer()
    clearStartClocks()
    // The pane is the host's; close it so nothing of the unloaded plugin stays on screen.
    const close = closeWorkspace
    closeWorkspace = null
    if (typeof close === 'function') close()
  })

  const paneVisibility = SDK.host?.paneVisibility
  if (typeof paneVisibility === 'function') {
    const atom = paneVisibility(PANE_ID)
    if (typeof atom?.subscribe === 'function') {
      ctx.onDispose(
        atom.subscribe((shown) => {
          if (setVisibility({ paneShown: Boolean(shown) })) tick()
        }),
      )
    }
  }
  if (typeof document !== 'undefined' && typeof ctx.addEventListener === 'function') {
    const read = () => {
      const hidden = document.visibilityState === 'hidden'
      const returning = store.get().docHidden && !hidden
      const emptyReveal = setVisibility({ docHidden: hidden })
      if (!returning) return
      restartInterval = true
      if (!busy || emptyReveal) tick()
    }
    store.set({ docHidden: document.visibilityState === 'hidden' })
    ctx.addEventListener(document, 'visibilitychange', read)
  }

  /** Re-read `config.language` and `config.hermes_language` and poll now: at load and whenever the pane opens. */
  const refresh = () => Promise.all([loadHealth().catch(() => {}), tick()])
  ctx.setTimeout(refresh, 0)
  reschedule()

  function select(id) {
    if (disposed) return
    const current = store.get()
    if (current.selectedId === id) return
    resetHistoryScope()
    cancelDraftTimer()
    const reusedDetail = current.detail?.id === id ? current.detail : null
    store.set({
      selectedId: id,
      detail: reusedDetail,
      history: reusedDetail && !reusedDetail.error ? mergeDetailIntoHistory(null, reusedDetail) : null,
      tab: 'overview',
      focusMember: null,
      boardScope: null,
      jump: null,
      boardVisit: initialBoardVisit(id),
      ...(current.draftStatus !== null ? { draftStatus: null } : {}),
    })
    if (id) ctx.setTimeout(() => tick(), 0)
  }

  /** Switch tabs for the selected Swarm; leaving the Board ends any jump and read-mark hold. */
  function selectTab(tab) {
    if (disposed) return
    const cur = store.get()
    if (cur.tab === tab) {
      if (cur.boardVisit?.highlight != null) {
        store.set((s) => ({ boardVisit: reduceBoardVisit(s.boardVisit, s.selectedId, { type: 'clearHighlight' }) }))
      }
      return
    }
    if (tab !== 'board') jumpActive = null
    store.set((s) => ({
      tab,
      ...(tab !== 'board' && (s.jump || !isDefaultBoardVisit(s.boardVisit, s.selectedId))
        ? { jump: null, boardVisit: initialBoardVisit(s.selectedId) }
        : {}),
    }))
  }

  const canOpenSession = () => typeof SDK.host?.openSession === 'function'

  /** Navigate to the Lead's own chat; a host that cannot open it gets a notice, never a throw. */
  async function openLead(sessionId) {
    if (disposed || !canOpenSession()) return
    try {
      await SDK.host.openSession(sessionId)
    } catch {
      notice('members.openFailed')
    }
  }

  // -- Worker Transcript Viewer: `session.transcript` on the Lead session ------------------------
  //
  // `transcript` in the store is the one open panel: `{ swarmId, member, token, rows, omitted,
  // resetCount, cursor, running, phase, error }`. `token` is a fresh object per open; an answer is
  // applied only while the same panel is still open in the same scope (generation), so rows of
  // another Member, Swarm, profile or a closed pane are never painted. Phases: loading | live |
  // notStarted | unavailable | refused.
  const TRANSCRIPT_MAX_ROWS = 300
  const latestRunId = (detail, name) =>
    (detail?.runs ?? []).reduce((max, r) => (r.member === name && typeof r.id === 'number' && r.id > max ? r.id : max), 0)
  const hasPendingRun = (detail, name, seen) =>
    (detail?.runs ?? []).some((r) => r.member === name && typeof r.id === 'number' && r.id > seen && r.ended_at == null)

  let transcriptTimer = null
  let transcriptBusy = null
  let seenRunId = 0
  function stopTranscriptTimer() {
    transcriptTimer?.()
    transcriptTimer = null
  }

  /** Patch the open panel (an object, or a function of it), but only if it is still the one `token` names. */
  function setTranscript(token, patch) {
    store.set((s) =>
      s.transcript?.token === token
        ? { transcript: { ...s.transcript, ...(typeof patch === 'function' ? patch(s.transcript) : patch) } }
        : {},
    )
  }

  function closeTranscript() {
    stopTranscriptTimer()
    store.set({ transcript: null })
  }

  // The panel (and its tail) belongs to (Swarm, Member, subagent_id) and lives only while it can be
  // seen: its Swarm selected with a good detail, the Members tab in front, the pane open, and the
  // roster still binding that Member to the same subagent. Losing any of them closes it; a finished
  // live panel resumes from its held cursor when that Member gets a new Run on the same subagent.
  ctx.onDispose(
    store.subscribe(() => {
      const s = store.get()
      const open = s.transcript
      if (!open) return
      const detail = s.detail?.id === open.swarmId && !s.detail.error ? s.detail : null
      const bound = detail?.members.find((m) => m.name === open.member)?.subagent_id ?? null
      const seen = s.selectedId === open.swarmId && s.tab === 'members' && s.paneOpen
      if (!seen || !detail || bound !== (open.subagentId ?? null)) return closeTranscript()
      if (open.phase !== 'live') return
      const pending = hasPendingRun(detail, open.member, seenRunId)
      if (!open.running && !transcriptTimer && transcriptBusy !== open.token && pending) {
        setTranscript(open.token, { running: true, error: null })
        pollTranscript(open.token)
      } else if (open.running && !pending) {
        const latest = latestRunId(detail, open.member)
        if (latest > seenRunId) {
          seenRunId = latest
          if (transcriptBusy !== open.token) pollTranscript(open.token)
        }
      }
    }),
  )
  ctx.onDispose(stopTranscriptTimer)

  function openTranscript(swarmId, member, sessionId) {
    if (disposed) return
    stopTranscriptTimer()
    seenRunId = latestRunId(store.get().detail, member.name)
    const token = {}
    const base = {
      swarmId,
      member: member.name,
      token,
      rows: [],
      omitted: 0,
      resetCount: 0,
      cursor: null,
      running: null,
      error: null,
    }
    if (!member.subagent_id || !sessionId) return store.set({ transcript: { ...base, phase: 'notStarted' } })
    store.set({ transcript: { ...base, phase: 'loading', subagentId: member.subagent_id, sessionId } })
    pollTranscript(token)
  }

  async function pollTranscript(token) {
    if (transcriptBusy === token) return
    transcriptBusy = token
    const asked = generation
    try {
      for (let page = 0; page < MAX_TRANSCRIPT_PAGES; page += 1) {
        const open = store.get().transcript
        if (disposed || open?.token !== token) return
        const res = await SDK.host.request('session.transcript', {
          session_id: open.sessionId,
          subagent_id: open.subagentId,
          cursor: open.cursor,
          limit: TRANSCRIPT_LIMIT,
          order: 'oldest',
          // A shared-primary gateway serves every profile, scoped per request: name the one ctx.rest
          // reads this pane from, so the gateway routes to (and validates) that profile.
          profile: activeProfile(),
        })
        if (asked !== generation || disposed || store.get().transcript?.token !== token) return
        if (!res?.available) {
          setTranscript(token, { phase: 'unavailable', rows: [], omitted: 0, running: false, error: null })
          return stopTranscriptTimer()
        }
        const rows = Array.isArray(res.rows) ? res.rows : []
        const nextCursor = res.next_cursor ?? open.cursor
        const nextRunning = Boolean(res.running)
        if (nextRunning) seenRunId = Math.max(seenRunId, latestRunId(store.get().detail, open.member))
        const effectiveRunning = nextRunning || hasPendingRun(store.get().detail, open.member, seenRunId)
        const finishedNow = !effectiveRunning && !rows.length
        const idleNoOp =
          !res.reset &&
          !rows.length &&
          !finishedNow &&
          open.phase === 'live' &&
          open.running === effectiveRunning &&
          open.cursor === nextCursor &&
          open.error === null
        if (idleNoOp) break
        // `reset: true` replaces what is held; otherwise the page continues it, capped at the newest
        // TRANSCRIPT_MAX_ROWS rows so a long transcript stays cheap on the main thread.
        setTranscript(token, (prev) => {
          let nextRows = prev.rows
          let nextOmitted = prev.omitted
          let nextResetCount = prev.resetCount
          if (res.reset) {
            const drop = Math.max(0, rows.length - TRANSCRIPT_MAX_ROWS)
            nextRows = drop > 0 ? rows.slice(drop) : rows
            nextOmitted = drop
            nextResetCount = prev.resetCount + 1
          } else if (rows.length > 0) {
            const combined = [...prev.rows, ...rows]
            const drop = Math.max(0, combined.length - TRANSCRIPT_MAX_ROWS)
            nextRows = drop > 0 ? combined.slice(drop) : combined
            nextOmitted = prev.omitted + drop
          }
          return {
            rows: nextRows,
            omitted: nextOmitted,
            resetCount: nextResetCount,
            cursor: res.next_cursor ?? prev.cursor,
            running: effectiveRunning,
            phase: 'live',
            error: null,
          }
        })
        // Caught up with a running worker: the tail timer asks again later. A finished one is read on
        // until a page comes back empty, then the tail stops until a new Run starts.
        if (effectiveRunning && rows.length < TRANSCRIPT_LIMIT) break
        if (finishedNow) return stopTranscriptTimer()
      }
    } catch (error) {
      if (asked !== generation || disposed || store.get().transcript?.token !== token) return
      const reason = refusalOf(error)
      // A refusal is final: nothing of this transcript stays on screen and the tail stops.
      if (reason) {
        setTranscript(token, { phase: 'refused', rows: [], omitted: 0, running: false, error: `transcript.error.${reason}` })
        return stopTranscriptTimer()
      }
      setTranscript(token, { error: 'transcript.error.generic' })
    } finally {
      if (transcriptBusy === token) transcriptBusy = null
    }
    if (!transcriptTimer && store.get().transcript?.token === token && !disposed) {
      transcriptTimer = ctx.setInterval(() => pollTranscript(token), TRANSCRIPT_MS)
    }
  }

  // -- Shared single-flight history pagination and #seq jump path -------------------------------

  const pageKey = (id, before, asked, epoch) => `${asked}\0${epoch}\0${id}\0${before}`

  const samePageScope = (id, asked, epoch) =>
    asked === generation &&
    epoch === historySelectionEpoch &&
    !disposed &&
    store.get().selectedId === id &&
    !store.get().detail?.error

  /** Single-flight `/messages?before_seq=...` fetcher shared by jump, full-history load, and Load earlier. */
  function fetchHistoryPage(id, before, asked, epoch, owner) {
    const key = pageKey(id, before, asked, epoch)
    const existing = pageInFlight.get(key)
    if (existing) {
      if (existing.owner === 'jump' && owner !== 'jump') existing.owner = owner
      return { entry: existing, reused: true }
    }
    const entry = { key, id, before, asked, epoch, owner, merged: false, promise: null }
    entry.promise = rest(`/swarms/${enc(id)}/messages?before_seq=${before}&limit=${EARLIER_LIMIT}`).finally(() => {
      if (pageInFlight.get(key) === entry) pageInFlight.delete(key)
    })
    entry.promise.catch(() => {})
    pageInFlight.set(key, entry)
    return { entry, reused: false }
  }

  /** Merge one fetched history page into `store.history` at most once across coalesced callers. */
  function mergeFetchedPage(entry, res, fullToken = null) {
    if (entry.merged) return
    entry.merged = true
    const older = res?.messages ?? []
    const hasMore = Boolean(res?.has_more)
    store.set((prev) => {
      if (prev.selectedId !== entry.id || prev.detail?.error) return {}
      if (fullToken && prev.history?.token !== fullToken) return {}
      const seeded = mergeDetailIntoHistory(prev.history, prev.detail)
      const next = mergeHistoryPage(seeded, older, entry.before, hasMore)
      if (prev.history?.loading) return { history: { ...next, loading: !next.complete, stopped: null } }
      return { history: next }
    })
  }

  /** Resolve `seq` against loaded `detail` + `history` ranges without side effects. */
  function jumpLookup(detail, history, seq) {
    if (!detail || detail.error) return { kind: 'abort' }
    const all = boardMessages(detail, history)
    if (all.some((m) => m.seq === seq)) return { kind: 'found' }
    const headSeq = typeof detail.headSeq === 'number' ? detail.headSeq : (all.at(-1)?.seq ?? 0)
    if (seq > headSeq) return { kind: 'missing' }
    const matching = history?.id === detail.id ? history : null
    const ranges = mergeRanges(matching?.ranges, detailRange(detail))
    if (ranges.some(([lo, hi]) => lo <= seq && seq <= hi)) return { kind: 'missing' }
    const above = ranges.find(([lo]) => lo > seq)
    return above ? { kind: 'fetch', before: above[0] } : { kind: 'missing' }
  }

  const JUMP_HIT_STATUS = { found: 'landed', missing: 'missing', fetch: 'pending' }
  const jumpState = (id, seq, token, status, requested = 0, canRetry = false) => ({
    id,
    seq,
    token,
    status,
    requested,
    canRetry,
  })

  const isJumpCurrent = (j) => {
    if (!j || jumpActive !== j || disposed) return false
    if (j.asked !== generation || j.epoch !== historySelectionEpoch) return false
    const s = store.get()
    return s.selectedId === j.id && s.tab === 'board' && s.jump?.token === j.token && s.jump.status === 'pending'
  }

  function abortJump() {
    jumpActive = null
    store.set((s) => ({ jump: null, boardVisit: initialBoardVisit(s.selectedId) }))
  }

  function cancelJump(clearNotice = false) {
    jumpActive = null
    const s = store.get()
    if (!s.jump) return
    if (clearNotice || s.jump.status === 'pending') store.set({ jump: null })
  }

  function setJumpFilterCleared(token, savedFilter = null) {
    if (disposed || !token) return
    store.set((s) =>
      s.jump?.token === token ? { jump: { ...s.jump, status: 'filterCleared', savedFilter: savedFilter ?? null } } : {},
    )
  }

  function applyJumpHit(j, hit, enterBoard = false) {
    const status = JUMP_HIT_STATUS[hit.kind]
    if (!status) {
      if (!enterBoard) abortJump()
      return null
    }
    if (status !== 'pending') jumpActive = null
    if (!enterBoard && status === 'pending') return status
    const patch = { jump: jumpState(j.id, j.seq, j.token, status) }
    if (enterBoard) {
      patch.tab = 'board'
      patch.boardScope = null
    }
    store.set((prev) => ({
      ...patch,
      ...(enterBoard
        ? {
            boardVisit: reduceBoardVisit(prev.boardVisit, j.id, {
              type: 'jumpStart',
              fromBoard: prev.tab === 'board' && prev.selectedId === j.id,
              highlight: status === 'landed' ? { seq: j.seq, token: j.token } : null,
            }),
          }
        : status === 'landed'
          ? { boardVisit: reduceBoardVisit(prev.boardVisit, j.id, { type: 'jumpLand', seq: j.seq, token: j.token }) }
          : {}),
    }))
    return status
  }

  async function jumpDrive(active) {
    if (active.fetching) return
    active.fetching = true
    try {
      while (isJumpCurrent(active)) {
        const s = store.get()
        const detail = s.detail?.id === active.id ? s.detail : null
        const hit = jumpLookup(detail, s.history, active.seq)
        if (applyJumpHit(active, hit) !== 'pending') return
        if (s.history?.id === active.id && s.history.loading) return
        const before = hit.before
        const existing = pageInFlight.get(pageKey(active.id, before, active.asked, active.epoch))
        if (!existing && active.requests >= MAX_EARLIER_PAGES) {
          jumpActive = null
          store.set({
            jump: jumpState(active.id, active.seq, active.token, 'budget', active.requests * EARLIER_LIMIT, true),
          })
          return
        }
        const { entry, reused } = fetchHistoryPage(active.id, before, active.asked, active.epoch, 'jump')
        if (!reused) active.requests += 1
        let res
        try {
          res = await entry.promise
        } catch (error) {
          if (error === STALE || !isJumpCurrent(active)) return
          if (store.get().detail?.error) return abortJump()
          jumpActive = null
          store.set({ jump: jumpState(active.id, active.seq, active.token, 'failed', 0, entry.owner === 'jump') })
          return
        }
        if (!isJumpCurrent(active)) return
        const cur = store.get()
        if (cur.detail?.id !== active.id || cur.detail.error) return abortJump()
        mergeFetchedPage(entry, res)
        if (!isJumpCurrent(active)) return
        const after = jumpLookup(store.get().detail, store.get().history, active.seq)
        if (after.kind === 'fetch' && after.before === before) {
          jumpActive = null
          store.set({ jump: jumpState(active.id, active.seq, active.token, 'failed', 0, entry.owner === 'jump') })
          return
        }
      }
    } finally {
      active.fetching = false
    }
  }

  /** Resolve or resume a pending jump after a full-history page merges or finishes. */
  function settlePendingJump(fullStopped = null) {
    const active = jumpActive
    if (!isJumpCurrent(active)) return
    const s = store.get()
    const detail = s.detail?.id === active.id ? s.detail : null
    const hit = jumpLookup(detail, s.history, active.seq)
    if (applyJumpHit(active, hit) !== 'pending') return
    if (s.history?.id === active.id && s.history.loading) return
    if (fullStopped === 'error' && nextMissingBefore(s.history, detail) === hit.before) {
      jumpActive = null
      store.set({ jump: jumpState(active.id, active.seq, active.token, 'failed', 0, false) })
      return
    }
    if (!active.fetching) void jumpDrive(active)
  }

  /** Open the Board on post `seq` through the single jump path (loaded history first, then API). */
  function showPost(id, seq) {
    if (disposed) return
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= 0) return
    const s = store.get()
    if (!id || s.selectedId !== id) return
    const detail = s.detail?.id === id ? s.detail : null
    if (!detail || detail.error) return
    const hit = jumpLookup(detail, s.history, seq)
    if (!JUMP_HIT_STATUS[hit.kind]) return
    const active = {
      id,
      seq,
      token: ++jumpTokenSeq,
      asked: generation,
      epoch: historySelectionEpoch,
      requests: 0,
      fetching: false,
    }
    jumpActive = hit.kind === 'fetch' ? active : null
    if (applyJumpHit(active, hit, true) === 'pending') void jumpDrive(active)
  }

  /** Open the Board narrowed to `scope` (a Member row's Posts button). */
  function showBoardScope(id, scope) {
    if (disposed) return
    if (scope && store.get().selectedId === id) jumpActive = null
    store.set((s) =>
      s.selectedId === id
        ? {
            tab: 'board',
            boardScope: scope ? { ...scope } : null,
            ...(scope ? { jump: null, boardVisit: initialBoardVisit(id) } : {}),
          }
        : {},
    )
  }

  /** The sanitized raw export behind History / Raw; fetched when the tab opens and on Refresh. */
  async function loadRaw(id) {
    if (disposed) return
    store.set((s) => ({ raw: { id, loading: true, data: s.raw?.id === id ? s.raw.data : null, error: null } }))
    try {
      const data = await rest(`/swarms/${enc(id)}/raw`)
      store.set((s) => (s.raw?.id === id && s.selectedId === id ? { raw: { id, loading: false, data, error: null } } : {}))
    } catch (error) {
      failSelected(id, error)
    }
  }

  async function copyJson(json) {
    if (disposed) return
    notice((await copyText(json)) ? 'notice.jsonCopied' : 'notice.copyFailed')
  }

  /** Copy the CLI close preview of Swarm `id` for the profile ctx.rest reads this pane from
   *  (`restScope`). The command changes nothing. */
  async function copyCloseCommand(id) {
    if (disposed) return
    const command = `hermes -p ${restScope()[1]} swarm-board close ${id}`
    notice((await copyText(command)) ? 'notice.closeCopied' : 'notice.copyFailed')
  }

  // The viewer's own read mark per Swarm (not a Member Cursor): kept in ctx.storage, never sent.
  const marks = new Map()
  const markKey = (id) => `readMark.${id}`
  function readMark(id) {
    if (typeof ctx.storage?.get === 'function') return ctx.storage.get(markKey(id), null)
    return marks.get(id) ?? null
  }
  function writeMark(id, seq) {
    if (typeof ctx.storage?.set === 'function') ctx.storage.set(markKey(id), seq)
    else marks.set(id, seq)
  }

  // The Stall episode the viewer acknowledged per Swarm (Acknowledged Stall): kept in ctx.storage
  // under the connection and profile ctx.rest reads from, never sent. Opening the Swarm sets nothing.
  const acks = new Map()
  const ackKey = (id) => `stallAck.${JSON.stringify([...restScope(), id])}`
  function stallAcknowledged(id, episode) {
    if (typeof episode !== 'string' || !episode) return false
    const key = ackKey(id)
    const stored = typeof ctx.storage?.get === 'function' ? ctx.storage.get(key, null) : (acks.get(key) ?? null)
    return stored === episode
  }
  function setStallAck(id, episode) {
    if (disposed) return
    const key = ackKey(id)
    if (typeof ctx.storage?.set !== 'function') {
      if (episode) acks.set(key, episode)
      else acks.delete(key)
    } else if (episode) ctx.storage.set(key, episode)
    else if (typeof ctx.storage.remove === 'function') ctx.storage.remove(key)
    else ctx.storage.set(key, null)
    store.set((s) => ({ ackVersion: s.ackVersion + 1 }))
  }
  const acknowledgeStall = (id, episode) => typeof episode === 'string' && episode && setStallAck(id, episode)
  const undoStallAck = (id) => setStallAck(id, null)

  let clearNotice = null
  function notice(key) {
    if (disposed) return
    clearNotice?.()
    store.set({ notice: key })
    clearNotice = ctx.setTimeout(() => store.set({ notice: null }), NOTICE_MS)
  }

  let clearDraftTimer = null
  let draftToken = 0
  let draftStatusSeq = 0
  function cancelDraftTimer() {
    draftToken += 1
    clearDraftTimer?.()
    clearDraftTimer = null
  }
  function setDraftStatus(key) {
    if (disposed) return
    clearDraftTimer?.()
    draftStatusSeq += 1
    store.set({ draftStatus: { id: draftStatusSeq, key } })
    clearDraftTimer = ctx.setTimeout(() => {
      clearDraftTimer = null
      if (store.get().draftStatus !== null) store.set({ draftStatus: null })
    }, NOTICE_MS)
  }

  async function copyText(text) {
    try {
      if (typeof SDK.writeClipboardText === 'function') {
        await SDK.writeClipboardText(text)
        return true
      }
      if (typeof ctx.os?.writeClipboard === 'function') return Boolean(await ctx.os.writeClipboard(text))
    } catch {
      return false
    }
    return false
  }

  async function insertIntoComposer(text, sessionId = null) {
    const composer = SDK.host?.composer
    if (typeof composer?.insertText !== 'function') return false
    try {
      return Boolean(await composer.insertText(sessionId, text, { mode: 'block' }))
    } catch {
      return false
    }
  }

  /** Put `text` in a composer without sending it: the session `sessionId`'s, else the active one
   *  (null). The host fails closed for a session with no open composer; then it goes to the clipboard. */
  async function toComposer(text, sessionId = null) {
    if (disposed) return
    if (await insertIntoComposer(text, sessionId)) return notice('notice.inComposer')
    notice((await copyText(text)) ? 'notice.copied' : 'notice.copyFailed')
  }

  /** Put a starter Swarm draft in the active composer (or clipboard), focusing the composer when
   *  inserted and confirming beside the button instead of via the top pane Notice. */
  async function draftInChat(text) {
    if (disposed) return
    const scope = generation
    const token = ++draftToken
    const isCurrent = () => !disposed && scope === generation && token === draftToken
    const canShow = () => {
      const cur = store.get()
      return cur.paneOpen && !cur.selectedId && !cur.swarms.some(isActive)
    }
    if (await insertIntoComposer(text, null)) {
      if (!isCurrent() || !canShow()) return
      const composer = SDK.host?.composer
      if (typeof composer?.focus === 'function') {
        try {
          composer.focus(null)
        } catch {}
      }
      setDraftStatus('empty.draftAdded')
      return
    }
    if (!isCurrent()) return
    const copied = await copyText(text)
    if (!isCurrent() || !canShow()) return
    setDraftStatus(copied ? 'notice.copied' : 'notice.copyFailed')
  }

  /** One token per mounted Pane: the host may mount, unmount and restore it on its own. */
  const mounts = new Set()

  /** A closed pane ends any jump, its notice and its read-mark hold: the next visit reads normally. */
  function closePane() {
    jumpActive = null
    cancelDraftTimer()
    store.set((s) => ({
      paneOpen: false,
      jump: null,
      boardVisit: initialBoardVisit(s.selectedId),
      ...(s.draftStatus !== null ? { draftStatus: null } : {}),
    }))
  }

  /** The Pane's content is mounted, so it is on screen, however the host got here: the open call, or a
   *  restored layout that mounts the pane without it. Returns the unmount. */
  function mountPane() {
    const token = {}
    mounts.add(token)
    setVisibility({ paneOpen: true })
    ctx.setTimeout(refresh, 0)
    return () => {
      mounts.delete(token)
      const open = mounts.size > 0
      if (!open) cancelDraftTimer()
      store.set((s) => (open ? { paneOpen: true } : { paneOpen: false, ...(s.draftStatus !== null ? { draftStatus: null } : {}) }))
    }
  }

  /** `classic`: the host said it draws the Classic shell (see useShell). */
  function openPane(swarmId, classic = false) {
    const host = SDK.host
    if (disposed || !host || typeof host.openWorkspace !== 'function') return
    if (swarmId) select(swarmId)
    const cur = store.get()
    if (!paneOnScreen(cur) && cur.listOpenedAt !== listReadSeq) {
      store.set({ listOpenedAt: listReadSeq })
    }
    // A tab of the redesign's tool panel; Classic ignores `surface`, and gets its tile right of the
    // workspace. Never a dock in the redesign: an explicit one wins over the tool panel
    // (sdk/open-workspace.ts). A host that cannot say which shell it draws gets no dock either.
    closeWorkspace = host.openWorkspace(PLUGIN_ID, {
      title: t('pane.title'),
      surface: 'tool-panel',
      ...(classic ? { dock: { pane: 'workspace', pos: 'right' } } : {}),
      // The mini queen in its still pose: the host draws the lead outside the pane's provider, and a still
      // ant needs neither the controller nor the ticker.
      tabLead: () => h(Ant, { name: LEAD_NAME, pose: 'still', size: 'chip' }),
      minWidth: '360px',
      render: () => withBoard(app, Pane),
      onClose: () => {
        mounts.clear()
        closePane()
      },
    })
  }

  /** Load the rest of the Board once into `history`, shared by Board search and the Graph tab. */
  async function loadFullHistory(id) {
    if (disposed || !id) return
    const { selectedId, detail, history } = store.get()
    if (selectedId !== id || detail?.id !== id || detail.error) return
    if (history?.id === id && history.loading) return
    const base = mergeDetailIntoHistory(history, detail)
    if (historyComplete(detail, base)) {
      store.set({ history: { ...base, loading: false, complete: true, stopped: null } })
      return
    }
    const token = {}
    const asked = generation
    const epoch = historySelectionEpoch
    store.set({ history: { ...base, token, loading: true, complete: false, stopped: null } })
    const sameScope = () => samePageScope(id, asked, epoch) && store.get().history?.token === token
    let stopped = null
    try {
      for (let page = 0; page < MAX_EARLIER_PAGES; page += 1) {
        if (!sameScope()) return
        const current = store.get()
        const before = nextMissingBefore(current.history, current.detail)
        if (!before) return
        const { entry } = fetchHistoryPage(id, before, asked, epoch, 'full')
        const res = await entry.promise
        if (!sameScope()) return
        mergeFetchedPage(entry, res, token)
        settlePendingJump()
        const after = store.get()
        if (historyComplete(after.detail, after.history)) return
        if (nextMissingBefore(after.history, after.detail) === before) {
          stopped = 'error'
          return
        }
      }
      if (sameScope() && !historyComplete(store.get().detail, store.get().history)) stopped = 'cap'
    } catch (error) {
      if (error !== STALE) stopped = 'error'
    } finally {
      if (sameScope()) {
        const cur = store.get()
        const complete = historyComplete(cur.detail, cur.history)
        const nextStopped = complete ? null : (stopped ?? 'error')
        if (cur.history.loading || cur.history.complete !== complete || cur.history.stopped !== nextStopped) {
          store.set({ history: { ...cur.history, loading: false, complete, stopped: nextStopped } })
        }
        settlePendingJump(nextStopped)
      }
    }
  }

  /** Fetch one earlier page at `nextMissingBefore` into `history` for the Board's "Load earlier" button. */
  async function loadEarlierPage(id) {
    if (disposed || !id) return
    const { selectedId, detail, history } = store.get()
    if (selectedId !== id || detail?.id !== id || detail.error) return
    if (history?.id === id && history.loading) return
    const base = mergeDetailIntoHistory(history, detail)
    const before = nextMissingBefore(base, detail)
    if (!before) {
      store.set({ history: { ...base, loading: false, complete: true, stopped: null } })
      return
    }
    const asked = generation
    const epoch = historySelectionEpoch
    const { entry } = fetchHistoryPage(id, before, asked, epoch, 'earlier')
    try {
      const res = await entry.promise
      if (!samePageScope(id, asked, epoch)) return
      mergeFetchedPage(entry, res)
    } catch (error) {
      if (error !== STALE && samePageScope(id, asked, epoch)) {
        const h = store.get().history
        if (h?.id === id && h.loading) return
        store.set((prev) => {
          if (prev.selectedId !== id || prev.detail?.error || prev.history?.loading) return {}
          const seeded = mergeDetailIntoHistory(prev.history, prev.detail)
          return { history: seeded.complete ? seeded : { ...seeded, stopped: 'error' } }
        })
      }
    }
  }

  const after = (fn, ms) => ctx.setTimeout(fn, ms)

  const OVERVIEW_START_MS = 30_000
  const startClocks = new Map()
  const startClockListeners = new Set()
  let startClockVersion = 0
  let lastStartSwarmId = store.get().selectedId
  const startClockKey = (swarmId) => `${scopeKey ?? ''}\u0000${swarmId}`
  const notifyStartClock = () => {
    startClockVersion += 1
    for (const fn of [...startClockListeners]) fn()
  }
  const cancelStartTimer = (entry) => {
    if (!entry?.cancelTimer) return
    const stop = entry.cancelTimer
    entry.cancelTimer = null
    stop()
  }
  function clearStartClocks() {
    const had = startClocks.size > 0
    for (const entry of startClocks.values()) cancelStartTimer(entry)
    startClocks.clear()
    if (had && !disposed) notifyStartClock()
  }
  ctx.onDispose(
    store.subscribe(() => {
      const s = store.get()
      if (s.selectedId !== lastStartSwarmId) {
        lastStartSwarmId = s.selectedId
        clearStartClocks()
        return
      }
      if (!startClocks.size || !s.selectedId) return
      const key = startClockKey(s.selectedId)
      const entry = startClocks.get(key)
      if (!entry || entry.elapsed) return
      const detail = s.detail?.id === s.selectedId && !s.detail.error ? s.detail : null
      if (!detail || !overviewStartEligible(detail, attentionModel(detail)) || !hasStartedWorkerRun(detail)) {
        cancelStartTimer(entry)
      }
    }),
  )
  const startClock = {
    subscribe(fn) {
      startClockListeners.add(fn)
      return () => startClockListeners.delete(fn)
    },
    snapshot: () => startClockVersion,
    isElapsed(swarmId) {
      if (!swarmId || swarmId !== store.get().selectedId) return false
      const entry = startClocks.get(startClockKey(swarmId))
      if (!entry) return false
      return Boolean(entry.elapsed || Date.now() - entry.startedAt >= OVERVIEW_START_MS)
    },
    sync(swarmId, { eligible, startedRun, visible }) {
      if (disposed || !swarmId || swarmId !== store.get().selectedId) return
      const key = startClockKey(swarmId)
      let entry = startClocks.get(key)
      if (!eligible) {
        if (entry) cancelStartTimer(entry)
        return
      }
      if (!entry) {
        if (!visible) return
        entry = { swarmId, startedAt: Date.now(), elapsed: false, cancelTimer: null }
        startClocks.set(key, entry)
      }
      if (!entry.elapsed && Date.now() - entry.startedAt >= OVERVIEW_START_MS) {
        entry.elapsed = true
        cancelStartTimer(entry)
        if (visible && startedRun) notifyStartClock()
        return
      }
      if (entry.elapsed) {
        cancelStartTimer(entry)
        return
      }
      if (startedRun) {
        if (!entry.cancelTimer) {
          const remaining = Math.max(0, OVERVIEW_START_MS - (Date.now() - entry.startedAt))
          if (remaining === 0) {
            entry.elapsed = true
            notifyStartClock()
          } else {
            entry.cancelTimer = after(() => {
              if (disposed || startClocks.get(key) !== entry) return
              entry.cancelTimer = null
              entry.elapsed = true
              notifyStartClock()
            }, remaining)
          }
        }
      } else {
        cancelStartTimer(entry)
      }
    },
  }

  /** What the views reach through `useBoard()`. */
  const app = {
    store,
    ants: createAntTicker(ctx, store),
    select,
    selectTab,
    openPane,
    mountPane,
    toComposer,
    draftInChat,
    loadEarlierPage,
    loadFullHistory,
    after,
    startClock,
    readMark,
    writeMark,
    showPost,
    cancelJump,
    setJumpFilterCleared,
    showBoardScope,
    loadRaw,
    copyJson,
    copyCloseCommand,
    stallAcknowledged,
    acknowledgeStall,
    undoStallAck,
    canOpenSession,
    openLead,
    openTranscript,
    closeTranscript,
  }
  return app
}

// -- React plumbing ---------------------------------------------------------------------------

/** The controller of one registration, for every view rendered under it. */
const BoardContext = React.createContext(null)
/** `view` with `props` under the controller `app`: every root the host renders goes through it. */
const withBoard = (app, view, props) => h(BoardContext.Provider, { value: app }, h(view, props))

const useHostLocale = typeof SDK.useI18n === 'function' ? () => SDK.useI18n()?.locale : () => 'en'

/** The registration's controller (`app`), its store as React state, and `t` in the resolved language. */
function useBoard() {
  const app = React.useContext(BoardContext)
  const state = useSyncExternalStore(app.store.subscribe, app.store.get)
  const hostLocale = useHostLocale() || 'en'
  useEffect(() => {
    if (app.store.get().hostLocale !== hostLocale) app.store.set({ hostLocale })
  }, [hostLocale])
  const language = resolveLanguage(state.language, hostLocale, state.hermesLanguage)
  return { app, state, language, t: (key, vars) => translate(language, key, vars) }
}

const Button = SDK.Button ?? 'button'
const Tip = SDK.Tip ?? (({ label, children }) => h('span', { title: label }, children))

const CHEVRON_PATHS = {
  down: 'M3.5 5.25 7 8.75l3.5-3.5',
  up: 'M3.5 8.75 7 5.25l3.5 3.5',
  right: 'M5.25 3.5 8.75 7l-3.5 3.5',
  left: 'M7.5 2.5 4 6l3.5 3.5',
}

/** Shared directional chevron icon (`left` is a bare 12px SVG; `up`/`down`/`right` wrap a 14px viewBox SVG). */
function ChevronIcon({ dir, size = 14, style = S.ovChev }) {
  const bare = dir === 'left'
  const view = bare ? 12 : 14
  const svg = h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: `0 0 ${view} ${view}`,
      fill: 'none',
      ...(bare ? { 'aria-hidden': 'true', style: { flex: 'none' } } : {}),
    },
    h('path', { d: CHEVRON_PATHS[dir], stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  )
  return bare ? svg : h('span', { style, 'aria-hidden': 'true' }, svg)
}

/** Whether the viewer acknowledged this Stall episode (`stall_episode`): never while it says needs_you. */
const stallIsAcknowledged = (app, id, stall, episode) =>
  stall?.stalled === true && stall.needs_you !== true && app.stallAcknowledged(id, episode)

/** `stallIsAcknowledged` for a list summary. */
const summaryAcknowledged = (app, summary) =>
  Boolean(summary) && stallIsAcknowledged(app, summary.id, summary, summary.stall_episode)

/** Urgency tier for an active Swarm summary (`needsYou`, `needsAttention`, or null). A Swarm whose
 *  Lead session Hermes recorded as ended (`lead_ended`) has none: every cause waits for that Lead.
 *  An acknowledged Stall (`acked`) stops counting; Member attention still does. */
const swarmUrgency = (summary, acked = false) =>
  !summary || !isActive(summary) || summary.lead_ended === true
    ? null
    : summary.needs_you === true
      ? 'needsYou'
      : (summary.stalled && !acked) || summary.needs_attention > 0
        ? 'needsAttention'
        : null

function UrgencyBadge({ kind, t }) {
  if (kind === 'needsYou') return h('span', { style: S.loud, 'data-needs-you': '' }, t('chip.needsYou'))
  if (kind === 'needsAttention') return h('span', { style: S.attentionCue, 'data-needs-attention': '' }, t('chip.needsAttention'))
  return null
}

// == Ant sprite ===================================================================================
//
// The pixel-art ant that stands for every Member: one original character-grid style (A, Remaster),
// a hue from the Member name, the queen for the Lead, the poses, and the avatar view. Other views
// draw their ants with the names exported here.
//
// Grid legend: `.` empty; `o` outline, near legs and near antenna; `d` shade, far legs and far
// antenna; `m` body; `l` light; `h` highlight (the hue's ramp, darkest first); fixed inks `e` eye,
// `w` eye glint, `p` cheek, `c` crown, `j` crown jewel, `g` wing membrane, `G` wing vein, `b` sheen;
// `z` the sleeping mark, in the theme's quieter ink.

/** Decode a `/`-separated run-length grid (trailing `.` omitted per row) into `width`-char rows. */
function decodeGrid(encoded, width) {
  const parts = encoded.split('/')
  const out = new Array(parts.length)
  for (let r = 0; r < parts.length; r += 1) {
    const row = parts[r]
    let line = ''
    for (let i = 0; i < row.length; ) {
      let count = 0
      let code = row.charCodeAt(i)
      while (code >= 48 && code <= 57) {
        count = count * 10 + (code - 48)
        i += 1
        code = i < row.length ? row.charCodeAt(i) : 0
      }
      const ch = row[i]
      i += 1
      line += count > 1 ? ch.repeat(count) : ch
    }
    out[r] = line.length < width ? line.padEnd(width, '.') : line
  }
  return out
}

function lazyProp(target, key, compute) {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      const value = compute()
      Object.defineProperty(target, key, { value, enumerable: true, writable: false, configurable: false })
      return value
    },
  })
}

function lazyGridGroup(raw, width) {
  const group = {}
  for (const [key, encoded] of Object.entries(raw)) {
    lazyProp(group, key, () => decodeGrid(encoded, width))
  }
  return group
}

function decodeAntStyle(entry) {
  const style = {}
  lazyProp(style, 'worker', () => lazyGridGroup(entry.worker, 44))
  lazyProp(style, 'queen', () => lazyGridGroup(entry.queen, 44))
  lazyProp(style, 'mini', () => lazyGridGroup(entry.mini, 24))
  return style
}

/** One original ant style (A, Remaster): side view, facing left. Full frames are 44 x 36 cells,
 *  the mini sprite (owner chips, tab icon, list rows) 24 x 20; 2x2 fallbacks (22 x 18, 12 x 10)
 *  are derived on demand when a full cell would not cover whole device pixels. Retired is idle, dimmed. */
export const ANT_STYLES = {
  A: decodeAntStyle({
    worker: {
      walk1: '/12.5o/10.2o2hlm2o/10.4o3mo/4.5o5.o2mo/2.2o2hl2m2o4.omo/.2ol2m3o2mo3.omo/.6o2.o2mo2.omo/10.o2mo.omo/8.4om2o2m2o/7.2olh2l5m2o/6.olb2hl7mdo/5.ol2bhl9mdo/5.ol4m4e5mdo7.7o/4.o6me2w2e5mo5.2oh4l2m2o/4.o6me2w2e5mo4.ohl3bh2l3m2o/4.o6m5e4mdo3.ol2h3b2h2l3m2o/4.o6m5e4md6oh2b2h2l5md2o/4.o8m2em2pmdo2l2m2olhl11m2o/4.omo9m2pmdmhl2m2o14mdo/5.om2o7m3do4md2o14mdo/5.o2m2o5m3do5md2o12m3do/6.o7m3do6m2do11m4do/7.o5m4do6m2do10m5do/8.10od4m3do9m6do/16.2o5m3d2o7m6do/12.5o3m2d4o7m6d2o/10.2om5omd2o2md2o5m6d2o/8.2om2o3.omd2o2m2omd12o/7.o2mo4.omdo2.omomdo2.o2mo/6.o2mo5.omdo2.omomdo2.o2mo/5.o2mo6.omdo3.omodo2.o2mo/4.o2mo7.omdo3.omodo2.o2mo/4.o2mo7.om2o3.om2o3.o2mo/4.3o8.3o4.3o4.3o/',
      walk2: '/12.5o/10.2o2hlm2o/10.4o3mo/4.5o5.o2mo/2.2o2hl2m2o4.omo/.2ol2m3o2mo3.omo/.6o2.o2mo2.omo/10.o2mo.omo/8.4om2o2m2o/7.2olh2l5m2o/6.olb2hl7mdo/5.ol2bhl9mdo/5.ol4m4e5mdo7.7o/4.o6me2w2e5mo5.2oh4l2m2o/4.o6me2w2e5mo4.ohl3bh2l3m2o/4.o6m5e4mdo3.ol2h3b2h2l3m2o/4.o6m5e4md6oh2b2h2l5md2o/4.o8m2em2pmdo2l2m2olhl11m2o/4.omo9m2pmdmhl2m2o14mdo/5.om2o7m3do4md2o14mdo/5.o2m2o5m3do5md2o12m3do/6.o7m3do6m2do11m4do/7.o5m4do6m2do10m5do/8.10od4m3do9m6do/16.2o5m3d2o7m6do/14.4o2m2d4o7m6d2o/13.o2m2omd2o2md2o5m6d2o/12.o2m3omdo2m2omd12o/11.o2mo.omdo.o2m2omdo4.o2mo/10.o2mo2.omdo.o2m2omdo5.o2mo/10.o2mo.omdo.o2mo.omdo6.o2mo/10.o2mo.2odo.o2mo2.odo7.o2mo/10.o2mo2.2o2.o2mo3.2o7.o2mo/10.3o7.3o13.3o/',
      idle: '/12.5o/10.2o2hlm2o/10.4o3mo/4.5o5.o2mo/2.2o2hl2m2o4.omo/.2ol2m3o2mo3.omo/.6o2.o2mo2.omo/10.o2mo.omo/8.4om2o2m2o/7.2olh2l5m2o/6.olb2hl7mdo/5.ol2bhl9mdo/5.ol4m4e5mdo7.7o/4.o6me2w2e5mo5.2oh4l2m2o/4.o6me2w2e5mo4.ohl3bh2l3m2o/4.o6m5e4mdo3.ol2h3b2h2l3m2o/4.o6m5e4md6oh2b2h2l5md2o/4.o8m2em2pmdo2l2m2olhl11m2o/4.omo9m2pmdmhl2m2o14mdo/5.om2o7m3do4md2o14mdo/5.o2m2o5m3do5md2o12m3do/6.o7m3do6m2do11m4do/7.o5m4do6m2do10m5do/8.10od4m3do9m6do/16.2o5m3d2o7m6do/13.4o3m2d4o7m6d2o/11.2o2m2o2md2o2md2o5m6d2o/10.o2m3omd2o2m2omd13o/9.o2mo2.omdo.om2omdo3.o2mo/8.o2mo2.omdo2.om2omdo3.o2mo/7.o2mo3.omdo2.om2omdo4.o2mo/6.o2mo3.omdo3.om2odo5.o2mo/6.o2mo3.om2o3.om3o7.o2mo/6.3o4.3o4.3o9.3o/',
      rest: '34.8z/34.8z/38.2z/38.2z/36.2z/36.2z/34.8z/34.8z////11.5o/9.2o2hlm2o/4.4o.5o2mo/2.2o2hlm2o4.omo/.2ol2m2o2mo3.omo/.6o.o2mo2.omo/8.11o/7.2olh2l5m2o/6.olb2hl7mdo/5.ol2bhl9mdo7.7o/5.ol13mdo5.2oh4l2m2o/4.o16mo4.ohl3bh2l3m2o/4.o16mo3.ol2h3b2h2l3m2o/4.o5m4e6md6oh2b2h2l5md2o/4.o5m4e6mdo2l2m2olhl11mo/4.o11m2pmd2mhl2m2o13mdo/4.omo9m2pmdo4md2o13mdo/5.om2o7m3do5md2o11m3do/5.o2m2o5m3do5m2do11m4do/6.o7m3do6m2do10m5do/7.o5m4do6m2do9m6do/8.10od4m3d2o7m6do/11.2o2m3o3m3o2m2o5m6d2o/11.15o2.11o/',
    },
    queen: {
      walk1: '16.4o/16.o2co/12.2o2.obco2.2o/5.4o3.oc2ob3c2oco/3.2ohl2m2o.o2cob3cb2co/3.5o2mo.o2cb4cb2co/.4o3.o2m2o2cbc2jb3co/2ol2mo3.om2o2cbc2jb3co6.4G/.12o9co5.2G4g2G/7.16o4.G6g3G/7.2olh2l7m2o4.G4g2G4g2G/6.olb2hl9mdo2.G4gG8gG/5.ol2bhl11mo.G4gG10gG/5.ol4m4e7mo2G3gG11gG/4.o6me2w2e6mo2G2gG6g2G3gG/4.o6me2w2e6mo4G6gG4gG3o/4.o6m5e6m3oG4g2G4gG4o/4.o6m5e6mdol10G2olhm2o/4.o8m2em2p3mdo2l5m4oh3bh2l2o/4.omo9m2p3mdmhl5md2omh2bh2l2m2o/5.om2o8m3do9md2om2l7mo/5.o2m2o6m3do10md2o10mo/6.o8m3do11mdo10mdo/7.o6m4do11mdo8m3do/8.11od9m2do7m4do/16.3o9m3d2o5m4do/12.5o3m2d4o7m7d2o/10.2om5omd2o2md2o6m6d2o/8.2om2o3.omd2o2m2omd13o/7.o2mo4.omdo2.omomdo3.o2mo/6.o2mo5.omdo2.omomdo3.o2mo/5.o2mo6.omdo3.omodo3.o2mo/4.o2mo7.omdo3.omodo3.o2mo/4.o2mo7.om2o3.om2o4.o2mo/4.3o8.3o4.3o5.3o/',
      walk2: '16.4o/16.o2co/12.2o2.obco2.2o/5.4o3.oc2ob3c2oco/3.2ohl2m2o.o2cob3cb2co/3.5o2mo.o2cb4cb2co/.4o3.o2m2o2cbc2jb3co/2ol2mo3.om2o2cbc2jb3co6.4G/.12o9co5.2G4g2G/7.16o4.G6g3G/7.2olh2l7m2o4.G4g2G4g2G/6.olb2hl9mdo2.G4gG8gG/5.ol2bhl11mo.G4gG10gG/5.ol4m4e7mo2G3gG11gG/4.o6me2w2e6mo2G2gG6g2G3gG/4.o6me2w2e6mo4G6gG4gG3o/4.o6m5e6m3oG4g2G4gG4o/4.o6m5e6mdol10G2olhm2o/4.o8m2em2p3mdo2l5m4oh3bh2l2o/4.omo9m2p3mdmhl5md2omh2bh2l2m2o/5.om2o8m3do9md2om2l7mo/5.o2m2o6m3do10md2o10mo/6.o8m3do11mdo10mdo/7.o6m4do11mdo8m3do/8.11od9m2do7m4do/16.3o9m3d2o5m4do/14.4o2m2d4o7m7d2o/13.o2m2omd2o2md2o6m6d2o/12.o2m3omdo2m2omd13o/11.o2mo.omdo.o2m2omdo5.o2mo/10.o2mo2.omdo.o2m2omdo6.o2mo/10.o2mo.omdo.o2mo.omdo7.o2mo/10.o2mo.2odo.o2mo2.odo8.o2mo/10.o2mo2.2o2.o2mo3.2o8.o2mo/10.3o7.3o14.3o/',
      idle: '16.4o/16.o2co/12.2o2.obco2.2o/5.4o3.oc2ob3c2oco/3.2ohl2m2o.o2cob3cb2co/3.5o2mo.o2cb4cb2co/.4o3.o2m2o2cbc2jb3co/2ol2mo3.om2o2cbc2jb3co6.4G/.12o9co5.2G4g2G/7.16o4.G6g3G/7.2olh2l7m2o4.G4g2G4g2G/6.olb2hl9mdo2.G4gG8gG/5.ol2bhl11mo.G4gG10gG/5.ol4m4e7mo2G3gG11gG/4.o6me2w2e6mo2G2gG6g2G3gG/4.o6me2w2e6mo4G6gG4gG3o/4.o6m5e6m3oG4g2G4gG4o/4.o6m5e6mdol10G2olhm2o/4.o8m2em2p3mdo2l5m4oh3bh2l2o/4.omo9m2p3mdmhl5md2omh2bh2l2m2o/5.om2o8m3do9md2om2l7mo/5.o2m2o6m3do10md2o10mo/6.o8m3do11mdo10mdo/7.o6m4do11mdo8m3do/8.11od9m2do7m4do/16.3o9m3d2o5m4do/13.4o3m2d4o7m7d2o/11.2o2m2o2md2o2md2o6m6d2o/10.o2m3omd2o2m2omd14o/9.o2mo2.omdo.om2omdo4.o2mo/8.o2mo2.omdo2.om2omdo4.o2mo/7.o2mo3.omdo2.om2omdo5.o2mo/6.o2mo3.omdo3.om2odo6.o2mo/6.o2mo3.om2o3.om3o8.o2mo/6.3o4.3o4.3o10.3o/',
      rest: '34.8z/34.8z/38.2z/38.2z/36.2z/36.2z/34.8z/34.8z/16.4o/16.o2co/12.2o2.obco2.2o/5.4o3.oc2ob3c2oco/3.2ohl2m2o.o2cob3cb2co/3.5o2mo.o2cb4cb2co/.4o3.o2m2o2cbc2jb3co6.4G/2ol2mo3.om2o2cbc2jb3co5.2G4g2G/.12o9co5.G6g3G/7.16o4.G4g2G4g2G/7.2olh2l7m2o4.G4gG8gG/6.olb2hl9mdo2.G4gG10gG/5.ol2bhl11mo.2G3gG11gG/5.ol15mo.2G2gG6g2G3gG/4.o17mo.4G6gG4gG/4.o17m4oG4g2G4gG3o/4.o5m4e8md2ol10G2olhm2o/4.o5m4e8mdo2l5m4oh3bh2l2o/4.o11m2p4mdmhl5md2omh2bh2l2mo/4.omo9m2p4mdo7md2om2l6mo/5.om2o8m4do9md2o9mo/5.o2m2o6m4do10mdo9mdo/6.o8m4do11mdo7m3do/7.o6m5do10m2do6m4do/8.11od9m3d2o4m4do/11.2o2m3o3m3o3m3o5m6d2o/11.16o2.12o/',
    },
    mini: {
      worker: '/5.4o/.6o2mo/2om5omo/.3o2.2om2o/4.2olhl2m2o/3.olhl5mdo3.5o/2.ol3m4emdo2.oh2l2mo/2.o3m2w3e2mo.ol2bhl2mo/2.o3m2w3e2m3ol2bhl2mo/2.o3m5emdolmo3md2mo/2.o4m4emdo2mo3mdmdo/3.o4m2pmdom2do3m3do/3.o4m2pmdom2do2m4do/4.9om2d2om3do/9.2om2om8o/8.o2m2o2mo.o2mo/8.o2m2o2mo.o2mo/8.3o2.3o2.3o/',
      queen: '/7.4o/2.2o2.o4co/.2om3o4co2.4G/2.2o.o2c2j2coG4gG/5.o2c2j2cG6gG/4.8oG6gG/3.o3l4m2G4g2G2o/2.o3l2w2e2mo4Go2lmo/2.o3l2w2e2m2ol3o2l2mo/2.o3m5emdo2m2o2b2lmo/2.o3m5emdo2m2o2b3mo/3.o4m2pmdom2do5mdo/3.o4m2pmdom2do5mdo/4.9om2do5do/9.2om2om8o/8.o2m2o2mo.o2mo/8.o2m2o2mo.o2mo/8.3o2.3o2.3o/',
    },
  }),
}
export const ANT_GRIDS = ANT_STYLES.A

const ANT_FALLBACK_ORDER = 'zewjcpbGgodmlh'
const FALLBACK_DEFAULT_RANK = ANT_FALLBACK_ORDER.length
const FALLBACK_RANK = new Uint8Array(128).fill(FALLBACK_DEFAULT_RANK)
for (let i = 0; i < FALLBACK_DEFAULT_RANK; i += 1) FALLBACK_RANK[ANT_FALLBACK_ORDER.charCodeAt(i)] = i
const fallbackRank = (code) => (code < 128 ? FALLBACK_RANK[code] : FALLBACK_DEFAULT_RANK)
const fallbackByGrid = new WeakMap()

/** Deterministic 2x2 reducer: 44 x 36 -> 22 x 18 and 24 x 20 -> 12 x 10, derived from the same art. */
export function antFallbackGrid(grid) {
  const cached = fallbackByGrid.get(grid)
  if (cached) return cached
  const rows = grid.length
  const cols = grid[0].length
  const out = new Array(rows >> 1)
  const rowCodes = new Array(cols >> 1)
  for (let y = 0; y < rows; y += 2) {
    const r0 = grid[y]
    const r1 = grid[y + 1]
    for (let x = 0; x < cols; x += 2) {
      const a = r0.charCodeAt(x)
      const b = r0.charCodeAt(x + 1)
      const c = r1.charCodeAt(x)
      const d = r1.charCodeAt(x + 1)
      const nonDot = (a !== 46 ? 1 : 0) + (b !== 46 ? 1 : 0) + (c !== 46 ? 1 : 0) + (d !== 46 ? 1 : 0)
      if (nonDot < 2) {
        rowCodes[x >> 1] = 46
        continue
      }
      let best = 46
      let bestCount = 0
      let bestRank = FALLBACK_DEFAULT_RANK + 1
      if (a !== 46) {
        best = a
        bestCount = 1 + (b === a ? 1 : 0) + (c === a ? 1 : 0) + (d === a ? 1 : 0)
        bestRank = fallbackRank(a)
      }
      if (b !== 46 && b !== a) {
        const n = 1 + (c === b ? 1 : 0) + (d === b ? 1 : 0)
        const r = fallbackRank(b)
        if (n > bestCount || (n === bestCount && r < bestRank)) {
          best = b
          bestCount = n
          bestRank = r
        }
      }
      if (c !== 46 && c !== a && c !== b) {
        const n = 1 + (d === c ? 1 : 0)
        const r = fallbackRank(c)
        if (n > bestCount || (n === bestCount && r < bestRank)) {
          best = c
          bestCount = n
          bestRank = r
        }
      }
      if (d !== 46 && d !== a && d !== b && d !== c) {
        const r = fallbackRank(d)
        if (1 > bestCount || (1 === bestCount && r < bestRank)) best = d
      }
      rowCodes[x >> 1] = best
    }
    out[y >> 1] = String.fromCharCode(...rowCodes)
  }
  fallbackByGrid.set(grid, out)
  return out
}

/** The twelve worker hues, in degrees. The 340-25 band is left to the queen's chestnut red. */
export const ANT_HUES = [32, 52, 78, 118, 150, 172, 196, 218, 240, 266, 292, 318]
const QUEEN_HUE = 8

/** 32-bit FNV-1a hash of a string. Stable on every machine. */
function fnv1a(text) {
  const str = String(text)
  let hash = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    const cp = str.codePointAt(i)
    if (cp > 0xffff) i += 1
    hash ^= cp
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}

/** A worker's hue index: the 32-bit FNV-1a hash of its Member name, modulo 12. Stable on every machine. */
export function antHueIndex(name) {
  return fnv1a(name) % ANT_HUES.length
}

/** Who the ant of Member `name` is: the queen for the Lead (whatever its hash), else a worker in its hue. */
export function antIdentity(name) {
  if (name === LEAD_NAME) return { queen: true, hueIndex: null, hue: QUEEN_HUE }
  const hueIndex = antHueIndex(name)
  return { queen: false, hueIndex, hue: ANT_HUES[hueIndex] }
}

// <ant-sprite-palette>
// The only colour literals and embedded pictures of the pane (the scoped exception to AGENTS.md hard
// rule 7): the sprite's hue ramps, its tile tints, the fixed inks of the ant style, and the three
// empty-state scenes (embedded PNG pictures). Everything else uses host theme variables.
export const ANT_INKS = {
  shared: { e: '#1c1720', w: '#ffffff', p: '#f2a2b3', c: '#f3c641', j: '#e2405e', g: 'rgba(226, 238, 255, 0.72)', G: 'rgba(146, 168, 210, 0.95)' },
  A: { b: '#fcf1a7' },
}

const EMPTY_SCENES = {
  H1: {
    width: 142,
    height: 96,
    src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAI4AAABgCAMAAAD8bbrIAAAA/1BMVEXcq19bWyf2zWTkoCrs0ozgbx6maBqLiDiZc0prky02GxNJJhzBfUGmlFt0WUf/1Tf6/9kAAACVVipqOB1zPSBTKhhbMRurZjF5QiKGSiW4dDeiXS3SZR3UlUyQRhqXZS5wiCzKiUWzVBp3li7DeDZ2QxyGPBeyhkdpeCvHWxvMhzJlLBWnSxnUljNXNiVwZyqJczV0VTH11o+ClzCseUPuqkjxuFORVRzRaiLNqnC4gjDldSTjozaJZkS1l2dXVyMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABIcwq3AAAAQHRSTlP//////////////////////wD/////////////////////////////////////////////////////////////4ukumwAAEMJJREFUeNq9W4V240oWVGDo0e403pZsycwO89D//9Ve6BbYTjL0VmcmcRJZKtXl6nb28ZcOi8fhH37uyH4Jivbeq4iBf/D61xBlPw/G53k+wf8+EC1aK/oh97neOfP6X4fjHFKRxwPhQAgKGM5kknvQf7TOHQ/+ZThIjBBR8FcF1kAoGE7hczFZhPKD5PwEHKcVWiQXcvDuSgWrAZgdglKgOxVKuwjnh8j5YThaEzN4TwbE90Z2HABo5RXBQYBBhaDZqQc/Rs4PwnHir5EDthSRQ3ACwaED/4QINdoPPn5cHA0+Dq5/H5xxx2kIDPmwZyLkG8HRDCdXzYG/AKOni8H573Xl6yZWXYHeUSg2Uj7xkQ20FVLRsEMEkUMBGKNhcf57fWfwDim65jSnJuQYEju+vjey44gd18ChV8EYxnN+fvRbfWcwIIs5A14MhdFc35ZfGYKDpmGESFIECUHhrw1C0vY3wRlfI9WDxeIPZEbC2E9avCjxZOcwDeIZhA/zYYSDL/DXyFAb0OAX2UFuFotvrhIsCgMqcZPui+QgdcG2bCVwAmNCh0YvYjzXr6L5Dt8ZHB2dX1Tn6DItK7VCiNEgCQInNEDjS8RFWQkBXQ9+g+8cXZxX4sBdXnz0YwlzG7zagZMoYkCIWF8umO1fgeNCRWVx0uSUYEJzw+CQHIpz6NpKXAhPxXMBKUQHCsZ9+/btl9ixQXFNEGZCfacEBwuBw6xjIJGTWAuhZod9Gs/RZLPXuqEX4UAEs+O8NQWExmmt0TO60bZ3BDo4yOzPwrEhb4PZvwV1XZhyTAfN8wd6kH4tC2UvUMPFsnjm4oapsc4QmnhWCKFDnhzQeNqrBD0LB3IuCfWVIF46xDtZQcPPGxkMpqFJzogHUljHwct4noMD0rnUUJprEyrHYJxjNG4vMwY5g04hX5d3wffgeQaO8XlCEyA+ouOrpx/wDujFxhzwG51Ot+Tn2sb3OXgdT/YsGnlmASNIXPtg25HjmDqykyGjGZk7o1uIXDLpj8HBLOI7D0rmj6i0ESyG/uHdjFcdOEFHM2qqHVQ9KAdqeSAdTfksPdnhoKpzbvIRHb0GM7CmxEdADJOT70a/UKPFUukQcwmeF8yVHc7FikwVXH1tCmuxjuEv6aAg3/UbvGns0HYPBOUED/wAnNCqR/KMJkKpWWnguL3U6DB/+kOAcuxFrIr8dEbDl+CYFu3iK4mRFpIanA1dchzB8fNhv4//8At/7WfzeT/3BMclOPb74Fior8wui2i6h4R3jce18DChDrvmfDh/N1jM+/08JzTzd4uLLPd0SaIHzHPmyl4mh27HRhEc7DszrZPtqBd2DT/0HiwbOFMMh4vxeExQhucX2dNgPF7MkR2KiJh8wHwfHJCIZdobM1FEzXSdSNa2ZS6rQ2wMuSAwnPliMB7k/XfYTF4Mj8aDd4Oc4cTgAiq83wMn2koCVsdA0mWpCQ4GEk0rtvQF4TNBC57WQW9BOO8Qzfnw3fjDeHwxH4wX48UNwUEukzMftFb2TM7RsVxrAsGMcIhx02tHvTdvepIJoY2HPT+xc1ENEcdg/OFiiLb6cD5McDgzwGFvzg7kHDokwsVTDLXmtnyYjAjR+6+zHh5vyjMkC6QEcaWMbOL7EA7H080AgQwuhh8Wi/O8z8bCx/Qv0JPtOzLnerzBrJxpQ40590zlG4QwMvbLaVb2yk1vFOb8J/EmStspQZGWMc/nGNrIzvjocjI8938hPowsOtOlynzIe7LD5GjuC/DdZaDrf3mEJVHSU19VdqpGvV45Ki/xNB3DPv6LWQDZuUD3Hc4/LM6rYUYZaH7BcMiZU8nVB+jZgaMjOew61pa9T58etDVXV2o5KhGEeYT3pxnM9EZ9vcqyilxbN+HHYCTQB9fji/4i72fZcfZ08W6xYGPVcCTY9/BkB1OgsHOp0WN7vSVcvj/9imCQkhl8ATW/OZuF0yvKuH8BWYxqtY5uTIfkncERedBpdtzHHDSIroxGTcKHOWCt7FAK5Er45fQ09Jaj3qfl5dWXr1fv9Wy2UY9XWT/HoWr95fHmr+Hw5kZNOd4gJaToO8P+8AJDC+E8PmZ/jweLcQ2HO5IQg8u9BEfIkSRo35+e6t59+Wa0mc0re9P/YjbV6SkXIeVXPtBgGlS1DVQxWRQkoYfaaY3t0k2tq3qPaWcwvsRXBMc2s/OB1Jwd8GMxlv569fdsiQYa3eATKrifrh+PKUKGk9yo1eenCqrV9qRqyUyBKgRwL98+FuPr8QIKTJ01HO7CDuSe7CAazPfTt/B4NZ/a2ezr1dVt1vdqSxpkPhx6BepJV0/b7SrPlWs3PGBjs9XuvI4GHwbfKEPiH03tnWQsLhX2MJxoqXoomLyFr/P7Mvx99chdQq6eVjn/vcq3K2ennvzGdjp3rOh1e9TA+faNWlXpacHXQwdN8Lv8ZF1u6sEtN9NJriqv31/18xVayPtQTVcrr/LP28/5NNJQd9XyPqASqlnRiV2AuHj8WVtI44nhSq13+9Rs14vjzFgoq/12ix4SALsXtFPIt0p7tI+/x/SHRTxwSPvdZlAaatJQghxxYESzWEjg6YwYXEiR3YXDnBeN9ECTv9X3frL9vM2BfGZ7kufExpTuyMGHBV3FiQ/qwotoGINKzxVkNEcw+AvfUhDS0IVwGn6ybrfekZPQI0m1RUBP28/eTx3eCaactDVPez4GbYi3lnEjYgutW2ONBVV4v6ODEMOmY6+scZxCFWkITuowXf1e+WqrplMqpqooyERsWe87Z4tKaFMX0jksyU4HZBmezdjFduCILON95x2k5lOsiAVIFnVaGr+urlxHubXSA7WiOZ7xvCzTbX2y5MfF7hXibeONxB33oHQ0yzjoGat2R5q2yKObSzV4oAPnsDyUENVO1SUlhNASdECaQRo9VP6s4qRbQgikDNGiJ9tJx4eP+JBFN+MlfSVNn9wNEjfFM1hcrYTIq9jyt/BkHXJMPPcVfOSqtq0mORnAGU3was+tOBgbKSTpENaaBk+CU99cu+YOcEDaO/CQnctTTUziO59t9t8i8FkQaTQNxsP0ZImcIAqMs38KcP2S9ffUHpcslbihIpDIgUau0iJssPgT39WhB+G4ZmRz9sydnVG9w5+gWXpph4885JFOhMtFo8piD0QdtMcemRalojqePqDtPZnYytRnH505MKLHQJRIobaUiYKfs2+P/rzHa5a9UZyuuIOHDpzQSCxxIExNfkwcAhNa9GRsq2hSEkYpx9AyC50b9kW/9Ez6xL6dWhxOda0g0P/oOrAr+Gjxc9HLtF75kp4Y3qvkPi04IsoQGhXOjv45+mNKwUMQ9xdnGM70yb49PjnB2zhueHWaJqCO3VaqJjRO1/MGNxxTbSl0gKzC9CQ4VqdoxeyuzuCfL3B2FiKesOPFUbH8c3pycvyfE5ueuRF8dt/DIwmiWVMTxNZy+H168qaEVT6tshxs4z3oPJk1jm2L83jASlFhy8lcA/tP1wnEUMjO9O3Jyclb9IZqV/xJoRIra2CFxV5W1s4z4DaRBLyTSQnH2bQ6npskGAo9AsfJKhAaPj8+Pa7YARjPnggJ+URDruz9/axcPpSNrKJresRxoLYvOo66m1/O8+RjzlEfiM9nFPB0TwUzwZEnpj5IMZz/Ehwf4egdz8E0mmO7a/Rm1HvAEXVkO6IY36tlrsAJ7zK7VHcZQL/PruwU7QpABEUh2oT4P9CYk4kXO+kWvaruju9qOISnScYytitqDjVO6Z8ecC79NHJtPHy31jMwORbmN6aaQ4Wk7utBNsJhKSTC4UdjOEeX1eVZhIPUcwbghlcSk8AxMxEQaEwWGSxJmSzg1O1OkATDcjcd2iUGmwLDHuqTL2c2LpEJHK/Ozs6kwQaNTa5z1jVLEuSKIaes1BttEEqvN8JOjwWgmh5+dumXY5Cr9g4ALSNF0haN24Uj5NAqWdNJ8KYFgmO4XKeixFfxBAenU00iwsMDcwMQVUPWetorKXpfqzPWmY5mZlPoJDi7ePivQCOJixNbvDitiFR485KttSR6TJP7oQ6ddlltZlKxgsPpjR5h3p8/5VVIcIzTLXYYTmjGA9AKmgUFDj9u9Si0AqxnG8IyGonOm7QLiD7kYmlrEnFcxyDQFWYdfFEd393e3uIAKXCkiGYx53DLDXUYBRoTm4HA1WO3M4HgYHJf67Is10bXVSvKzQxaFo2anH3Tr0TUw9YVC5a/x1eVrypMT9pGOCC+Q3hoXwIpkiALQbSnIgSThv+4KCV4gse/nuk1iZjrtbbrMpTxeRpprjageEl1fPxZc4rSalIUD74oTXZLg7+fTFNW1hJZgiddLo6ztAxPv3HxRjU/GMUUshtKhNhdrMtZWWwwwMRoxiVCogLFL2+qCmfziq+Ps2yhtLLV3efP29uVr3RMO1rX7MRlxKjdAu0FCpF1CFCLo8wOOrzVG2s3y0+fllaXM4sNG/igI+xai5fAwpmlOr7NQN0dVxioJMrw40K+Ws1zRUM2ZzmD3mWpwWjWEklxiVO16Ot1NBJy7ig17fOyelSOytloQ9m5V5To397HVUaxFKZCoplCC5/Or26r6Wpyz0kIj8DLy7QbqCo9q3OiKwicGBWQBkwqf8Cn4FVpq0IwNi1tGdrLmQdd6s3b9Xr0Zrl8+PSwsYYw0upO5AgUC3Q0w8LdXa5KHPHL7ZYMM/FTXmnL+3d3d6tcmeg5Ojan2sj41p0bcSIm0SH9mFZo0aFJiai8B4zW5XLZWy5Hvc1a5mG2P/4PeVroRwCrkxOfH98qtc3xhGkI/vZ2RfoBBpaa6s7yMU0SMn/sLNAVmJWb0dr7OoVaLrcBC6LSs1lZLkcIaU1xx3mbqlS7YybratKFND8KMT5ZPajV7Urz9C8VgOHEsU/2DsQFQjkCiQSdqUDX6/TcUaK7KLdGNCXWiuVIz2IJ4b7Ytt9IZTKIO4Q0NFrslmeamx6OKo7yZkYn0Ye4yFUsvUHtig716rwlgdFgNNFYge5Tjpabnl6XVDaNzAc7Pa1urwhS3xsVl2ncPCbZqiWoOMajQYdmKN9VDyTIOLJoxyRmA2swNc9GerNZarvRcRtTo6u3NohQnm720xVF4Hk4+RcFWkf9cpQLeI9SVwGJu6XIu4KofmR/CjbsQognux5xfoYZrxlTULi0o8iEzp4enj25IlPbJPoTbTfirLYrVdLCZggHpKBQT9yWFrAs9TaE3FfUlxk70mfs4jPiRxEa2bIWOhrOriiUIs8IGruvK8t+GHr01jSMHt8wTgRP49SBHbMlNHam/5R8jb6J98CaVrTnj+YRi3bctvbPtFcm2qq7A0j1JgafTEA1P0BOGoDbILSryF3ozCaN8UVR936htZnxsJgFUrcP6sppM327APL3IJ7DF6bMaIkCDFaqGQQXyJmjFj11bmeDHM1KrEF3QivwSnEazF5cC00ris2+hug/yZvc3o6detk67OzNAtrTxyW5dQVooHBNfG2XQexou5hCa/OvZ/24JW7S/ELKToMGQG4buKmgAs4OQD1da7vC/ucqsmc/jbEHKnS1wtQR05Dt9+RUyfsAre0R9UIFr/Md/oxH9spHRNqYGoowkRXdgtuxEeVIc+CAVi/0k3tO6+1nexQdVjGhY4/OThIuKy9/8uX7tt7zRWTWlJz8jHBoDgOpu7jf+UmAHcvVB4fPIRBNN/kvfTChtXXQ7KzqdV/XU+f/4yM/9tXjZz9I9D94CU4cd40N/gAAAABJRU5ErkJggg==',
  },
  H2: {
    width: 116,
    height: 86,
    src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHQAAABWCAMAAAApIEIoAAAA/1BMVEXYqG1hYDKRo0D60G04TS9XMCRVamYuHx5jgX12mZTQYS3X6Np7kDmjPR6rQh6dYEH3sD390pUAAADDcTulVC+LRCxUJRvKai9wNSWYVjO2aDVFWjKHOybQiEvtxYnbizLmk0hiLSD1skJkKh2uRSJLYjRbKyDFmmb7zGOjPCCHmTvhjURxhzjHVyaPNB24d0jckzOnaUPVk1TvqEe7cTY8UjCSpTzIekLllzfkiTtkeTX7yl1xMR3opDtEHRc6HBgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD1pxr5AAAAQHRSTlP///////////////////////8A////////////////////////////////////////////////////////////EmMyQwAACL9JREFUeNrFmglb4soShnGWs96VdFcvSYaEkAgioiMKrvP//9Wtqu7OQlBR0dvzHMAAeVNVX39dHc5g+KoB98Xw/WOwJ6wA4OfFovg0aKHU5BdTH8+Kz4IOAaDwtHv4LKjLMT/pT4X6GD8ZWvw/oFxZKB4BPrGmILLLSBVqUvy+63oOAAWNo6ujy5uNcuOs/3El4N1QmN7ffx0DVFUeKppFmQqjN1lB6ndHCmP7/c/VdFOdn5/nBZkfgMMBv5hsh6V/YGLyqnoX9Lz6+0+YjvXl169f87tpUcCYqfBfpvahWh//wKH1e6Dw9x9wN9IPDw8beHi4vIQN+EB3QUFIfczUH/o90N9+wxxXq9XKgjHWgg1QvQOaWxi6UH8cY5pJhPlboH8QFHnG4APFNyHoI6oamTuhAwd17B/V69UrxpWeGpDGAYeQhNlCL56ADpjpoN/fMGV+2fMR5pTHbNaCql1MgmJNW1D9NnOAYDJQJPjicUZhOmSPiUICLyR+PNbvt8ECQ2XjJSTG3WPqPM8Dk5+rA0GHv2azCSP7fqcH1fExekMNfWN6u9lzzYrLeXLWj5RmCZVWB+hzse4LTf5iXoWimiWToudHJszKvDomER9X74eimDC392iGLKMFDKGdZVjphlHhGqEPIKRGzM7sF5jjm5tFjYX1/kvMqzsHKi5BkwUsVLaZ3UCYMPlHQoeACtYY6oJMMVHwOVByqGTSgYLN4WOhEekXJuCgE661fV2nNnhlkLjWTGYwQyg64iRZJBBFUWWrj4LibEmSBM4wvUzFiM/wbyFELqs9G5XXQiFykUKkZkhWMPtncZZUIBEscyE0fAw0m1uLbQNGi1mFWYE4SBKJZl9hwBIODsXGCMsndQjYNUvITBJMMHYnkdi78d1/q7g4g0hICX8BPgCcTRQ2LkiMeAgaJj8oVKcYmpVSCnyWNEBPFiCjqMUkSR0QCmnqYCpyzxYzjVubmhmo5vFgUEhHAP9CmMUWFOOrA2Qg/6UIKYWRjweC5ukNKCwpnt1BbQeKA48LR5X7aHgPqJ7PQUzOKswtUnGKBqZqcZXSmqgHglbZfI7zkeOMsKToC1FviGiZpnJf6stQmM8pFsMoTLOTbLZFlWlqbcLQCg4BbZ0bFgVEO4YS0jKUqC8a4ovQxzaT3MhuJTbMm0QnTkxSvBTrYJ/kRlkWPTFkQw0GgdQXDPEFqG7jOuRJS7pbvoRUA2+HAjPnbna08yzS+XbMVjhf0prc8lkND/bRUJYJFT0zQmI9VbJHvw36u07XzMrmTQa7ORaeyUtAXVPtVoS3QPMUp7tSWW2vvZEF8wW+R1oE9cp9oXG8Ayr6JtASVpZRHrBNYaZM8iqvDZigW9QWoY70Ou4vZ6JTt+15k7kwC+pY8BGwbwHJNaWFVyZd6FW8I71XW1TctHSqt3uqYmpdMg0iE9cbCu1y3Jk28cnVrppencRPQ2WGyexXds1MNOaEQ0MF6TVTjTTBIuLnoY5a+n0YTb0aI5dL0V67hZtD2Lyg5SqWT5LoAtH52omJattAy5Nvu9UbX5c11HUiMtIB0rRgoT1BKqplhIOoyMRoc1xjolrBrhWOe4G2oeUXLKsjAwfamiqqZXZoT/wXHmPmaIS7GiMow7l0VNmixqfEjLenTByznB2U3oY85YqK7oRU/K9xBYSOcdycj5TLMGpJyNym9VwlN2xBw6wZuOD5YHx95Y5D1Jye+qJ505+05SUSuCTq5vycqFTWimSEUK09laCn8Sml7+i27KT32zVNGGKf4Bs5ZbV2W7HTjTQFmnCk47GDYl1lHhFUEtRjgaD/KDuzYxBERFE66C/wKPWsy+Ppi+l0StCRSzAhrBXauv5BB2hZYqTlSdm3wZOTb/HpF3xruzcQu/oExUtLMb2bjgmLWnKipbuyMkB1A43jL7dXffXGJ7dxeU1QbCdtq/npeqGoL0JYAdMQ6siHmtDdF521Qy1O4zLGHO80BySiyI6+T3hVVK2VsrtuWh89vmTotIGKJMnnDloLGGNFppNSF0qaLbHgt2VFXsJTn2k1UnmOd6LdUIwUoZFObRuKGY4x2GFZxltCKgla3oJ263+kDK6mttN1qU5lxQ5oQpFGBLXUKFGKfawIvCrLnpAw86dlpTlGboKoY7cdAant9oTUezduQ2U+nyuZWdcT8loTMny0Yz2Nb+PTipZDdjyMUxhdS1X0WyI/Z+7ukHreRKrnNzcyc07I/xmf4dtd6ykerVyfIzG59GuDlsGRfGXbDa63wbu7/4wZ6o0wx0hvsLfq1JSpt/FRDwpFXrW7q5Zq/etwQIn6gIEHtkG2fGe+N2o0Qh/cZuLMKZr+ZVAv2XoXsNmA1tH5XTf5pBH3rqBunSHhZBEzvTsECyZoq1cbuB8QUW4iMVQGzfvMGsrfbKD1Pl+xmoXebDwzEsbIfDSvA9UXqEVDi52s4f53SoQaXKGtCFeXphcNFc2bVKw9SLEfNVh8mTPRJ5d6C8/U+t/0VUNUPIlx1NzgpSE0Wq28RvgwfvDC6JBk/XMwSMNlNLVt9fNgeVnYhKbbJprvKmnjmBi9ph+UnIjp0Qg7WLV2I8S8uLgwXk9a/vxJX20uw99b8Dl3N3GUunx42DB1RFKXmrGCTkSwwqVVWGeiOLim7a6Prsq6MxKTRro2xjMUu2NCF7MMVC1cz3KJA1vGUWT95kITs5aStaiL1cq2p0wLSxnAoKRerpfLNF0u+cshVKRc0KUsjfRXgk+e6EbqK2CCCLFfVJbL8NReJsBXVl8sl45ojBO1O9sRlgvfQm3QttAnjXYZPLwGjW3VTdkXNlD1J1HUJgwkrlNdT1x3MJEMsJ15jQpgpzaizpzocbegttM16HoIsUYldN/pNBdilbpgCYzxNur0Z3wGOqSPtOK1VF8jLbmPcLBt7w/lqF+tO5/Yf3/6VC/G1vHE3RX3R/oS8NlN8W4o26l4sjHdh7j//d59AHszDwD96P9L572wMP4HUQg5yQ0nqUgAAAAASUVORK5CYII=',
  },
  H3: {
    width: 122,
    height: 96,
    src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHoAAABgCAMAAADlypYrAAAA/1BMVEWpq1xtLR3Yn17VYjZocEM8TSuibELYb083JR3mzZ2MkTyHMh/YsIXx0GTklDdxmUJ7RR2Bcjz9/tMAAACHo0KGVTNxRixnPCi3hE9WeDuXZjqreUhYNiV5lkF2UzOkcT1qhz2CnEJPaDWMZ0eibTxviUFRRitJVy+JSitPLCGWdlFseTlMJxw6Ih23mGrLllVsZzV2kj52WUSLOiWvVizCjFDLZi6Qh03IpnKqSS65kldcgT16ZkqCXUKniWXadDMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD1u2AIAAAAQHRSTlP/////////////////////////AP//////////////////////////////////////////////////////////l+yu0wAAD5xJREFUeNrFWgd727gSlOTuJHf3ngiABEGIReyMunv7///qzQIgJac6Oed7PLezYg12dnZ2AXI0/b9do/d6I1WZbxuumPwz0JxJXJmqv4JmHX3NuOTqD0Brdnp15eNa+j77AkAgasH4RnV/gHAeEq5kuGToX12x16+Caca7YvMHcs0QKS7OGdNccLZc+vrwZT4HEaqYqneH5qEPQC6UUgIXF/J2udzDCDYjndUFf3doDo5Drmq6FMHzcLJchnvoueV/07w3tGLhlb8Mda26rvsMaLmcLP2rJR/4ntsVbo4L9a7QYFqGoY/0GpnRMpZ+GEo/LNLULG1Oi1Cbx2zDj4v3hIa0pDwNff/2dnm1vJ1MqMKuQiaXsvXanPimWHnWNI+bx416P2hB9YRk+ygvBG9KOzxFAk7DUK+9KC8qx3fWZJl+R0tRbE6ljMsnePOBLywkbznV68vLgvH0ZjKdXs6y+81Svx+0IO8MUdUESfAmbJ/ivwqhPW8lmB4l99Pp/f3kkz/J3g1aVDKUc4oyNHiQ21VoI6fr9nRVCrbyvFFU3I8u/rv49G7QgvIMuqmwLZ4Jfm4TgMhvWcfV2ku8UXw/ufjv6N2gOTOmfXpqQrbggNTkbDKsKuR7qbi4RNTeY6aXnzK5eR9o9ISKoTOYSLl0EpPicw0/VVUlqY+FSnt0FZvNo9ab4/eB5kCWjGy0h8ZPsv5soMV4PA99Ka/4Cnx7XqKLR9jZ6l2gqaLnwJo7TVGKDTKwBesk+0ey8XgsV2sTttemqxUWEbTtv4WuwejclJYTtJGWODfQ3V+zT58m4y2UsAxN2InFp2/xNP096DTY022NLByKyZef7XW+++vTp8uOo4tcLeVlcpzA1xy6t06Tchr8TtTARl8ozGhgLFTKHjnkDlpgWfJuq5CMcLnUeZ7HceziphVEafxbhKdlGRR9YZFryp7vmbLI3e7l+vr65QWd25cwtTI+jnPv1RWVP8r5N6HLFGGnJZDNABr6vYkyCZk5usfXVfby8vKXLubUU5ZZGUd5HJmgWxd95AV4o1/LdZo+lIoza2R+iCZNyKiyUz/73Eddq+rl+kWcM6JjuWQ8j2LAtl6yZYnT2zqJczRVgo+jn0OX0zIgtrVp0+jTklWWb6lDP6u3Ytt9Pu+q3Tk/ejna1SI0bQwLW0We/vBBegmrLnutU+jTFPBe/lPoIrXIZv4E+BzvycK+WaG2tncv1Xm1G9+ZXN/VKrNtJZRcR+1KVmw0qjS0NvJGIwMenERpFP+Y8JS4DgwySZubBVSc9Q5K9l1vd3dbcXS9HYvd9VbMRc2M/q4oITz2RpfjNlbCyHzkBJevcy9N0x9BRwg4CNLCKozZ0JkxklPXtML6Q7Xdiru7o6r7XKnPiissjMYnkkTFoXK+21Xj1SB0WkMSQQfld6HLsowIuaQ8G7qpdFllxC1tjwzDK96Nx2IsxK6qa1i5hQ5Zm4VZy1mLdJ9Njq6vdxY7Srzcyh61Ni2/BR205210TNBo/FpXXNtUg3Nr3nPZN8x6LLY1pNaJ7VZR86SNkGxjJtsVqqqYT65fdvNr4cUtoKN8qPYozQ/QLXSbTlvUgRfFYJvwUp2mjm1mEo3pDCq3Y4ruqrqrd915hwUI2gSxLDxleSMBkySfdy8v18fqiMecU7TRocvkZT516A7aS635whQCzTkv09RQTsTbwt7e3VlbwQKEqOtOVDW4HnNNYYd+/phHeRQlSaJ2qDg4Tsd5e4iaGL9ZJ0HcHkAXFngdUSEEbUoepDVg25ag5ZzdTc7OLnZYBHhHtutOqQqeo8dCQxL46T8UMFG7/ufo6OW6gva53lsqBqgoj3p/HaDLNjJ+761ju7g18a6DVYUyNY7GxmcXZ2dnRxVq12y+OvBMRDNeiywMsyxrc9s1k0TfHd1dzz8cInsxCXxgPmpTC90evL42L/8d4V+mq1jjw9AutkdHR2dHH8+2oZkPfa1AcwVesqeM0rDw8weKKiH0VSfGneIVW2uurZvnkFsSx+thLQFBp0OLx9/auNvjdu3FadzGgF5pIN8Cd4KPrUk8GadgfMybjETfLBY3od8c520eW1JX54Kh+mA5R5WrsWgNh1/vKz2djk6CII4c4dZ1k8fm+fkR61xjJSZwDv+6A99Hd1vjcNmp6WVN38KbJry/XYRN265avJfXjpUWVbVjf+2Orj+0fboHrYPTOChHU2A/BHESDeCrZjQa3TZmzotW8UqvGOxr++EDbETK6g5SR8IlB9OL24Xv3xv4Z5Rd05w2be5dig7ZENtx9bK73l2z9YHKAYvMxkF6Mh0V5F8I/KGXX1Ai6sXoMR/Z/CMUMhaeZdRLxOnHswmwV2HWAHq0sHEvcIXhYuIj9LjtKmhQwfN2gL7bxq9LLIiMZxajMkgtONZD6Enebh4fH5ub4zbpR7w2PtbZ7UWj/7Mag/fJmVi1MknuiWoH/fF25IfPZiENtgerRHcFr8a762qrjPZsI4liQJs2QYSflw+BvSK8YhaWk/E2z8fJvi7b5uLi4+rviFdHBI13WEc3FvX29paybZ3uPsyYwMzQjgtPb7vteMzXhyXmcA3h03M0KqyBAo/jIePe8WO+h47ydHFxcbHKMeV/AJk0B6yxups89CGMUROabJPZZSg8rICPY0Cv2rYdNBQnXhDbgE/StKC6VgUv9+BeP89G+9UmwXGQf7y4aYM8WS0Wg1W0FHiWNQY5fKbttpRLX/iLiRY3MTyciqcXWBysCTgtylIpZSxFVRBRUSiT8/jhlSiGMQNyw8wX5yWiXw22lEQ3AG+gspERXJhNJlDj6DbkIstW5Zje1L4hogrcLFAUnFto0xl5hcDNgLKGFJIDbIdBMxYUENxcLNLjg3l3nSdR449uPy4wnPmTyWTJm0WDFGfZ06r8UFDhImKrrrRMH4DLB+iZNKM+Bm+nN+h/jzwavRqt4YZ59Hrczh/95vmm8TmdaGEyfcrQzXS20U9CwJLWaEuR0VZQqKI00Ez00LMZjVUFJ8GdpA8k9vyLcf771yjyJ7bEMFPN/DlvwieEjE8y+NB3VJfqJC2xMbbzHredSwJYzoh1LspCFKnVmxf9GJGEcGmpuMHl399j340+avpJk4VwGWN1mZn3gpKLQpmI6bKEI2yeEbahHa8WVOkP5DoHhZ1EX65ktE8F9h3ejQ94mCnV+YIg72Fw91CeLkySC/PejJsDXub6tQB0wyh0JF3QjBKUtNI8OMhx1ENH3yEDRnRM1T2iaIF/b+bI7GmzUVBRgfFRuNl+wwdoPkc7kjPaSIN2ZF0ROtEeBV9D5N/DhuXd+EuMDSjz5+dnot1knNfFiRJKacc1LYH30DPIbDaf4UNiCVIR9Elp20oUfxkduIe9fQvay4l0UD0x+5Rms3nKNpwOXTDU1GCUDZeDVhQu/pM0889mTGHUUypNnblHh8UEzORwwH09b+Kf3pCrL+7JXjYbhEzTsq1kLZUbck1t2bEQSaaNlaZkI+WCSK90UQYnthwfvP0oHVHa8/1qzE/RoIAouYGvADcz1d0jk6a1ZO5nzrseupLu+IBOqbjUQlqXKVRZFtZjwHze6y3/iu/44BfrHDneuIgNsNnK0Hduh0l8q3toErxWiilVS2RaYmPpHA6GexIMPXVItZd8kWXHO20i4hWZSUbIfREbknXN7W9oAdNDaFyaSz6HrYBvNgO4NMstgtIOE/nXdfX6FyQCGNeJzh5pYgXXegAmu6JPEhyuAZpuE2EjD3VzphjQJcZcaH5OoesCvkt1Hh9Ye6/oA2zKROR6k701Ywd165vYoXCB8UUZ0vfQtVsYUKWC0BSfYyVw9tmcWW2o1OgtehUm/i85SHqfmFS5HBtkM9KZN9cW1hTbfuMzLI8yYdBAlp7RZc4UUOdliXHhOAiS6FuWEhmqjVWXKR+cmvGn55A75IFtqzIHbc3VylwxOXcnCqB8Lh08B3RakNhphsuTVw4K6m3AdOJVHEJnmeb9btkETMjqYLtXCzJvs8WBvAkanRTpJmTJ5qanFmmpCmMy8Tp41bJjGm4MLv6FFbGDo3CthWlub9AZ7EPors+NkaH5E7gacg/krMls3PBXmiZS53BDN4nWLsc0+VCWe1WzQWWafk9B86+gp1YYzEjQQkvbyRD8YoHwUWr426KEuRvshwebc5djGq5Ks+6+oA5KWltAw7X5sX4FzU0tOLulv4Sjz6mZzdgm4/DZObGAP4XBlWaGo1ExyYMHW09lel70HkLwfYckpvfIFlq9PkuhTatlu5fI3MwuM0s8rhkj/9ewt2LvcOZ6SBX4UKKvYcH7ejFOIvoUC1Nbw/3W4RiH7pBax3XY0lBuJD4nBmZ8NrQAGttTB1ymf5fmDxV3UuXmIIQitxISPHNOYpbxjcOrzpwG8WovFOpnZGoU88x0F9NXEDr4NWd7VE1F6oZMbgpoEBl3xok1adHTrr5zZGc7HJZW7Xs6sClkEh5ehc1Ae5IVtGOh80zQbwrZ2dF+2WYZ4ikz4Sruslx//7TQyM2sXA4qBelzTVVO52noadZhDO1IshLDkKltpEO/4GrjN9zBUkzdD49na5tz4y4aw6IVnNbUXHhIaUQCYO2M2cmdi0MwxnqNG7wnTCouydxss352Mtw5wkW2GDU2bttZhBnW51Tj4WxOR9W9AZmg+d6NXeLgotqKu+7eeBRvZyhMyMC2q2BmewKxmy9wmhk19L4YbKBK2KoSTtiKb7Rpn995fOHbdwFqM6qD8GcbtkBlw9xhrOjnlOwZhuxZeCBGxt2Eb7XCbQ2rem9eb77tYgLRNOY4yUobtqlwGp7BuRmihmFAsN5A+gU4H+l+9Rabc8TNQROAP5ptAsiWTUZ7htdu7fzQGTV34PWv391TnO1rxWHQYa3ZL8jsiTYN+1ecqodQHTwX3W/dWFRD1VT9D8ZiZtRU5HzeM876ttMD9wHz74f8s3uaneLOAPke2lkc9TJpT617ZDcB7TtV3f2LO7m1qpU1o4Ph0mLPTNB26LLk0uH0m6h+87MKHZUI72/B8E3mGtucuakGX5pH9aotC/XzJ0Te+CDQ0JAq/vzR1xac2Wzgs2m0GhQmlHrTkylvffzJ3WVEnM3zYtEPQb2YrV/auN/8rNubH/oaNqibpnnO+AG0iVOYzgj4Nz9k9wuPutU99mOTbUTfksUgMWHGoPrPPFHZY5sWetAbD7L8xx7mFPxg22gJ5/tJl/N6+segkXFzO2XYoR36h1Bq+ieh97GbxxtNn7K6rn/5fX7r6VnRh90bSPc77/KbD+66rNtiVr/3Hr/7zHAnXK7fbiHv97hyLSr+S3X8nk9K1+pfAE+n/wMzMkmx0CkMgQAAAABJRU5ErkJggg==',
  },
}
const hsl = (hue, saturation, lightness) => `hsl(${hue} ${saturation}% ${lightness}%)`

// The dark scheme lifts each ramp until its outline holds 3:1 on the dark tile. Blue and violet hues
// are dark at any lightness, so they rise most: the mock's single ramp left 218 and 240 near invisible.
const DARK_OUTLINE = { 8: 58, 32: 44, 52: 40, 78: 40, 118: 40, 150: 40, 172: 40, 196: 44, 218: 54, 240: 60, 266: 58, 292: 54, 318: 52 }

/** The colours of one ant in one scheme (`light` | `dark`), by grid character, plus `tile`. The ramp
 *  `o d m l h` runs darkest first; yellow-greens lose a little lightness in light so they do not glare. */
export function antPalette({ queen, hue }, scheme) {
  const sat = queen ? 64 : 62
  const dark = scheme === 'dark'
  const glare = !dark && hue >= 45 && hue <= 90 ? -4 : 0
  const base = dark ? DARK_OUTLINE[hue] : 19
  const lightness = dark ? [base, base + 10, base + 19, Math.min(base + 28, 90), Math.min(base + 36, 94)] : [19, 34, 50, 64, 79]
  const saturation = [sat - 12, sat - 4, sat, sat + 6, sat + 12]
  const [o, d, m, l, h] = lightness.map((value, step) => hsl(hue, saturation[step], step ? value + glare : value))
  // The tile: a light or dark tint of the ant's own hue; the queen's is gold.
  const tile = queen ? (dark ? hsl(45, 45, 16) : hsl(45, 80, 88)) : dark ? hsl(hue, 36, 16) : hsl(hue, 50, 88)
  return { o, d, m, l, h, tile, ...ANT_INKS.shared, ...ANT_INKS.A }
}

/** Both schemes at once, for drawing: each colour a CSS `light-dark()` pair that follows the host's
 *  `color-scheme` (set on the root element by the theme, in both shells). */
export function antColours(identity) {
  const light = antPalette(identity, 'light')
  const dark = antPalette(identity, 'dark')
  return Object.fromEntries(
    Object.keys(light).map((key) => [key, light[key] === dark[key] ? light[key] : `light-dark(${light[key]}, ${dark[key]})`]),
  )
}
// </ant-sprite-palette>

const EMPTY_SCENE_IDS = ['H1', 'H2', 'H3']

/** Pick one of the three empty-state scenes (`H1`–`H3`) from a unit roll (default `Math.random()`). */
export function pickEmptyScene(roll = Math.random()) {
  const value = Number.isFinite(roll) ? Math.min(Math.max(roll, 0), 1) : 0
  const index = Math.min(EMPTY_SCENE_IDS.length - 1, Math.floor(value * EMPTY_SCENE_IDS.length))
  return EMPTY_SCENE_IDS[index]
}

addStyles({
  antTile: ({ width, height, mini }, background, positioned = false) => ({
    ...(positioned ? { position: 'relative' } : {}),
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: `${width}px`,
    height: `${height}px`,
    borderRadius: mini ? '50%' : RADIUS,
    background,
  }),
  antDoneMark: (compact) => ({
    position: 'absolute',
    top: '-3px',
    right: '-3px',
    display: 'block',
    pointerEvents: 'none',
    ...(compact ? { width: '12px', height: '12px' } : { width: '16px', height: '16px' }),
  }),
  antRetired: { opacity: 0.5, filter: 'grayscale(0.88)' },
})

/** CSS px per cell (at full resolution) and the tile around the sprite, per place an ant is drawn. */
export const ANT_SIZES = {
  board: { scale: 0.5, width: 32, height: 28 },
  members: { scale: 1, width: 50, height: 44 },
  hub: { scale: 1.5, width: 76, height: 64 },
  chip: { scale: 0.5, width: 14, height: 14, mini: true },
  colony: { scale: 0.5, width: 22, height: 18, bare: true },
  colonyLarge: { scale: 1, width: 44, height: 36, bare: true },
  colonyQueen: { scale: 1.5, width: 66, height: 54, bare: true },
}

/** A Member's pose: retired once killed, still on a closed Swarm or when done, walking while working,
 *  resting otherwise. Views that show only identity draw the `still` pose. */
export function antPose(member, status, options) {
  if (isKilledMember(member, status)) return 'retired'
  if (options === true || options?.closed === true || options?.swarmState === 'closed') return 'still'
  if (status?.replay_state) {
    return status.replay_state === 'done' ? 'still' : status.replay_state === 'working' ? 'working' : 'resting'
  }
  if (status?.status === 'done') return 'still'
  return status?.status === 'working' ? 'working' : 'resting'
}

/** Whether a state-bearing ant carries the completion tick mark: projected or historical done, never retired. */
export function antDoneMark(member, status) {
  if (isKilledMember(member, status)) return false
  if (status?.replay_state) return status.replay_state === 'done'
  return status?.status === 'done'
}

/** Tone of the corner tick mark on a state-bearing ant: `'done'`, `'closed'` (closed-Swarm Lead), or `null`. */
export function antMarkTone(member, status, options) {
  if (isKilledMember(member, status)) return null
  const closed = options === true || options?.closed === true || options?.swarmState === 'closed'
  if (closed && (isLeadMember(member) || isLeadMember(status))) return 'closed'
  return antDoneMark(member, status) ? 'done' : null
}

const FRAME_OF_POSE = { resting: 'rest', retired: 'idle', still: 'idle' }

const pathsByGrid = new WeakMap()
/** One SVG path per grid character, partitioning its cells into disjoint axis-aligned rectangles. */
function antPaths(grid) {
  const cached = pathsByGrid.get(grid)
  if (cached) return cached
  const rows = grid.length
  const cols = grid[0].length
  const seen = new Uint8Array(rows * cols)
  const parts = Object.create(null)
  const order = []
  for (let y = 0; y < rows; y += 1) {
    const row = grid[y]
    const rowOff = y * cols
    for (let x = 0; x < cols; x += 1) {
      if (seen[rowOff + x]) continue
      const ch = row[x]
      if (ch === '.') continue
      let endX = x + 1
      while (endX < cols && row[endX] === ch && !seen[rowOff + endX]) endX += 1
      let endY = y + 1
      while (endY < rows) {
        const nextRow = grid[endY]
        const nextOff = endY * cols
        let ok = true
        for (let cx = x; cx < endX; cx += 1) {
          if (nextRow[cx] !== ch || seen[nextOff + cx]) {
            ok = false
            break
          }
        }
        if (!ok) break
        endY += 1
      }
      for (let cy = y; cy < endY; cy += 1) seen.fill(1, cy * cols + x, cy * cols + endX)
      const seg = `M${x} ${y}h${endX - x}v${endY - y}H${x}z`
      if (parts[ch]) parts[ch].push(seg)
      else {
        parts[ch] = [seg]
        order.push(ch)
      }
    }
  }
  const entries = order.map((cell) => [cell, parts[cell].join('')])
  pathsByGrid.set(grid, entries)
  return entries
}

const coloursByAnt = new Map()
const fillStyleByValue = new Map()
const Z_FILL_STYLE = { fill: 'var(--ui-text-secondary)' }
const antColourKey = (identity) => (identity.queen ? 'queen' : String(identity.hueIndex))
const coloursOf = (identity) => {
  const key = antColourKey(identity)
  let colours = coloursByAnt.get(key)
  if (!colours) {
    colours = antColours(identity)
    coloursByAnt.set(key, colours)
  }
  return colours
}
const fillStyleOf = (cell, colours) => {
  if (cell === 'z') return Z_FILL_STYLE
  const fill = colours[cell]
  let style = fillStyleByValue.get(fill)
  if (!style) {
    style = { fill }
    fillStyleByValue.set(fill, style)
  }
  return style
}

const tileStyleCache = new Map()
const cachedAntTile = (spec, background, positioned = false) => {
  const key = `${spec.width}x${spec.height}:${spec.mini ? 1 : 0}:${positioned ? 1 : 0}:${background ?? ''}`
  let style = tileStyleCache.get(key)
  if (!style) {
    style = S.antTile(spec, background, positioned)
    tileStyleCache.set(key, style)
  }
  return style
}

const pathElByGrid = new WeakMap()
const svgByGrid = new WeakMap()
function cachedAntSvg(grid, key, colours, cellScale, retired) {
  let svgs = svgByGrid.get(grid)
  if (!svgs) {
    svgs = new Map()
    svgByGrid.set(grid, svgs)
  }
  const svgKey = `${key}:${cellScale}:${retired ? 1 : 0}`
  let svg = svgs.get(svgKey)
  if (!svg) {
    let byCellFill = pathElByGrid.get(grid)
    if (!byCellFill) {
      byCellFill = new Map()
      pathElByGrid.set(grid, byCellFill)
    }
    const entries = antPaths(grid)
    const pathEls = new Array(entries.length)
    for (let i = 0; i < entries.length; i += 1) {
      const [cell, d] = entries[i]
      const fillStyle = fillStyleOf(cell, colours)
      const pKey = `${cell}:${fillStyle.fill}`
      let el = byCellFill.get(pKey)
      if (!el) {
        el = h('path', { key: cell, d, 'data-cells': cell, style: fillStyle })
        byCellFill.set(pKey, el)
      }
      pathEls[i] = el
    }
    const [columns, rows] = [grid[0].length, grid.length]
    svg = h(
      'svg',
      {
        viewBox: `0 0 ${columns} ${rows}`,
        width: columns * cellScale,
        height: rows * cellScale,
        shapeRendering: 'crispEdges',
        style: retired ? S.antRetired : undefined,
      },
      pathEls,
    )
    svgs.set(svgKey, svg)
  }
  return svg
}

const ANT_STEP_MS = 250
const reducedMotion = () =>
  Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)

const currentDpr = () => {
  const ratio = typeof window !== 'undefined' ? Number(window.devicePixelRatio) : 1
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1
}

/** The one ticker every walking ant follows: frame 0 or 1, stepped through `ctx.setInterval` only while
 *  an ant walks, the pane is on screen and motion is not reduced. Walking ants hold frame 0 otherwise. */
function createAntTicker(ctx, store) {
  const listeners = new Set()
  let frame = 0
  let stop = null
  let disposed = false
  const notify = () => {
    for (const fn of [...listeners]) fn()
  }
  function sync() {
    const reduced = reducedMotion()
    const run = !disposed && listeners.size > 0 && paneOnScreen(store.get()) && !reduced
    if (run && !stop) stop = ctx.setInterval(step, ANT_STEP_MS)
    if (!run && stop) {
      stop()
      stop = null
    }
    if (reduced && frame) {
      frame = 0
      notify()
    }
  }
  function step() {
    if (reducedMotion()) return sync()
    frame ^= 1
    notify()
  }
  ctx.onDispose(store.subscribe(sync))
  ctx.onDispose(() => {
    disposed = true
    sync()
  })
  return {
    frame: () => frame,
    subscribe(fn) {
      listeners.add(fn)
      sync()
      return () => {
        listeners.delete(fn)
        sync()
      }
    },
  }
}

const stillTicker = { frame: () => 0, subscribe: () => () => {} }

const MARK_TICK_INK = 'var(--ui-bg-chrome)'
const makeDoneMarkSvg = (compact, tone = 'done') => {
  const isClosed = tone === 'closed'
  const discFill = isClosed ? 'var(--ui-text-secondary)' : 'var(--ui-green)'
  return h(
    'svg',
    {
      ...(isClosed ? { 'data-ant-closed-mark': '' } : { 'data-ant-done-mark': '' }),
      'aria-hidden': 'true',
      viewBox: '0 0 16 16',
      width: compact ? 12 : 16,
      height: compact ? 12 : 16,
      fill: 'none',
      style: S.antDoneMark(compact),
    },
    h('circle', { cx: 8, cy: 8, r: 8, fill: STAGE_BG, style: { fill: STAGE_BG } }),
    h('circle', { cx: 8, cy: 8, r: 6.5, fill: discFill, style: { fill: discFill } }),
    h('path', {
      d: 'M4.8 8.3L7.1 10.6L11.3 5.6',
      fill: 'none',
      stroke: MARK_TICK_INK,
      style: { fill: 'none', stroke: MARK_TICK_INK },
      strokeWidth: compact ? 2.2 : 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}
const DONE_MARK_STANDARD = makeDoneMarkSvg(false, 'done')
const DONE_MARK_COMPACT = makeDoneMarkSvg(true, 'done')
const CLOSED_MARK_STANDARD = makeDoneMarkSvg(false, 'closed')
const CLOSED_MARK_COMPACT = makeDoneMarkSvg(true, 'closed')

/** The ant of Member `name` on its tile, in `pose` (`working` | `resting` | `retired` | `still`), at one
 *  of ANT_SIZES. Every Swarm draws style A. Decorative: the Member name sits next to it. */
export function Ant({ name, pose = 'still', size = 'members', swarm, markTone, done = false }) {
  const board = React.useContext(BoardContext)
  const ticker = (pose === 'working' && board?.ants) || stillTicker
  const step = useSyncExternalStore(ticker.subscribe, ticker.frame)
  const spec = ANT_SIZES[size] ?? ANT_SIZES.members
  const identity = antIdentity(name)
  const key = antColourKey(identity)
  const colours = coloursOf(identity)
  const frame = pose === 'working' ? (step ? 'walk2' : 'walk1') : FRAME_OF_POSE[pose] ?? 'idle'
  const who = identity.queen ? 'queen' : 'worker'
  const fullGrid = spec.mini ? ANT_GRIDS.mini[who] : ANT_GRIDS[who][frame]
  const dpr = currentDpr()
  const useFallback = Math.abs(spec.scale * dpr - Math.round(spec.scale * dpr)) >= 1e-6
  const grid = useFallback ? antFallbackGrid(fullGrid) : fullGrid
  const cellScale = useFallback ? spec.scale * 2 : spec.scale
  const resolvedTone = pose === 'retired' ? null : (markTone ?? (done ? 'done' : null))
  const compactMark = spec.width <= 24
  const markEl =
    resolvedTone === 'closed'
      ? compactMark
        ? CLOSED_MARK_COMPACT
        : CLOSED_MARK_STANDARD
      : resolvedTone === 'done'
        ? compactMark
          ? DONE_MARK_COMPACT
          : DONE_MARK_STANDARD
        : null
  return h(
    'span',
    {
      'data-ant': identity.queen ? 'queen' : `hue-${identity.hueIndex}`,
      'data-ant-style': 'A',
      'data-ant-pose': pose,
      'data-ant-frame': frame,
      'aria-hidden': 'true',
      style: cachedAntTile(spec, spec.bare ? undefined : colours.tile, Boolean(resolvedTone)),
    },
    cachedAntSvg(grid, key, colours, cellScale, pose === 'retired'),
    markEl,
  )
}

// == Plan model ===================================================================================
//
// One pure function, exported by name, that turns a Plan, the Overview rows and the roster into
// threads, tasks and their derived states. The Overview's Plan readers stay with the Overview.

const PLAN_TASK_STATES = new Map([
  ['done', 'Done'],
  ['review', 'In review'],
  ['working', 'Running'],
  ['needs_attention', 'Needs attention'],
  ['idle', 'Stopped'],
  ['queued', 'Up next'],
])

const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function safePlanText(value) {
  try {
    const text = planText(value)
    return typeof text === 'string' ? text : ''
  } catch {
    return ''
  }
}

function namedPlanText(record) {
  for (const key of ['title', 'label', 'name', 'id']) {
    if (typeof record[key] === 'string') return record[key]
  }
  return null
}

function threadStateOf(tasks) {
  if (tasks.some((task) => task.status === 'needs_attention')) {
    return { state: 'Needs attention', stateKey: 'needs_attention' }
  }
  if (tasks.some((task) => task.status === 'working' || task.status === 'review')) {
    return { state: 'Moving', stateKey: 'moving' }
  }
  if (tasks.length > 0 && tasks.every((task) => task.status === 'done')) return { state: 'Done', stateKey: 'done' }
  if (tasks.some((task) => task.status === 'idle')) return { state: 'Stopped', stateKey: 'stopped' }
  return { state: tasks.some((task) => task.status === 'done') ? 'Queued' : 'Not started', stateKey: 'queued' }
}

function memberThreadOf(threads, name) {
  const open = threads.find((thread) => thread.tasks.some((task) => task.owner === name && task.status !== 'done'))
  if (open) return open
  return threads.find((thread) => thread.tasks.some((task) => task.owner === name)) ?? null
}

/** Turn a Plan, Overview rows and roster into threads, tasks, totals and per-Member threads.
 *  Each thread carries `structured` (boolean: `true` for a `tasks` list or `goal`, `false` for label-only). */
export function planModel(plan, overviewRows = [], roster = [], fallbackGoal = '') {
  const source = isPlainRecord(plan) ? plan : {}

  const rosterByName = new Map()
  if (Array.isArray(roster)) {
    for (const entry of roster) {
      if (isPlainRecord(entry) && typeof entry.name === 'string' && entry.name && !rosterByName.has(entry.name)) {
        rosterByName.set(entry.name, entry)
      }
    }
  }

  const statusByName = new Map()
  if (Array.isArray(overviewRows)) {
    for (const row of overviewRows) {
      if (isPlainRecord(row) && typeof row.name === 'string' && row.name && !statusByName.has(row.name)) {
        statusByName.set(row.name, row.status)
      }
    }
  }

  const ownedMembers = new Set()
  const matchOwner = (raw) => (typeof raw === 'string' && rosterByName.has(raw) ? raw : null)
  const makeTask = (title, rawOwner, threadIndex, threadId) => {
    const owner = matchOwner(rawOwner)
    if (owner !== null) ownedMembers.add(owner)
    const rawStatus = owner === null ? 'queued' : statusByName.get(owner)
    const status = PLAN_TASK_STATES.has(rawStatus) ? rawStatus : 'queued'
    return { title, owner, threadIndex, threadId, status, state: PLAN_TASK_STATES.get(status) }
  }

  const parseTaskEntry = (rawTask, threadIndex, threadId) => {
    if (rawTask === null || rawTask === undefined || rawTask === '') return null
    if (!isPlainRecord(rawTask)) {
      const title = safePlanText(rawTask)
      return title ? makeTask(title, null, threadIndex, threadId) : null
    }
    const owner = matchOwner(rawTask.owner)
    const named = namedPlanText(rawTask)
    let title
    if (named !== null) title = named
    else if (rawTask.title !== null && rawTask.title !== undefined) title = safePlanText(rawTask.title)
    else if (owner !== null) title = `@${owner}`
    else if ('title' in rawTask || Object.keys(rawTask).length === 0) title = ''
    else title = safePlanText(rawTask)
    if (!title) {
      if (owner === null) return null
      title = `@${owner}`
    }
    return makeTask(title, owner, threadIndex, threadId)
  }

  const rawGoal = source.goal
  const goal = {
    title: safePlanText(rawGoal) || safePlanText(fallbackGoal),
    summary: isPlainRecord(rawGoal) ? safePlanText(rawGoal.summary) : '',
  }

  const threads = []
  const tasks = []
  const pushThread = (title, threadGoal, rawTasks, dropIfEmpty = false, structured = false) => {
    const index = threads.length
    const id = `thread-${index}`
    const threadTasks = []
    if (Array.isArray(rawTasks)) {
      for (const rawTask of rawTasks) {
        const parsed = parseTaskEntry(rawTask, index, id)
        if (parsed) threadTasks.push(parsed)
      }
    }
    if (dropIfEmpty && threadTasks.length === 0) return
    for (const parsed of threadTasks) tasks.push(parsed)
    const done = threadTasks.filter((task) => task.status === 'done').length
    const { state, stateKey } = threadStateOf(threadTasks)
    threads.push({
      id,
      index,
      title,
      goal: threadGoal,
      tasks: threadTasks,
      state,
      stateKey,
      done,
      total: threadTasks.length,
      structured: Boolean(structured),
    })
  }

  const rawThreads = source.threads
  if (Array.isArray(rawThreads)) {
    for (const rawThread of rawThreads) {
      if (rawThread === null || rawThread === undefined || rawThread === '') continue
      if (!isPlainRecord(rawThread)) {
        const title = safePlanText(rawThread)
        if (title) pushThread(title, '', null)
        continue
      }
      const threadGoal = safePlanText(rawThread.goal)
      const hasTaskList = Array.isArray(rawThread.tasks)
      const named = namedPlanText(rawThread)
      let title
      if (named !== null) title = named
      else if (rawThread.title !== null && rawThread.title !== undefined) title = safePlanText(rawThread.title)
      else if (hasTaskList || threadGoal) title = ''
      else title = safePlanText(rawThread)
      if (!title && !threadGoal && !hasTaskList) continue
      pushThread(title, threadGoal, rawThread.tasks, !title && !threadGoal, hasTaskList || Boolean(threadGoal))
    }
  } else if (isPlainRecord(rawThreads)) {
    for (const [key, value] of Object.entries(rawThreads)) {
      pushThread(`${key}: ${safePlanText(value)}`, '', null)
    }
  }

  const rawTasks = source.tasks
  if (isPlainRecord(rawTasks)) {
    for (const [key, value] of Object.entries(rawTasks)) {
      const title = safePlanText(value)
      if (title) tasks.push(makeTask(title, key, null, null))
    }
  } else if (Array.isArray(rawTasks)) {
    for (const rawTask of rawTasks) {
      const parsed = parseTaskEntry(rawTask, null, null)
      if (parsed) tasks.push(parsed)
    }
  }

  for (const [name, entry] of rosterByName) {
    if (name === LEAD_NAME || entry.role === 'coordinator' || ownedMembers.has(name)) continue
    tasks.push(makeTask(`@${name}`, name, null, null))
  }

  const totals = { done: 0, review: 0, working: 0, needs_attention: 0, idle: 0, queued: 0, total: tasks.length }
  for (const task of tasks) totals[task.status] += 1

  const memberThreads = new Map()
  for (const name of rosterByName.keys()) memberThreads.set(name, memberThreadOf(threads, name))
  const threadOf = (name) => (typeof name === 'string' ? (memberThreads.get(name) ?? null) : null)

  return { goal, threads, tasks, totals, memberThreads, threadOf }
}

// == Full-history loader ==========================================================================
//
// Loading the whole Board once, shared by the Board's search and the Graph tab. Its pure merge
// helpers live here, exported by name; its slot in the store and its reset on a profile,
// connection or Swarm switch belong to createSwarmBoard (Shared).

const isCompleteRanges = (ranges) => ranges.length === 1 && ranges[0][0] === 0

/** Merge sorted disjoint closed integer ranges with `interval`; adjacent ranges (`next[0] <= cur[1] + 1`) join. */
export function mergeRanges(ranges, interval) {
  const items = []
  for (const range of [...(ranges ?? []), interval]) {
    if (!Array.isArray(range) || range.length < 2) continue
    const lo = Number(range[0])
    const hi = Number(range[1])
    if (Number.isFinite(lo) && Number.isFinite(hi)) items.push(lo <= hi ? [lo, hi] : [hi, lo])
  }
  if (!items.length) return []
  items.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = [items[0]]
  for (let i = 1; i < items.length; i += 1) {
    const cur = merged[merged.length - 1]
    const next = items[i]
    if (next[0] <= cur[1] + 1) cur[1] = Math.max(cur[1], next[1])
    else merged.push(next)
  }
  return merged
}

/** The contiguous coverage interval of one `detail` snapshot (`0` means down to the start of the Board). */
export function detailRange(detail) {
  if (!detail) return null
  const messages = detail.messages ?? []
  if (!messages.length) return !detail.olderAvailable ? [0, 0] : null
  return [detail.olderAvailable ? messages[0].seq : 0, messages.at(-1).seq]
}

/** Merge two Board message lists ascending by `seq`, deduplicated with `incoming` winning on equal `seq`. */
export function mergeBoardMessages(existing, incoming) {
  const bySeq = new Map()
  for (const message of existing ?? []) bySeq.set(message.seq, message)
  for (const message of incoming ?? []) bySeq.set(message.seq, message)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/** Merge `detail`'s messages and coverage into `history`, keeping loader flags when Swarm ids match. */
export function mergeDetailIntoHistory(history, detail) {
  if (!detail) return history ?? null
  const matching = history?.id === detail.id ? history : null
  const messages = mergeBoardMessages(matching?.messages, detail.messages)
  const ranges = mergeRanges(matching?.ranges, detailRange(detail))
  const complete = isCompleteRanges(ranges)
  if (matching) {
    return {
      ...matching,
      messages,
      ranges,
      complete,
      stopped: complete ? null : (matching.stopped ?? null),
    }
  }
  return {
    id: detail.id,
    token: null,
    messages,
    ranges,
    loading: false,
    complete,
    stopped: null,
  }
}

/** Merge one `/messages?before_seq=...` page and its coverage interval into `history`. */
export function mergeHistoryPage(history, pageMessages, beforeSeq, hasMore) {
  const page = pageMessages ?? []
  const messages = mergeBoardMessages(page, history?.messages)
  const oldest = page.length ? page.reduce((min, m) => Math.min(min, m.seq), page[0].seq) : 0
  const lo = hasMore && page.length ? oldest : 0
  const interval = Number.isFinite(beforeSeq) ? [lo, beforeSeq] : null
  const ranges = mergeRanges(history?.ranges, interval)
  const complete = isCompleteRanges(ranges)
  return {
    ...(history ?? {}),
    messages,
    ranges,
    complete,
    stopped: complete ? null : (history?.stopped ?? null),
  }
}

/** The `before_seq` cursor for the highest missing gap in `history` + `detail`, or `null` when complete. */
export function nextMissingBefore(history, detail) {
  const matching = detail && history?.id === detail.id ? history : null
  const ranges = mergeRanges(matching?.ranges, detailRange(detail))
  if (!ranges.length) return null
  const last = ranges.at(-1)
  return last[0] > 0 ? last[0] : null
}

/** Every loaded message of `detail`: its window merged over `history` when `history` belongs to it. */
export function boardMessages(detail, history) {
  if (!detail) return []
  const live = detail.messages ?? []
  if (!history || history.id !== detail.id || !history.messages?.length) return live
  return mergeBoardMessages(history.messages, live)
}

/** Whether every older post of `detail` is already loaded with no unjoined gaps. */
export function historyComplete(detail, history) {
  if (!detail) return true
  if (history?.id === detail.id && Array.isArray(history.ranges)) {
    const merged = mergeRanges(history.ranges, detailRange(detail))
    return merged.length ? isCompleteRanges(merged) : !detail.olderAvailable
  }
  if (!detail.olderAvailable) return true
  if (history?.id !== detail.id || !history.complete) return false
  if (detail.messages?.length && history.messages?.length && detail.messages[0].seq > history.messages.at(-1).seq + 1) {
    return false
  }
  return true
}

const ACCEPTED_CLOSE_RE = /^\[done\] Swarm closed(?: from ([^.:\r\n]+))?(?:\.$|: ([\s\S]*)$)/

/** The accepted system close post of a `closed` Swarm from loaded `messages`, or `null`. */
export function acceptedCloseOf(swarmState, messages) {
  if (swarmState !== 'closed' || !Array.isArray(messages)) return null
  let best = null
  for (const m of messages) {
    if (!m || m.author !== 'system' || m.kind !== 'system') continue
    if (typeof m.seq !== 'number' || !Number.isInteger(m.seq) || m.seq <= 0) continue
    if (typeof m.text !== 'string') continue
    const match = ACCEPTED_CLOSE_RE.exec(m.text)
    if (!match) continue
    if (match[1] !== undefined && (!match[1].trim() || match[1].trim() !== match[1])) continue
    if (!best || m.seq > best.seq) {
      best = { seq: m.seq, raw: m.text, summary: match[2] ?? '' }
    }
  }
  return best
}

// == Entry points =================================================================================
//
// What the host renders: the command palette row, the status-bar chip, the transcript directive link,
// the workspace Pane they open, and the registration itself.

addStyles({
  pane: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.75rem',
    height: '100%',
    overflow: 'hidden',
    padding: '0.75rem',
    boxSizing: 'border-box',
    color: 'var(--ui-text-primary)',
    fontFamily: 'inherit',
    fontSize: '0.8125rem',
  },
  // The ant before the directive link: its own box, so the link's underline starts at the text.
  linkMark: { display: 'inline-block', whiteSpace: 'pre', textDecoration: 'none' },
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  // Classic only: sized like the bar's own items, in secondary ink (tertiary is under 4.5:1 here).
  // The redesigned bar styles every chip itself (`[data-slot='portal-status-bar-chip'] > *`), and an
  // inline look would beat that rule, so there the chip has none.
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    height: '100%',
    padding: '0 0.375rem',
    border: 'none',
    background: 'transparent',
    font: 'inherit',
    fontSize: '0.6875rem',
    cursor: 'pointer',
    color: 'var(--ui-text-secondary)',
  },
  // Neutral attention cue (chip, list row, Plan thread state): outlined in ATTENTION, no fill, inherits ink.
  attentionCue: {
    display: 'inline-block',
    background: 'transparent',
    color: 'inherit',
    border: `1px solid ${ATTENTION}`,
    borderRadius: RADIUS_SM,
    padding: '0 0.375rem',
    fontWeight: 500,
    whiteSpace: 'nowrap',
    flex: 'none',
  },
})

addMessages({
  en: {
    'pane.title': 'Swarm',
    'chip.running': 'Swarm: {n} running',
    'chip.needsYou': 'Needs you',
    'directive.open': 'Open the Swarm UI',
    'chip.needsAttention': 'Needs attention',
  },
  'pt-BR': {
    'pane.title': 'Swarm',
    'chip.running': 'Swarm: {n} em execução',
    'chip.needsYou': 'Precisa de você',
    'directive.open': 'Abrir a UI do Swarm',
    'chip.needsAttention': 'Precisa de atenção',
  },
})

/** The shell the host draws: 'portal' (the redesign) or 'classic', from the SDK's `usePortalShell`;
 *  null on a host without the hook. Chosen once here, so the hook order never changes. */
const useShell = typeof SDK.usePortalShell === 'function' ? () => (SDK.usePortalShell() ? 'portal' : 'classic') : () => null

/** The active Swarm that needs action most: first with API `needs_you === true`, else first stalled or needing attention. */
const urgentSwarm = (swarms, app) =>
  swarms.find((s) => swarmUrgency(s) === 'needsYou') ??
  swarms.find((s) => swarmUrgency(s, summaryAcknowledged(app, s)) === 'needsAttention') ??
  null

function StatusChip() {
  const { app, state, t } = useBoard()
  const shell = useShell()
  const active = state.swarms.filter(isActive)
  if (!active.length) return null
  const urgent = urgentSwarm(active, app)
  const urgency = swarmUrgency(urgent, summaryAcknowledged(app, urgent))
  const running = active.reduce((sum, s) => sum + (s.running_count || 0), 0)
  const target = urgent ?? (active.length === 1 ? active[0] : null)
  return h(
    'button',
    {
      type: 'button',
      style: shell === 'portal' ? undefined : S.chip,
      onClick: () => app.openPane(target ? target.id : null, shell === 'classic'),
    },
    urgency ? h(UrgencyBadge, { kind: urgency, t }) : h('span', null, t('chip.running', { n: running })),
  )
}

function DirectiveCard({ id }) {
  const { app, state, t } = useBoard()
  const shell = useShell()
  const summary = state.swarms.find((s) => s.id === id)
  const title = summary?.title
  const shared = title && state.swarms.some((s) => s.id !== id && s.title === title)
  return h(
    'button',
    { type: 'button', style: S.link, title: shared ? `${title} (${id})` : title, onClick: () => app.openPane(id, shell === 'classic') },
    h('span', { 'aria-hidden': 'true', style: S.linkMark }, '🐜 '),
    t('directive.open'),
  )
}

function Notice() {
  const { state, t } = useBoard()
  return state.notice ? h('div', { role: 'status', style: S.notice, 'data-pane-notice': '' }, t(state.notice)) : null
}

function Pane() {
  const { app, state } = useBoard()
  // "On screen" starts with this content being mounted, however the host got here: the open call,
  // or a restored layout that mounts the pane without it.
  useLayoutEffect(() => app.mountPane(), [app])
  const lastSelectedRef = useRef(null)
  const returnTo = state.selectedId ? null : lastSelectedRef.current
  useLayoutEffect(() => {
    lastSelectedRef.current = state.selectedId ?? null
  }, [state.selectedId])
  return h(
    'div',
    { style: S.pane, 'data-swarm-board-pane': '' },
    h(Notice),
    state.selectedId ? h(SwarmView, { id: state.selectedId }) : h(SwarmList, { returnTo }),
  )
}

export default {
  id: PLUGIN_ID,
  name: 'Swarm Board',
  description: 'Read-only Swarm pane: Overview, Board, Members, Graph and Raw.',
  register(ctx) {
    const board = createSwarmBoard(ctx)
    let paletteShell = null
    function PaletteIcon() {
      const shell = useShell()
      useLayoutEffect(() => {
        paletteShell = shell
      }, [shell])
      return h(Ant, { name: LEAD_NAME, pose: 'still', size: 'chip' })
    }
    ctx.registerMany([
      {
        id: 'palette',
        area: SDK.PALETTE_AREA,
        data: {
          id: PLUGIN_ID,
          label: 'Swarm Board',
          keywords: ['swarms', 'lead', 'members', 'membros'],
          icon: PaletteIcon,
          run: () => {
            board.select(null)
            board.openPane(null, paletteShell === 'classic')
          },
        },
      },
      { id: 'status-chip', area: SDK.STATUSBAR_AREAS.right, order: 140, render: () => withBoard(board, StatusChip) },
      {
        id: 'directive',
        area: SDK.TRANSCRIPT_DIRECTIVE_AREA,
        data: {
          name: PLUGIN_ID,
          render: ({ attrs }) => {
            const id = String(attrs?.id ?? '').trim()
            return id ? withBoard(board, DirectiveCard, { id }) : null
          },
        },
      },
    ])
  },
}

// == Header and tabs ==============================================================================
//
// The pane's frame: a breadcrumb header (back to the Swarm list, the title, and the live state of the
// pane's polling on the right) and the selected Swarm's tab strip, underlined text tabs with counts.

/** Failed polls in a row after which the pane stops saying Live. */
const RECONNECTING_AFTER = 3
// The strip's gap is 16px above 380px, 13px at 380px, and 9px below 380px. The frame is measured as a
// container (it sits inside the pane's 0.75rem padding on each side) and the step is a clamp, so no
// script reads layout: the middle term is 0.8125rem at 380px and hits the min below / max above.
const TAB_GAP = 'clamp(0.5625rem, calc(0.8125rem + (100cqi + 1.5rem - 380px) * 1000), 1rem)'
const NAV_INK_ACTIVE = 'var(--portal-nav-ink-active, var(--ui-text-primary))'

addStyles({
  frame: { display: 'flex', flexDirection: 'column', gap: '0.5rem', containerType: 'inline-size', flex: 'none' },
  header: { display: 'flex', alignItems: 'center', gap: '0.75rem', minWidth: 0, flexWrap: 'wrap', rowGap: '0.25rem' },
  crumbs: { display: 'flex', alignItems: 'baseline', gap: '0.375rem', flex: '1 1 auto', minWidth: 0, fontSize: '0.875rem' },
  crumb: {
    flex: 'none',
    font: 'inherit',
    cursor: 'pointer',
    border: 'none',
    background: 'transparent',
    padding: 0,
    color: QUIET_INK,
  },
  crumbHere: { flex: 'none', fontWeight: 600 },
  crumbSep: { flex: 'none', color: QUIET_INK },
  swarmTitle: { flex: '0 1 auto', minWidth: 0, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  liveState: { display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flex: 'none', color: 'var(--ui-text-secondary)' },
  liveStateHidden: { position: 'absolute', width: 0, height: 0, overflow: 'hidden', pointerEvents: 'none' },
  liveDot: (colour) => ({ display: 'inline-block', width: '0.4375rem', height: '0.4375rem', borderRadius: '50%', background: colour }),
  tabStrip: {
    display: 'flex',
    flexWrap: 'nowrap',
    gap: TAB_GAP,
    overflowX: 'auto',
    overflowY: 'hidden',
    borderBottom: '1px solid var(--ui-stroke-secondary)',
  },
  tab: (selected) => ({
    flex: 'none',
    font: 'inherit',
    fontSize: '0.875rem',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    border: 'none',
    borderBottom: `2px solid ${selected ? NAV_INK_ACTIVE : 'transparent'}`,
    background: 'transparent',
    padding: '0.25rem 0 0.375rem',
    outlineOffset: '-2px', // the strip scrolls and would clip a ring drawn outside the tab
    color: selected ? NAV_INK_ACTIVE : QUIET_INK,
    fontWeight: selected ? 600 : 400,
  }),
  tabCount: { color: QUIET_INK, fontSize: '0.75rem', fontWeight: 400, fontVariantNumeric: 'tabular-nums' },
  tabPanel: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' },
  staleNote: { color: 'var(--ui-text-secondary)', fontWeight: 400 },
  modelsChip: {
    flex: 'none',
    fontSize: '0.75rem',
    color: QUIET_INK,
    border: '1px solid var(--ui-stroke-secondary)',
    borderRadius: '999px',
    padding: '0 0.375rem',
    whiteSpace: 'nowrap',
  },
  loadingBody: { display: 'flex', flexDirection: 'column', gap: '0.75rem', minWidth: 0 },
  loadingPlaceholder: { display: 'flex', flexDirection: 'column', gap: '0.75rem', minWidth: 0 },
  placeholderCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.5rem',
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    border: `1px solid ${DIVIDER}`,
    padding: '0.75rem 0.875rem',
    boxSizing: 'border-box',
    minWidth: 0,
  },
  placeholderBar: (width, maxWidth, height) => ({
    width,
    maxWidth,
    height,
    borderRadius: CONTROL_RADIUS,
    background: DIVIDER,
  }),
  placeholderRow: { display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 },
  placeholderTile: {
    width: '3.25rem',
    height: '3.25rem',
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    border: `1px solid ${DIVIDER}`,
    boxSizing: 'border-box',
    flex: 'none',
  },
})

addMessages({
  en: {
    'live.live': 'Live',
    'live.reconnecting': 'Reconnecting',
    'swarm.loading': 'Opening this Swarm…',
    'tab.overview': 'Overview',
    'tab.board': 'Board',
    'tab.members': 'Members',
    'tab.graph': 'Graph',
    'tab.history': 'Raw',
    'tab.list': 'Swarm sections',
    'tab.board.count': 'Board, {n} posts',
    'tab.board.count.one': 'Board, {n} post',
    'tab.members.count': 'Members, {n} slots, Lead excluded',
    'tab.members.count.one': 'Members, {n} slot, Lead excluded',
    'live.connecting': 'Connecting…',
    'live.lastUpdate': 'last update {time}',
    'models.chip': 'Models: {mode}',
    'models.mode.subagents': 'subagent model',
    'models.mode.main': 'main model',
    'models.mode.routes': 'model routes',
    'models.chip.auto': 'Models: {mode} (auto)',
  },
  'pt-BR': {
    'live.live': 'Ao vivo',
    'live.reconnecting': 'Reconectando',
    'swarm.loading': 'Abrindo este Swarm…',
    'tab.overview': 'Visão geral',
    'tab.board': 'Board',
    'tab.members': 'Membros',
    'tab.graph': 'Grafo',
    'tab.history': 'JSON',
    'tab.list': 'Seções do Swarm',
    'tab.board.count': 'Board, {n} posts',
    'tab.board.count.one': 'Board, {n} post',
    'tab.members.count': 'Membros, {n} vagas, sem contar o Lead',
    'tab.members.count.one': 'Membros, {n} vaga, sem contar o Lead',
    'live.connecting': 'Conectando…',
    'live.lastUpdate': 'última atualização {time}',
    'models.chip': 'Modelos: {mode}',
    'models.mode.subagents': 'modelo dos subagentes',
    'models.mode.main': 'modelo principal',
    'models.mode.routes': 'rotas de modelo',
    'models.chip.auto': 'Modelos: {mode} (auto)',
  },
})

/** The breadcrumb header: `Swarms` alone on the list, `Swarms / <title>` on a Swarm, with the pane's
 *  live state on the right. A Swarm that is no longer active shows its state word there instead. */
function PaneHeader({ title, swarmState }) {
  const { app, state, language, t } = useBoard()
  const ended = Boolean(swarmState && swarmState !== 'active')
  const reconnecting = state.lastReadAt !== null && state.failedPolls >= RECONNECTING_AFTER
  const staleText = reconnecting
    ? `${t('live.reconnecting')} · ${t('live.lastUpdate', { time: formatClock(state.lastReadAt, language) })}`
    : null
  const live = ended ? swarmState : state.lastReadAt === null ? 'connecting' : reconnecting ? 'reconnecting' : 'live'
  const hideLive = title == null && !state.swarms.length && live === 'live'
  const colour = ended || live === 'connecting' ? 'var(--ui-text-secondary)' : live === 'reconnecting' ? ATTENTION : 'var(--ui-success)'
  const mode = state.models?.mode
  const effectiveMode = state.models?.effectiveMode
  const explicitMode = mode === 'subagents' || mode === 'main' || mode === 'routes'
  const autoMode = mode === 'auto' && (effectiveMode === 'routes' || effectiveMode === 'subagents')
  const chipLabel = explicitMode
    ? t('models.chip', { mode: t(`models.mode.${mode}`) })
    : autoMode
      ? t('models.chip.auto', { mode: t(`models.mode.${effectiveMode}`) })
      : null
  return h(
    'div',
    { style: S.header, 'data-swarm-header': '' },
    h(
      'div',
      { style: S.crumbs, 'data-crumbs': '' },
      title == null
        ? h('span', { style: S.crumbHere, tabIndex: -1, 'data-list-heading': '' }, t('list.title'))
        : [
            h('button', { key: 'back', type: 'button', style: S.crumb, onClick: () => app.select(null) }, t('list.title')),
            h('span', { key: 'sep', style: S.crumbSep, 'aria-hidden': 'true' }, ' / '),
            h('span', { key: 'title', style: S.swarmTitle, title, 'data-swarm-title': '' }, title),
          ],
    ),
    h(
      'span',
      {
        style: hideLive ? S.liveStateHidden : S.liveState,
        role: 'status',
        'data-live-state': hideLive ? undefined : live,
      },
      hideLive ? null : h(LiveDot, { colour, pulse: live === 'live' }),
      hideLive ? null : ended ? labelOf(t, 'state', swarmState) : (staleText ?? t(`live.${live}`)),
      !hideLive && ended && staleText ? ' ' : null,
      !hideLive && ended && staleText ? h('span', { style: S.staleNote, 'data-stale-note': '' }, staleText) : null,
    ),
    chipLabel
      ? h('span', { style: S.modelsChip, 'data-models-chip': '', 'data-models-mode': mode }, chipLabel)
      : null,
  )
}

/** The small dot of the live state; while Live it pulses, except under reduced motion. */
function LiveDot({ colour, pulse }) {
  const ref = useRef(null)
  useEffect(() => {
    const dot = ref.current
    if (!pulse || reducedMotion() || typeof dot?.animate !== 'function') return undefined
    const animation = dot.animate([{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }], { duration: 2000, iterations: Infinity })
    return () => animation.cancel()
  }, [pulse])
  return h('span', { ref, style: S.liveDot(colour), 'aria-hidden': 'true' })
}

// The usual tabs pattern: Left and Right move to the previous and next tab (wrapping), Home and End to
// the first and last; the focused tab is selected. Tab, Enter and Escape stay with the host.
const TAB_MOVES = { ArrowLeft: -1, ArrowRight: 1, Home: 'first', End: 'last' }

/**
 * The tabs of a selected Swarm, in strip order. Per entry: `id` (the store's `tab`), `label` (a catalog
 * key), `view` (rendered with `{ detail }` once the detail has loaded), `scrolls` (the view scrolls by
 * itself; otherwise the tab body scrolls it as a whole) and `shown` (whether the strip offers it).
 * Adding a tab is one entry here plus its catalog key.
 */
export const TABS = [
  { id: 'overview', label: 'tab.overview', view: Overview, scrolls: false, shown: true },
  // The Board scrolls its own feed under fixed filters.
  { id: 'board', label: 'tab.board', view: BoardTab, scrolls: true, shown: true },
  { id: 'members', label: 'tab.members', view: MembersTab, scrolls: false, shown: true },
  { id: 'graph', label: 'tab.graph', view: GraphTab, scrolls: false, shown: true },
  { id: 'history', label: 'tab.history', view: HistoryTab, scrolls: false, shown: true },
]

const TAB_COUNT_KEYS = { board: 'tab.board.count', members: 'tab.members.count' }

function SwarmView({ id }) {
  const { app, state, t } = useBoard()
  const tabIdPrefix = React.useId()
  const tabIdOf = (tab) => `${tabIdPrefix}-tab-${tab}`
  const tabPanelIdOf = (tab) => `${tabIdPrefix}-panel-${tab}`
  const detail = state.detail?.id === id ? state.detail : null
  const placesRef = useRef(null)
  if (
    !placesRef.current ||
    placesRef.current.id !== id ||
    detail?.error === 'error.refused' ||
    detail?.error === 'error.not_found'
  ) {
    placesRef.current = { id, tabs: new Map() }
  }
  const summary = state.swarms.find((s) => s.id === id)
  const title = detail?.swarm?.title ?? summary?.title ?? id
  const swarmState = detail?.swarm?.state ?? summary?.state
  const tabs = TABS.filter((entry) => entry.shown)
  // Counts: the Board's head sequence number, and the workers (the Lead is not counted, as in the list).
  // Hidden while no detail has loaded yet for this Swarm; once known, kept from the list summary across a detail error.
  const loaded = detail && !detail.error ? detail : null
  const showCounts = Boolean(loaded || detail?.hadDetail)
  const counts = showCounts
    ? {
        board: loaded?.headSeq ?? summary?.head_seq,
        members: loaded ? loaded.members.filter((m) => m.name !== LEAD_NAME).length : summary?.member_count,
      }
    : {}
  const selectTab = app.selectTab
  const onKeyDown = (event) => {
    const move = TAB_MOVES[event.key]
    // A chord (Alt+Left is the host's Back, Cmd+Left the browser's) stays with the host.
    if (move === undefined || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    const at = tabs.findIndex((entry) => entry.id === state.tab)
    const next = move === 'first' ? 0 : move === 'last' ? tabs.length - 1 : (at + move + tabs.length) % tabs.length
    selectTab(tabs[next].id)
    event.currentTarget.children[next]?.focus()
  }
  return h(
    'div',
    { style: S.view },
    h(
      'div',
      { style: S.frame },
      h(PaneHeader, { title, swarmState }),
      h(
        'div',
        { role: 'tablist', 'aria-label': t('tab.list'), style: S.tabStrip, onKeyDown },
        ...tabs.map(({ id: tab, label }) => {
          const selected = state.tab === tab
          const count = counts[tab]
          const tabCountKey = typeof count === 'number' ? TAB_COUNT_KEYS[tab] : undefined
          return h(
            'button',
            {
              key: tab,
              type: 'button',
              role: 'tab',
              id: tabIdOf(tab),
              'aria-controls': tabPanelIdOf(tab),
              'aria-selected': selected,
              'aria-label': tabCountKey ? t(tabCountKey, { n: count }) : undefined,
              tabIndex: selected ? 0 : -1,
              'data-tab': tab,
              style: S.tab(selected),
              onClick: () => selectTab(tab),
            },
            h('span', { 'data-tab-label': '' }, t(label)),
            typeof count === 'number' ? ' ' : null,
            typeof count === 'number' ? h('span', { style: S.tabCount, 'data-tab-count': '' }, count) : null,
          )
        }),
      ),
    ),
    h(TabContent, {
      detail,
      tab: state.tab,
      tabId: tabIdOf(state.tab),
      tabPanelId: tabPanelIdOf(state.tab),
      places: placesRef.current.tabs,
    }),
  )
}

/** The selected tab's view, from the registry; every state sits inside its labelled tabpanel. */
function TabContent({ detail, tab, tabId, tabPanelId, places }) {
  const { t } = useBoard()
  const { view, scrolls } = TABS.find((entry) => entry.id === tab)
  let place = places?.get(tab)
  if (!place) {
    place = {}
    places?.set(tab, place)
  }
  const tabSelfScrolls = Boolean(detail && !detail.error && scrolls)
  return h(
    'div',
    {
      role: 'tabpanel',
      id: tabPanelId,
      'aria-labelledby': tabId,
      'aria-busy': !detail ? true : undefined,
      style: tabSelfScrolls ? S.tabPanel : S.scroll,
    },
    h(TabBody, { detail, view, t, place }),
  )
}

/** Quiet static placeholder shown under the status line while a selected Swarm's detail loads. */
function SwarmLoadingPlaceholder() {
  return h(
    'div',
    { style: S.loadingPlaceholder, 'aria-hidden': 'true', 'data-loading-placeholder': '' },
    h(
      'div',
      { style: S.placeholderCard },
      h('div', { style: S.placeholderBar('28%', '5.5rem', '0.5rem') }),
      h('div', { style: S.placeholderBar('68%', '18rem', '0.75rem') }),
      h('div', { style: S.placeholderBar('48%', '14rem', '0.5625rem') }),
    ),
    h(
      'div',
      { style: S.placeholderRow },
      h('div', { style: S.placeholderTile }),
      h('div', { style: S.placeholderTile }),
      h('div', { style: S.placeholderTile }),
    ),
    h(
      'div',
      { style: S.placeholderCard },
      h('div', { style: S.placeholderBar('42%', '12rem', '0.625rem') }),
      h('div', { style: S.placeholderBar('82%', '24rem', '0.5625rem') }),
      h('div', { style: S.placeholderBar('60%', '18rem', '0.5625rem') }),
    ),
  )
}

/** In-memory tab state owned by SwarmView across tab switches and transient read errors. */
const TabPlaceContext = React.createContext(null)

/** Pin the active tab's place object for this mount, falling back to a private object without a provider. */
function useTabPlace() {
  const context = React.useContext(TabPlaceContext)
  return useState(() => context ?? {})[0]
}

function TabBody({ detail, view, t, place }) {
  if (!detail) {
    return h(
      'div',
      { style: S.loadingBody },
      h('div', { role: 'status', style: S.muted }, t('swarm.loading')),
      h(SwarmLoadingPlaceholder),
    )
  }
  if (detail.error) return h('div', { role: 'alert', style: S.urgent }, t(detail.error))
  return h(TabPlaceContext.Provider, { value: place }, h(view, { key: detail.id, detail }))
}

// == Swarm list ===================================================================================
//
// The pane's first screen: every Swarm of the active profile, and the empty state.

addStyles({
  empty: {
    flex: '1 1 auto',
    minHeight: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    textAlign: 'center',
    gap: '0.5rem',
    padding: '2rem 1rem',
    boxSizing: 'border-box',
  },
  emptyTitle: { fontSize: '0.9375rem', fontWeight: 600, color: 'var(--ui-text-primary)' },
  emptyBody: { color: 'var(--ui-text-secondary)', maxWidth: '18rem', lineHeight: 1.45 },
  emptyWaiting: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    marginTop: '0.375rem',
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
  },
  emptyWaitDot: {
    display: 'inline-block',
    width: '0.375rem',
    height: '0.375rem',
    borderRadius: '50%',
    background: 'var(--ui-text-secondary)',
    flex: 'none',
  },
  emptyAction: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: '0.5rem',
    marginTop: '0.5rem',
    maxWidth: '100%',
  },
  listDraftAction: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '0.5rem',
    padding: '0.125rem 0.25rem 0.25rem',
    maxWidth: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  draftButton: { flex: 'none' },
  draftStatus: (centered) => ({
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
    lineHeight: 1.4,
    minWidth: 0,
    maxWidth: centered ? 'min(22rem, 100%)' : '100%',
    overflowWrap: 'anywhere',
    textAlign: centered ? 'center' : 'start',
  }),
  draftStatusEmpty: { position: 'absolute', width: 0, height: 0, overflow: 'hidden', pointerEvents: 'none' },
  emptySceneBox: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '144px',
    height: '96px',
    marginBottom: '0.25rem',
    flex: 'none',
  },
  emptySceneImg: { display: 'block', imageRendering: 'pixelated' },
  listRow: (quiet) => ({
    display: 'flex',
    alignItems: 'center',
    gap: '0.625rem',
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    textAlign: 'start',
    font: 'inherit',
    cursor: 'pointer',
    border: 'none',
    borderRadius: CONTROL_RADIUS,
    background: 'transparent',
    color: quiet ? 'var(--ui-text-secondary)' : 'var(--ui-text-primary)',
    padding: '0.5rem 0.25rem',
  }),
  rowTitleQuiet: { fontWeight: 400, overflowWrap: 'anywhere' },
  listBody: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '0.125rem' },
  listMeta: { fontSize: '0.75rem', color: 'var(--ui-text-secondary)', overflowWrap: 'anywhere' },
  listRight: { flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.25rem' },
  listRunning: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.3125rem',
    fontSize: '0.75rem',
    fontWeight: 500,
    color: 'var(--ui-accent)',
    whiteSpace: 'nowrap',
  },
  listRunDot: {
    display: 'inline-block',
    width: '0.375rem',
    height: '0.375rem',
    borderRadius: '50%',
    background: 'var(--ui-accent)',
    flex: 'none',
  },
  listStateQuiet: { fontSize: '0.75rem', color: 'var(--ui-text-secondary)', whiteSpace: 'nowrap' },
  closedHeading: (spaced) => ({
    display: 'flex',
    alignItems: 'baseline',
    gap: '0.375rem',
    marginTop: spaced ? '0.5rem' : 0,
    padding: '0.25rem 0.25rem 0.125rem',
    fontSize: '0.75rem',
    fontWeight: 600,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    color: QUIET_INK,
  }),
  closedCount: { fontWeight: 400, fontVariantNumeric: 'tabular-nums' },
})

addMessages({
  en: {
    'list.title': 'Swarms',
    'list.running': '{n} running',
    'list.members': '{n} members',
    'list.members.one': '{n} member',
    'list.posts': '{n} posts',
    'list.posts.one': '{n} post',
    'list.closed': 'Closed',
    'empty.title': 'No Swarms in this profile yet',
    'empty.body': 'Describe a goal in chat. Its board and team will appear here.',
    'empty.waiting': 'Waiting for a Swarm',
    'empty.start': 'Draft a Swarm in chat',
    'empty.prompt': 'Load the swarm-board:coordinator skill and start a Swarm for this goal: ',
    'empty.scene.H1': 'An anthill cut open: ants asleep, the queen dozing on her throne.',
    'empty.scene.H2': 'An ant on top of an anthill, looking through a spyglass.',
    'empty.scene.H3': 'A small anthill on a patch of grass: the queen at the door, a worker sweeping the path.',
    'empty.draftAdded': 'Draft added. Write your goal and press Send.',
  },
  'pt-BR': {
    'list.title': 'Swarms',
    'list.running': '{n} em execução',
    'list.members': '{n} membros',
    'list.members.one': '{n} membro',
    'list.posts': '{n} posts',
    'list.posts.one': '{n} post',
    'list.closed': 'Encerrados',
    'empty.title': 'Ainda não há Swarms neste perfil',
    'empty.body': 'Descreva um objetivo no chat. O board e a equipe aparecem aqui.',
    'empty.waiting': 'Aguardando um Swarm',
    'empty.start': 'Rascunhar um Swarm no chat',
    'empty.prompt': 'Carregue a skill swarm-board:coordinator e inicie um Swarm para este objetivo: ',
    'empty.scene.H1': 'Um formigueiro em corte: formigas dormindo, a rainha cochilando no trono.',
    'empty.scene.H2': 'Uma formiga no alto do formigueiro, olhando por uma luneta.',
    'empty.scene.H3': 'Um pequeno formigueiro num gramado: a rainha na porta, uma operária varrendo o caminho.',
    'empty.draftAdded': 'Rascunho adicionado. Escreva seu objetivo e pressione Enviar.',
  },
})

/** The empty-state scene chosen once per plugin load, centred in its 144 x 96 px box. */
function EmptyScene({ scene, t }) {
  const sceneId = Object.hasOwn(EMPTY_SCENES, scene) ? scene : 'H1'
  const pic = EMPTY_SCENES[sceneId]
  return h(
    'div',
    { style: S.emptySceneBox },
    h('img', {
      'data-empty-scene': sceneId,
      src: pic.src,
      width: pic.width,
      height: pic.height,
      alt: t(`empty.scene.${sceneId}`),
      style: S.emptySceneImg,
    }),
  )
}

function DraftAction({ compact = false, wrapRef = null }) {
  const { app, state, t } = useBoard()
  const status = state.draftStatus
  return h(
    'div',
    {
      ...(wrapRef ? { ref: wrapRef } : {}),
      style: compact ? S.listDraftAction : S.emptyAction,
      'data-draft-action': '',
    },
    h(
      Button,
      {
        type: 'button',
        ...(compact ? { variant: 'outline', size: 'xs' } : { size: 'sm' }),
        style: S.draftButton,
        onClick: () => app.draftInChat(t('empty.prompt')),
      },
      t('empty.start'),
    ),
    h(
      'span',
      {
        role: 'status',
        'aria-live': 'polite',
        'data-draft-status': '',
        style: status ? S.draftStatus(!compact) : S.draftStatusEmpty,
      },
      status ? h('span', { key: status.id }, t(status.key)) : null,
    ),
  )
}

/** The first screen under the pane's header, which says `Swarms` alone here. */
function SwarmList({ returnTo }) {
  return h('div', { style: S.view }, h('div', { style: S.frame }, h(PaneHeader, {})), h(SwarmListBody, { returnTo }))
}

function SwarmListBody({ returnTo }) {
  const { app, state, t } = useBoard()
  const startWrapRef = useRef(null)
  const restoreStartFocusRef = useRef(false)
  const settled = state.paneOpen && state.listSettledSeq > state.listOpenedAt
  const showingEmpty = !state.swarms.length && settled && !state.listError
  if (!showingEmpty) {
    if (state.swarms.length > 0) {
      restoreStartFocusRef.current = false
    } else if (!state.listError) {
      const wrap = startWrapRef.current
      const active = wrap?.ownerDocument?.activeElement ?? null
      if (wrap && active && wrap.contains(active)) restoreStartFocusRef.current = true
    }
  }
  useLayoutEffect(() => {
    if (!showingEmpty || !restoreStartFocusRef.current) return
    restoreStartFocusRef.current = false
    const wrap = startWrapRef.current
    const doc = wrap?.ownerDocument
    if (!doc) return
    const active = doc.activeElement
    if (active === null || active === doc.body || !active.isConnected) {
      wrap.querySelector('button')?.focus?.()
    }
  }, [showingEmpty])

  const listRef = useRef(null)
  useLayoutEffect(() => {
    if (!returnTo) return
    const root = listRef.current
    const doc = root?.ownerDocument
    if (!doc || !focusIsIdle(doc)) return
    const pane = root.closest?.('[data-swarm-board-pane]')
    if (!pane) return
    const row = [...pane.querySelectorAll('[data-swarm-row]')].find((el) => el.getAttribute('data-swarm-row') === returnTo)
    const target = row ?? pane.querySelector('[data-list-heading]')
    target?.focus?.()
  }, [])

  if (!state.swarms.length) {
    if (!settled) return h('div', { ref: listRef, role: 'status', style: S.muted }, t('list.loading'))
    if (state.listError) return h('div', { ref: listRef, role: 'alert', style: S.urgent }, t(state.listError))
    return h(
      'div',
      { ref: listRef, style: S.empty },
      h(EmptyScene, { scene: state.emptyScene, t }),
      h('div', { style: S.emptyTitle }, t('empty.title')),
      h('div', { style: S.emptyBody }, t('empty.body')),
      h(
        'div',
        { style: S.emptyWaiting, 'data-empty-waiting': '' },
        h('span', { style: S.emptyWaitDot, 'data-empty-wait-dot': '', 'aria-hidden': 'true' }),
        ' ',
        t('empty.waiting'),
      ),
      h(DraftAction, { wrapRef: startWrapRef }),
    )
  }
  // Active Swarms first, in the backend's order; every other state after them, under an uppercase heading with count.
  const active = state.swarms.filter(isActive)
  const ended = state.swarms.filter((s) => !isActive(s))
  return h(
    'div',
    { ref: listRef, style: S.scroll },
    ...active.map((summary) => h(SwarmRow, { key: summary.id, summary })),
    !active.length && ended.length ? h(DraftAction, { key: 'draft', compact: true }) : null,
    ended.length
      ? h(
          'div',
          { key: 'closed', style: S.closedHeading(active.length > 0), 'data-closed-heading': '' },
          h('span', null, t('list.closed')),
          ' ',
          h('span', { style: S.closedCount }, ended.length),
        )
      : null,
    ...ended.map((summary) => h(SwarmRow, { key: summary.id, summary })),
  )
}

function SwarmRow({ summary }) {
  const { app, t, language } = useBoard()
  const live = isActive(summary)
  const running = summary.running_count || 0
  const urgency = swarmUrgency(summary, summaryAcknowledged(app, summary))
  const meta = [t('list.members', { n: summary.member_count || 0 }), t('list.posts', { n: summary.head_seq || 0 })]
  const changed = formatTime(summary.updated_at, language)
  if (changed) meta.push(changed)
  return h(
    'button',
    { type: 'button', style: S.listRow(!live), 'data-swarm-row': summary.id, onClick: () => app.select(summary.id) },
    h(Ant, { name: LEAD_NAME, pose: 'still', size: 'chip', swarm: summary.id }),
    h(
      'span',
      { style: S.listBody },
      h('span', { style: live ? S.rowTitle : S.rowTitleQuiet }, summary.title || summary.id),
      ' ',
      h('span', { style: S.listMeta, 'data-row-meta': '' }, meta.join(' · ')),
    ),
    ' ',
    h(
      'span',
      { style: S.listRight },
      h(UrgencyBadge, { kind: urgency, t }),
      urgency ? ' ' : null,
      live && running > 0
        ? h(
            'span',
            { style: S.listRunning, 'data-row-state': '' },
            h('span', { style: S.listRunDot, 'aria-hidden': 'true' }),
            ' ',
            t('list.running', { n: running }),
          )
        : h('span', { style: S.listStateQuiet, 'data-row-state': '' }, labelOf(t, 'state', summary.state)),
    ),
  )
}

// == Overview =====================================================================================

const OV_ROUND = 'var(--portal-radius-round, 9999px)'
const OV_ELLIPSIS = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }
const OV_COL = { display: 'flex', flexDirection: 'column', minWidth: 0, boxSizing: 'border-box' }
const OV_EYEBROW = {
  fontSize: '0.6875rem',
  fontWeight: 600,
  letterSpacing: '0.06em',
  textTransform: 'uppercase',
  color: QUIET_INK,
}
const OV_THREAD_GOAL = { ...OV_ELLIPSIS, marginTop: '0.1875rem', color: 'var(--ui-text-secondary)', fontSize: '0.8125rem' }
const OV_PREVIEW_ROW = { display: 'flex', alignItems: 'baseline', minWidth: 0, fontSize: '0.75rem', color: 'var(--ui-text-secondary)' }
const dotStyle = (size, background, extra) => ({
  width: size,
  height: size,
  borderRadius: '50%',
  background,
  flex: 'none',
  ...extra,
})
const tileDotStyle = (background) => ({
  position: 'absolute',
  right: '-2px',
  bottom: '-2px',
  width: '0.625rem',
  height: '0.625rem',
  borderRadius: '50%',
  border: `2px solid ${STAGE_BG}`,
  boxSizing: 'border-box',
  background,
})
const pillStyle = (border, color) => ({
  display: 'inline-flex',
  alignItems: 'center',
  height: '1.25rem',
  padding: '0 0.4375rem',
  borderRadius: CHIP_RADIUS,
  border: `1px solid ${border}`,
  background: CONTROL_BG,
  color,
  fontSize: '0.75rem',
  fontWeight: 400,
  whiteSpace: 'nowrap',
})
const tileRingStyle = (pressed, extra) => ({
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: RADIUS,
  boxShadow: pressed ? `0 0 0 2px ${STAGE_BG}, 0 0 0 3.5px var(--ui-accent)` : undefined,
  flex: 'none',
  ...extra,
})
const OV_TEAM_TILE_PX = 54
const OV_TEAM_GAP_PX = 8
const OV_DEFAULT_SLOTS = 5
// A 26 px (1.625 rem) bar with 2 px gaps keeps 8 per-task segments at 1.5 px each; 9+ collapses to <= 4 state runs.
const OV_BAR_MAX_SEGMENTS = 8

addStyles({
  banner: {
    display: 'grid',
    gridTemplateColumns: '0.625rem minmax(0, 1fr)',
    gap: '0.125rem 0.625rem',
    position: 'relative',
    isolation: 'isolate',
    border: `1px solid ${ATTENTION}`,
    borderRadius: CARD_RADIUS,
    color: 'var(--ui-text-primary)',
    padding: '0.625rem 0.875rem',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  // The banner's warning surface: the attention token itself, thinned by opacity (no colour maths).
  tint: {
    position: 'absolute',
    inset: 0,
    zIndex: -1,
    borderRadius: 'inherit',
    background: ATTENTION,
    opacity: 0.12,
    pointerEvents: 'none',
  },
  ovStack: { ...OV_COL, gap: '0.75rem' },
  ovStart: {
    ...OV_COL,
    alignItems: 'center',
    gap: '0.75rem',
    padding: '0.5rem 0 0.25rem',
    textAlign: 'center',
  },
  ovStartStage: {
    position: 'relative',
    width: '100%',
    maxWidth: '320px',
    aspectRatio: '320 / 156',
    margin: '0 auto',
  },
  ovStartSvg: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    overflow: 'visible',
    pointerEvents: 'none',
  },
  ovStartQueen: {
    position: 'absolute',
    left: '5.625%',
    top: '35.897%',
    lineHeight: 0,
  },
  ovStartWorker: (topPct) => ({
    position: 'absolute',
    right: '5.625%',
    top: `${topPct}%`,
    lineHeight: 0,
  }),
  ovStartBob: {
    display: 'inline-flex',
  },
  ovStartHeading: {
    margin: 0,
    fontSize: '1.0625rem',
    fontWeight: 600,
    lineHeight: 1.3,
    color: 'var(--ui-text-primary)',
    maxWidth: '340px',
    overflowWrap: 'anywhere',
  },
  ovStartSteps: {
    listStyle: 'none',
    margin: '0 auto',
    padding: 0,
    width: '100%',
    maxWidth: '340px',
    display: 'flex',
    flexDirection: 'column',
    gap: '0.625rem',
    textAlign: 'left',
  },
  ovStartStep: {
    display: 'grid',
    gridTemplateColumns: '32px minmax(0, 1fr)',
    columnGap: '0.75rem',
    alignItems: 'center',
    minWidth: 0,
  },
  ovStartStepTile: {
    display: 'inline-flex',
    borderRadius: RADIUS,
    boxShadow: `inset 0 0 0 1px ${DIVIDER}`,
  },
  ovStartStepText: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.125rem',
    minWidth: 0,
  },
  ovStartStepTitle: {
    fontSize: '0.875rem',
    fontWeight: 600,
    lineHeight: 1.35,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'break-word',
  },
  ovStartStepBody: {
    fontSize: '0.8125rem',
    lineHeight: 1.4,
    color: 'var(--ui-text-secondary)',
    overflowWrap: 'break-word',
  },
  ovStartWait: {
    margin: '0.25rem 0 0',
    fontSize: '0.75rem',
    lineHeight: 1.4,
    color: 'var(--ui-text-secondary)',
    maxWidth: '340px',
    overflowWrap: 'break-word',
  },
  ovCard: {
    ...OV_COL,
    gap: '0.25rem',
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    padding: '0.75rem 0.875rem',
  },
  ovGroup: { ...OV_COL, gap: '0.5rem' },
  ovSecHead: {
    fontSize: '0.8125rem',
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
    paddingTop: '0.125rem',
  },
  ovEyebrow: OV_EYEBROW,
  ovStallDot: dotStyle('0.5rem', ATTENTION, { marginTop: '0.3125rem' }),
  ovStallBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.25rem',
    minWidth: 0,
  },
  ovStallHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.25rem 0.5rem',
    minWidth: 0,
  },
  ovStallHeadline: {
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
  },
  ovStallPill: (disabled) => ({
    display: 'inline-flex',
    alignItems: 'center',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.6875rem',
    lineHeight: '1.25rem',
    padding: '0 0.375rem',
    border: `1px solid ${CONTROL_STROKE}`,
    borderRadius: CONTROL_RADIUS,
    background: CONTROL_BG,
    color: disabled ? 'var(--ui-text-secondary)' : 'var(--ui-text-primary)',
    cursor: disabled ? 'default' : 'pointer',
    maxWidth: '100%',
    overflowWrap: 'anywhere',
  }),
  ovStallText: {
    fontSize: '0.75rem',
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
  },
  ovStallMeta: {
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
    overflowWrap: 'anywhere',
  },
  ovStallActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem',
    paddingTop: '0.25rem',
  },
  ovGoalTitle: {
    fontSize: '0.9375rem',
    fontWeight: 600,
    lineHeight: 1.35,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
  },
  ovGoalEmpty: {
    fontSize: '0.875rem',
    fontWeight: 600,
    lineHeight: 1.35,
    color: 'var(--ui-text-secondary)',
  },
  ovGoalSummary: {
    color: 'var(--ui-text-secondary)',
    lineHeight: 1.4,
    overflowWrap: 'anywhere',
  },
  ovGoalActions: {
    display: 'flex',
    alignItems: 'center',
    marginTop: '0.375rem',
  },
  ovCardHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.5rem',
    fontWeight: 600,
    paddingBottom: '0.25rem',
    minWidth: 0,
  },
  ovRunDot: dotStyle('0.5rem', 'var(--ui-accent)'),
  ovCardHeadCount: {
    color: QUIET_INK,
    fontWeight: 400,
    fontVariantNumeric: 'tabular-nums',
  },
  ovTaskRow: (divided, compact) => ({
    display: 'grid',
    gridTemplateColumns: '0.875rem minmax(0, 1fr)',
    gap: '0.125rem 0.625rem',
    alignItems: 'start',
    padding: compact ? '0.3125rem 0' : '0.5rem 0',
    borderTop: divided ? `1px solid ${DIVIDER}` : 'none',
    minWidth: 0,
  }),
  ovTaskHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.25rem 0.5rem',
    minWidth: 0,
  },
  ovGlyphWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '0.875rem',
    height: '0.875rem',
    marginTop: '0.1875rem',
    flex: 'none',
  },
  ovTaskTitle: (bold) => ({
    ...OV_ELLIPSIS,
    flex: '1 1 5rem',
    fontWeight: bold ? 600 : 400,
    color: 'var(--ui-text-primary)',
    lineHeight: 1.35,
  }),
  ovTaskEnd: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem',
    maxWidth: '100%',
    minWidth: 0,
  },
  ovLoudBadge: {
    ...LOUD,
    fontSize: '0.75rem',
    lineHeight: '1.25rem',
    whiteSpace: 'nowrap',
  },
  ovReviewPill: pillStyle(ATTENTION, 'var(--ui-text-primary)'),
  ovQuietPill: pillStyle(CONTROL_STROKE, 'var(--ui-text-secondary)'),
  ovWaitChips: (open) => ({
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: '0.375rem 0.5rem',
    padding: '0 0.875rem 0.625rem',
    borderBottom: open ? `1px solid ${DIVIDER}` : 'none',
    minWidth: 0,
    boxSizing: 'border-box',
  }),
  ovWaitChip: (clickable) => ({
    font: 'inherit',
    ...pillStyle(ATTENTION, 'var(--ui-text-primary)'),
    height: 'auto',
    minHeight: '1.25rem',
    lineHeight: 1.25,
    padding: '0.125rem 0.4375rem',
    margin: 0,
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    appearance: 'none',
    textAlign: 'left',
    maxWidth: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    cursor: clickable ? 'pointer' : 'default',
  }),
  ovOwnerChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.25rem',
    height: '1.25rem',
    padding: '0 0.4375rem 0 0.1875rem',
    borderRadius: OV_ROUND,
    background: CONTROL_BG,
    border: `1px solid ${DIVIDER}`,
    fontSize: '0.6875rem',
    fontWeight: 400,
    color: 'var(--ui-text-secondary)',
    whiteSpace: 'nowrap',
    flex: 'none',
    maxWidth: '7rem',
    minWidth: 0,
  },
  ovOwnerHandle: { ...OV_ELLIPSIS },
  ovProgressCard: {
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    minWidth: 0,
    boxSizing: 'border-box',
    overflow: 'hidden',
  },
  ovProgressBtn: (open) => ({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem 0.625rem',
    width: '100%',
    padding: '0.625rem 0.875rem',
    border: 'none',
    borderBottom: open ? `1px solid ${DIVIDER}` : 'none',
    background: 'transparent',
    color: 'var(--ui-text-primary)',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    boxSizing: 'border-box',
    minWidth: 0,
  }),
  ovProgressLead: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.5rem',
    flex: '1 1 auto',
    minWidth: 0,
  },
  ovProgressText: { ...OV_ELLIPSIS, fontWeight: 400 },
  ovStrong: { fontWeight: 600 },
  ovProgressEnd: {
    marginInlineStart: 'auto',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem 0.5rem',
    maxWidth: '100%',
  },
  ovCounters: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem 0.5rem',
    fontSize: '0.75rem',
    maxWidth: '100%',
  },
  ovReviewCount: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.25rem',
    color: 'var(--ui-accent)',
    whiteSpace: 'nowrap',
  },
  ovAccentDot: dotStyle('0.375rem', 'var(--ui-accent)'),
  ovMutedCount: {
    color: QUIET_INK,
    whiteSpace: 'nowrap',
  },
  ovChev: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '0.875rem',
    height: '0.875rem',
    color: QUIET_INK,
    flex: 'none',
  },
  ovProgressBody: {
    display: 'flex',
    flexDirection: 'column',
    padding: '0.375rem 0.875rem 0.625rem',
    minWidth: 0,
  },
  ovUpNextHead: (divided) => ({
    ...OV_EYEBROW,
    marginTop: divided ? '0.375rem' : 0,
    paddingTop: divided ? '0.5rem' : '0.125rem',
    paddingBottom: '0.25rem',
    borderTop: divided ? `1px solid ${DIVIDER}` : 'none',
  }),
  ovProgressEmpty: {
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
    padding: '0.25rem 0',
  },
  ovThreadCard: {
    ...OV_COL,
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    padding: '0.6875rem 0.875rem',
  },
  ovThreadBtn: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem 0.5rem',
    width: '100%',
    padding: 0,
    border: 'none',
    background: 'transparent',
    color: 'var(--ui-text-primary)',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    minWidth: 0,
  },
  ovThreadHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem 0.5rem',
    width: '100%',
    minWidth: 0,
  },
  ovThreadDot: (stateKey) =>
    dotStyle(
      '0.5rem',
      { needs_attention: ATTENTION, moving: 'var(--ui-accent)', done: 'var(--ui-success)' }[stateKey] ??
        'var(--ui-text-secondary)',
    ),
  ovThreadName: {
    ...OV_ELLIPSIS,
    flex: '1 1 4rem',
    fontSize: '0.875rem',
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
  },
  ovThreadStateQuiet: {
    fontSize: '0.75rem',
    color: QUIET_INK,
    flex: 'none',
    whiteSpace: 'nowrap',
  },
  ovThreadMeter: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    flex: 'none',
    fontSize: '0.75rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
  },
  ovThreadBar: (empty) => ({
    display: 'inline-flex',
    gap: '2px',
    width: '1.625rem',
    height: '0.25rem',
    borderRadius: '2px',
    overflow: 'hidden',
    background: empty ? CONTROL_STROKE : 'transparent',
    flex: 'none',
  }),
  ovBarSeg: (status, count = 1, grouped = false) => ({
    flexGrow: count,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: grouped ? '2px' : 0,
    borderRadius: '2px',
    background:
      { done: 'var(--ui-success)', working: 'var(--ui-accent)', review: ATTENTION, needs_attention: ATTENTION, attention: ATTENTION }[
        status
      ] ?? CONTROL_STROKE,
  }),
  ovThreadGoal: { ...OV_THREAD_GOAL, marginInlineStart: '1rem' },
  ovThreadGoalPlain: OV_THREAD_GOAL,
  ovThreadNowLabel: {
    fontWeight: 600,
    color: 'var(--ui-text-secondary)',
  },
  ovThreadTasks: {
    display: 'flex',
    flexDirection: 'column',
    marginTop: '0.5rem',
    marginInlineStart: '1rem',
    paddingTop: '0.375rem',
    borderTop: `1px solid ${DIVIDER}`,
    minWidth: 0,
  },
  ovTeamLead: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.75rem',
    padding: '0.625rem 0.75rem',
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    minWidth: 0,
    boxSizing: 'border-box',
  },
  ovLeadBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.125rem',
    minWidth: 0,
    flex: '1 1 auto',
  },
  ovLeadHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.25rem 0.5rem',
    minWidth: 0,
  },
  ovLeadTitle: {
    fontWeight: 600,
    fontSize: '0.875rem',
    color: 'var(--ui-text-primary)',
    ...OV_ELLIPSIS,
  },
  ovLeadState: {
    fontSize: '0.75rem',
    color: QUIET_INK,
    whiteSpace: 'nowrap',
    flex: 'none',
  },
  ovLeadUnread: {
    fontSize: '0.75rem',
    color: 'var(--ui-accent)',
    fontWeight: 600,
    overflowWrap: 'anywhere',
  },
  ovTeamRow: {
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'flex-start',
    gap: `${OV_TEAM_GAP_PX}px`,
    padding: '4px 2px 2px',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  ovTeamTile: (pressed) => ({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '0.25rem',
    width: `${OV_TEAM_TILE_PX}px`,
    minWidth: `${OV_TEAM_TILE_PX}px`,
    flex: 'none',
    padding: 0,
    border: 'none',
    background: 'transparent',
    cursor: 'pointer',
    font: 'inherit',
    fontSize: '0.6875rem',
    color: pressed ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
    fontWeight: pressed ? 600 : 400,
    boxSizing: 'border-box',
  }),
  ovTileWrap: (pressed) => tileRingStyle(pressed),
  ovTileBox: (pressed) =>
    tileRingStyle(pressed, {
      gap: '1px',
      width: `${ANT_SIZES.members.width}px`,
      height: `${ANT_SIZES.members.height}px`,
      background: CARD_BG,
      color: 'var(--ui-text-primary)',
      fontSize: '0.8125rem',
      fontWeight: 600,
    }),
  ovStatusDot: (status) =>
    tileDotStyle({ working: 'var(--ui-accent)', review: ATTENTION }[status] ?? 'var(--ui-text-secondary)'),
  ovAttnMark: {
    position: 'absolute',
    right: '-2px',
    bottom: '-2px',
    width: '0.875rem',
    height: '0.875rem',
    borderRadius: '3px',
    border: `2px solid ${STAGE_BG}`,
    boxSizing: 'border-box',
    background: ATTENTION,
    color: 'var(--ui-bg-chrome)',
    fontSize: '0.5625rem',
    fontWeight: 700,
    lineHeight: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ovTileAttnWord: {
    ...LOUD,
    fontSize: '0.625rem',
    lineHeight: 1.15,
    padding: '0.0625rem 0.25rem',
    maxWidth: `${OV_TEAM_TILE_PX}px`,
    textAlign: 'center',
    overflowWrap: 'break-word',
    boxSizing: 'border-box',
  },
  ovTeamLabel: {
    ...OV_ELLIPSIS,
    maxWidth: `${OV_TEAM_TILE_PX}px`,
    textAlign: 'center',
  },
  ovTeamUnread: {
    fontSize: '0.625rem',
    lineHeight: 1.2,
    color: 'var(--ui-accent)',
    fontWeight: 600,
    textAlign: 'center',
    maxWidth: `${OV_TEAM_TILE_PX}px`,
    overflowWrap: 'anywhere',
  },
  ovLeadUnreadClosed: {
    fontSize: '0.75rem',
    color: QUIET_INK,
    fontWeight: 400,
    overflowWrap: 'anywhere',
  },
  ovTeamUnreadClosed: {
    fontSize: '0.625rem',
    lineHeight: 1.2,
    color: QUIET_INK,
    fontWeight: 400,
    textAlign: 'center',
    maxWidth: `${OV_TEAM_TILE_PX}px`,
    overflowWrap: 'anywhere',
  },
  ovOutcomeCard: {
    ...OV_COL,
    gap: '0.25rem',
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    padding: '0.625rem 0.75rem',
    boxSizing: 'border-box',
  },
  ovOutcomeSummary: {
    fontSize: '0.8125rem',
    lineHeight: 1.4,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  ovOutcomeMeta: {
    fontSize: '0.75rem',
    lineHeight: 1.35,
    color: QUIET_INK,
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  attentionBlock: {
    ...OV_COL,
    gap: '0.375rem',
    border: `1px solid ${ATTENTION}`,
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    padding: '0.625rem 0.875rem',
  },
  attentionLine: {
    fontSize: '0.75rem',
    lineHeight: 1.4,
    color: 'var(--ui-text-primary)',
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  ovPreviewRow: OV_PREVIEW_ROW,
  ovPreviewTask: { ...OV_PREVIEW_ROW, gridColumn: '2', lineHeight: 1.35 },
  ovPreviewThread: { ...OV_PREVIEW_ROW, marginTop: '0.125rem', marginInlineStart: '1rem' },
  ovPreviewText: { ...OV_ELLIPSIS, flex: '0 1 auto' },
  ovPreviewSeq: {
    display: 'inline-flex',
    alignItems: 'baseline',
    flex: 'none',
    whiteSpace: 'pre',
  },
})

addMessages({
  en: {
    'overview.goal': 'Goal',
    'overview.noGoal': 'No goal recorded.',
    'overview.running': 'Running',
    'overview.progressCount': '{done} of {n}',
    'overview.progressTasks': 'tasks done',
    'overview.progressTasks.one': 'task done',
    'overview.upNext': 'Up next · {n}',
    'overview.progressEmpty': 'No completed, paused, or queued tasks.',
    'overview.threads': 'Plan threads',
    'overview.untitledThread': 'Thread {n}',
    'overview.now': 'Now',
    'overview.lastUpdate': 'Last update',
    'overview.team': 'Team',
    'overview.start.heading': 'Your Swarm is starting',
    'overview.start.step1.title': 'One goal',
    'overview.start.step1.body': 'The {coordinator} splits it into tasks.',
    'overview.start.step2.title': 'Many workers',
    'overview.start.step2.body': 'Each takes a task. Independent tasks can run in parallel.',
    'overview.start.step3.title': 'One board',
    'overview.start.step3.body': 'Updates land here. You step in only when asked.',
    'overview.start.wait': 'Waiting for the first worker update',
    'overview.all': 'All',
    'overview.noMembers': 'No Members registered yet.',
    'overview.copy': 'Copy to composer',
    'overview.filterMember': '@{name} — {status}',
    'overview.filterMemberUnread': '@{name} — {status}, {unread}',
    'overview.moreMembers': '+{n} more Members',
    'thread.state.moving': 'Moving',
    'thread.state.done': 'Done',
    'thread.state.stopped': 'Stopped',
    'thread.state.queued': 'Not started',
    'thread.state.queued_partial': 'Queued',
    'count.working': '{n} working',
    'count.review': '{n} in review',
    'count.needs_attention': '{n} need attention',
    'count.needs_attention.one': '{n} needs attention',
    'count.done': '{n} done',
    'count.done.one': '{n} done',
    'count.idle': '{n} stopped',
    'count.idle.one': '{n} stopped',
    'count.queued': '{n} queued',
    'member.unread': '{n} unread mentions',
    'member.unread.one': '{n} unread mention',
    'member.unreadClosed': '{n} unread when closed',
    'member.unreadClosed.one': '{n} unread when closed',
    'overview.outcome': 'Outcome',
    'overview.closedBySystem': 'Swarm closed by the system',
    'stall.headline': 'Stalled Swarm: no Member working',
    'leadEnded.title': 'Lead ended',
    'leadEnded.body': "The Lead's session has ended, so nobody will continue this Swarm.",
    'leadEnded.copy': 'Copy close command',
    'stall.acknowledge': 'Acknowledge',
    'stall.acknowledged': 'Acknowledged · still stalled',
    'stall.undo': 'Undo',
    'stall.pill': 'idle {minutes} min / threshold {threshold} min',
    'stall.idle': 'No activity for {minutes} min (threshold {threshold} min).',
    'summary.head': 'Swarm Board status for "{title}" ({id}): {counts}.',
    'summary.stalled': 'Stalled: {reason}.',
    'summary.member': '@{name}: {status} (rule: {rule})',
    'summary.ask': 'Please read the Board and decide the next step.',
    'thread.state.needs_attention': 'Needs attention',
    'attention.needsYou': ': nobody is running, and the next step needs your message to the Lead',
    'attention.lead.stopped_with_handoff': 'Lead: continue @{name}, stopped with an unread handoff',
    'attention.lead.ended_with_unread': 'Lead: continue @{name}, its Run ended with unread Mentions',
    'attention.lead.run_unconfirmed': 'Lead: check @{name}, its Run is open but silent (unconfirmed)',
    'attention.lead.unanswered_question': "Lead: answer @{name}'s question",
    'attention.lead.unknown': 'Lead: check @{name}, the cause is unknown',
    'attention.fact.stopped_with_handoff': '@{name} stopped with an unread handoff',
    'attention.fact.ended_with_unread': "@{name}'s Run ended with unread Mentions",
    'attention.fact.run_unconfirmed': "@{name}'s Run is open but silent (unconfirmed)",
    'attention.fact.unanswered_question': "@{name}'s question has no answer yet",
    'attention.fact.unknown': '@{name} needs attention, the cause is unknown',
    'attention.fact.not_dispatched': "@{name}'s task was never dispatched",
    'attention.wait': '@{name} waits on @{actor}',
    'attention.openPost': 'Open post #{seq} on the Board',
    'overview.waitChip': '{n} waiting on @{name}',
    'overview.waitChip.one': '{n} waiting on @{name}',
    'overview.waitPeople': 'Waiting on {n} people',
    'stall.reason.unanswered_question': "A Member's question has no answer yet.",
    'stall.reason.ended_with_unread': "A Member's Run ended with unread Mentions.",
    'stall.reason.stopped_with_handoff': 'A Member stopped with an unread handoff.',
    'stall.reason.run_unconfirmed': "A Member's Run is open but silent (unconfirmed), so it does not count as running.",
    'stall.reason.no_activity': 'The remaining work is still queued: no Member has started it.',
    'stall.reason.unknown': 'The cause is unknown.',
    'attention.lead.not_dispatched': "Lead: send @{name}'s task again, it was never dispatched",
    'stall.reason.not_dispatched': "A Member's task was never dispatched.",
    'stall.pillContext': 'Newest post #{seq}, for context',
  },
  'pt-BR': {
    'overview.goal': 'Objetivo',
    'overview.noGoal': 'Nenhum objetivo registrado.',
    'overview.running': 'Em execução',
    'overview.progressCount': '{done} de {n}',
    'overview.progressTasks': 'tarefas concluídas',
    'overview.progressTasks.one': 'tarefa concluída',
    'overview.upNext': 'Próximas · {n}',
    'overview.progressEmpty': 'Nenhuma tarefa concluída, parada ou na fila.',
    'overview.threads': 'Frentes do Plano',
    'overview.untitledThread': 'Frente {n}',
    'overview.now': 'Agora',
    'overview.lastUpdate': 'Última atualização',
    'overview.team': 'Equipe',
    'overview.start.heading': 'Seu Swarm está começando',
    'overview.start.step1.title': 'Um objetivo',
    'overview.start.step1.body': 'O {coordinator} divide em tarefas.',
    'overview.start.step2.title': 'Muitos workers',
    'overview.start.step2.body': 'Cada um pega uma tarefa; tarefas independentes podem rodar em paralelo.',
    'overview.start.step3.title': 'Um Board',
    'overview.start.step3.body': 'As atualizações chegam aqui. Você só entra quando for chamado.',
    'overview.start.wait': 'Aguardando a primeira atualização de um worker',
    'overview.all': 'Todos',
    'overview.noMembers': 'Nenhum Membro registrado ainda.',
    'overview.copy': 'Copiar para o composer',
    'overview.filterMember': '@{name} — {status}',
    'overview.filterMemberUnread': '@{name} — {status}, {unread}',
    'overview.moreMembers': '+{n} mais Membros',
    'thread.state.moving': 'Em andamento',
    'thread.state.done': 'Concluída',
    'thread.state.stopped': 'Parada',
    'thread.state.queued': 'Não iniciado',
    'thread.state.queued_partial': 'Na fila',
    'count.working': '{n} trabalhando',
    'count.review': '{n} em revisão',
    'count.needs_attention': '{n} precisam de atenção',
    'count.needs_attention.one': '{n} precisa de atenção',
    'count.done': '{n} concluídos',
    'count.done.one': '{n} concluído',
    'count.idle': '{n} parados',
    'count.idle.one': '{n} parado',
    'count.queued': '{n} na fila',
    'member.unread': '{n} menções não lidas',
    'member.unread.one': '{n} menção não lida',
    'member.unreadClosed': '{n} não lidas ao encerrar',
    'member.unreadClosed.one': '{n} não lida ao encerrar',
    'overview.outcome': 'Resultado',
    'overview.closedBySystem': 'Swarm encerrado pelo sistema',
    'stall.headline': 'Swarm parado: nenhum Membro trabalhando',
    'leadEnded.title': 'Lead terminou',
    'leadEnded.body': 'A sessão do Lead terminou, então ninguém vai continuar este Swarm.',
    'leadEnded.copy': 'Copiar comando de encerramento',
    'stall.acknowledge': 'Marcar como visto',
    'stall.acknowledged': 'Visto · ainda parado',
    'stall.undo': 'Desfazer',
    'stall.pill': 'sem atividade {minutes} min / limite {threshold} min',
    'stall.idle': 'Sem atividade há {minutes} min (limite de {threshold} min).',
    'summary.head': 'Status do Swarm Board para "{title}" ({id}): {counts}.',
    'summary.stalled': 'Swarm parado: {reason}.',
    'summary.member': '@{name}: {status} (regra: {rule})',
    'summary.ask': 'Leia o Board e decida o próximo passo.',
    'thread.state.needs_attention': 'Precisa de atenção',
    'attention.needsYou': ': ninguém está em execução, e o próximo passo depende de uma mensagem sua ao Lead',
    'attention.lead.stopped_with_handoff': 'Lead: continuar @{name}, que parou com um handoff não lido',
    'attention.lead.ended_with_unread': 'Lead: continuar @{name}, cujo Run terminou com menções não lidas',
    'attention.lead.run_unconfirmed': 'Lead: verificar @{name}, cujo Run está aberto, mas em silêncio (não confirmado)',
    'attention.lead.unanswered_question': 'Lead: responder à pergunta de @{name}',
    'attention.lead.unknown': 'Lead: verificar @{name}, a causa é desconhecida',
    'attention.fact.stopped_with_handoff': '@{name} parou com um handoff não lido',
    'attention.fact.ended_with_unread': 'O Run de @{name} terminou com menções não lidas',
    'attention.fact.run_unconfirmed': 'O Run de @{name} está aberto, mas em silêncio (não confirmado)',
    'attention.fact.unanswered_question': 'A pergunta de @{name} ainda não tem resposta',
    'attention.fact.unknown': '@{name} precisa de atenção, a causa é desconhecida',
    'attention.fact.not_dispatched': 'A tarefa de @{name} nunca foi despachada',
    'attention.wait': '@{name} aguarda @{actor}',
    'attention.openPost': 'Abrir o post #{seq} no Board',
    'overview.waitChip': '{n} aguardam @{name}',
    'overview.waitChip.one': '{n} aguarda @{name}',
    'overview.waitPeople': 'Aguardando {n} pessoas',
    'stall.reason.unanswered_question': 'A pergunta de um Membro ainda não tem resposta.',
    'stall.reason.ended_with_unread': 'O Run de um Membro terminou com menções não lidas.',
    'stall.reason.stopped_with_handoff': 'Um Membro parou com um handoff não lido.',
    'stall.reason.run_unconfirmed': 'O Run de um Membro está aberto, mas em silêncio (não confirmado), e não conta como em execução.',
    'stall.reason.no_activity': 'O trabalho restante continua na fila: nenhum Membro o começou.',
    'stall.reason.unknown': 'A causa é desconhecida.',
    'attention.lead.not_dispatched': 'Lead: reenviar a tarefa de @{name}, que nunca foi despachada',
    'stall.reason.not_dispatched': 'A tarefa de um Membro nunca foi despachada.',
    'stall.pillContext': 'Post mais recente #{seq}, como contexto',
  },
})

const STATUSES = ['working', 'review', 'needs_attention', 'done', 'idle', 'queued']

/** A free-form Plan value as text: strings as they are, objects by `title|label|name|id`. */
export function planText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['title', 'label', 'name', 'id']) if (typeof value[key] === 'string') return value[key]
  }
  return JSON.stringify(value)
}

export function planThreads(plan) {
  const threads = plan?.threads
  if (Array.isArray(threads)) return threads.map(planText).filter(Boolean)
  if (threads && typeof threads === 'object') return Object.entries(threads).map(([k, v]) => `${k}: ${planText(v)}`)
  return []
}

export function planTask(plan, name) {
  const tasks = plan?.tasks
  return tasks && typeof tasks === 'object' && !Array.isArray(tasks) ? planText(tasks[name]) : ''
}

// Member tiles, most urgent first: urgent workers stay visible when excess collapses into +N.
const URGENCY = ['needs_attention', 'review', 'working', 'idle', 'queued', 'done']
const urgencyOf = (status) => (URGENCY.includes(status) ? URGENCY.indexOf(status) : URGENCY.length)
/** A sorted copy for display; Array#sort is stable, so equal statuses keep the API's order. */
export const byUrgency = (rows) => [...rows].sort((a, b) => urgencyOf(a.status) - urgencyOf(b.status))

// A Member that stopped without [done] also waits on the Lead: continue it or accept it.
const NEEDS_DECISION = ['needs_attention', 'review', 'idle']

/** The text "Copy to composer" hands the Lead: counts, the Stall, and who needs a decision. */
export function statusSummary(detail, t) {
  const counts = STATUSES.map((s) => t(`count.${s}`, { n: detail.overview?.counts?.[s] ?? 0 })).join(', ')
  const lines = [t('summary.head', { title: detail.swarm?.title ?? detail.id, id: detail.id, counts })]
  if (detail.stall?.stalled) lines.push(t('summary.stalled', { reason: detail.stall.reason ?? '' }))
  for (const row of detail.overview?.members ?? []) {
    if (row.name !== LEAD_NAME && NEEDS_DECISION.includes(row.status)) {
      lines.push(t('summary.member', { name: row.name, status: labelOf(t, 'status', row.status), rule: row.rule }))
    }
  }
  lines.push(t('summary.ask'))
  return lines.join('\n')
}

const memberTipLabel = (row, t) => t('member.tip', { rule: labelOf(t, 'rule', row.rule), run: labelOf(t, 'run', row.run_state) })

function countTaskStatuses(tasks) {
  const totals = { done: 0, review: 0, working: 0, needs_attention: 0, idle: 0, queued: 0, total: tasks.length }
  for (const task of tasks) {
    if (task.status in totals) totals[task.status] += 1
  }
  return totals
}

function threadIsOpen(threadChoices, thread) {
  return (
    thread.total > 0 &&
    (threadChoices.has(thread.id) ? threadChoices.get(thread.id) : thread.stateKey === 'needs_attention')
  )
}

/** Message key (`overview.now` or `overview.lastUpdate`) for a Plan thread's preview label. */
function threadPreviewLabelKey(thread, preview, overviewByName) {
  const working = (name) => {
    const row = name ? overviewByName?.get(name) : null
    return (
      row != null &&
      row.run_state !== 'killed' &&
      (row.status === 'working' || row.status === 'review' || (!isLeadMember(row) && row.run_state === 'running'))
    )
  }
  if (thread.stateKey === 'done') {
    return thread.tasks.some((task) => working(task.owner)) ? 'overview.now' : 'overview.lastUpdate'
  }
  if (thread.stateKey === 'moving') {
    return working(preview?.owner) ? 'overview.now' : 'overview.lastUpdate'
  }
  return 'overview.now'
}

/** Newest non-empty `last_post_preview` among owners in `tasks`, ranked by `last_post_seq`, with its `owner`. */
function newestThreadPreview(tasks, overviewByName, messages) {
  let best = null
  let bestSeq = -1
  const seen = new Set()
  for (const task of tasks) {
    if (!task.owner || seen.has(task.owner)) continue
    seen.add(task.owner)
    const row = overviewByName.get(task.owner)
    const resolved = resolvePreview(row, messages)
    if (!resolved) continue
    const rawSeq =
      typeof row?.last_post_seq === 'number' && Number.isInteger(row.last_post_seq) && row.last_post_seq > 0
        ? row.last_post_seq
        : null
    const rank = rawSeq ?? 0
    if (best === null || rank > bestSeq) {
      best = { text: resolved.text, raw: resolved.raw, seq: rawSeq, owner: task.owner }
      bestSeq = rank
    }
  }
  return best
}

const TASK_GLYPHS = {
  working: { r: 5.25, stroke: 'var(--ui-accent)', sw: 1.6, dash: '24 9', cap: 'round' },
  review: { r: 5.25, stroke: ATTENTION, sw: 1.6 },
  done: {
    r: 5.5,
    fill: 'var(--ui-success)',
    fillOpacity: 0.22,
    stroke: 'var(--ui-success)',
    sw: 1.4,
    path: { d: 'M4.3 7.2 6.1 9 9.7 5.2', sw: 1.5, join: 'round' },
  },
  needs_attention: { r: 5.5, stroke: ATTENTION, sw: 1.6, path: { d: 'M7 4v3.4M7 9.6v.4', sw: 1.6 } },
  idle: { r: 5.25, stroke: 'var(--ui-text-secondary)', sw: 1.4, path: { d: 'M5.5 5v4M8.5 5v4', sw: 1.4 } },
  queued: { r: 5.25, stroke: 'var(--ui-text-secondary)', sw: 1.3, dash: '2 2' },
}

function TaskGlyph({ status }) {
  const ref = useRef(null)
  useEffect(() => {
    const el = ref.current
    if (status !== 'working' || reducedMotion() || typeof el?.animate !== 'function') return undefined
    const animation = el.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
      duration: 1100,
      iterations: Infinity,
    })
    return () => animation.cancel()
  }, [status])

  const spec = TASK_GLYPHS[status] ?? TASK_GLYPHS.queued
  return h(
    'svg',
    { ref, width: 14, height: 14, viewBox: '0 0 14 14', 'aria-hidden': 'true' },
    h('circle', {
      cx: 7,
      cy: 7,
      r: spec.r,
      fill: spec.fill ?? 'none',
      ...(spec.fillOpacity != null ? { fillOpacity: spec.fillOpacity } : {}),
      stroke: spec.stroke,
      strokeWidth: spec.sw,
      ...(spec.dash ? { strokeDasharray: spec.dash } : {}),
      ...(spec.cap ? { strokeLinecap: spec.cap } : {}),
    }),
    spec.path
      ? h('path', {
          d: spec.path.d,
          fill: 'none',
          stroke: spec.stroke,
          strokeWidth: spec.path.sw,
          strokeLinecap: 'round',
          ...(spec.path.join ? { strokeLinejoin: spec.path.join } : {}),
        })
      : null,
  )
}

function TaskStatusPill({ status, row, waitTargets, t }) {
  const label =
    status === 'needs_attention' && waitTargets?.length === 1
      ? t('members.waitingOn', { names: `@${waitTargets[0]}` })
      : labelOf(t, 'status', status)
  const style = status === 'needs_attention' ? S.ovLoudBadge : status === 'review' ? S.ovReviewPill : S.ovQuietPill
  const pill = h('span', { style, 'data-status': status, tabIndex: row ? 0 : undefined }, ' ', label)
  return row ? h(Tip, { label: memberTipLabel(row, t) }, pill) : pill
}

function OwnerChip({ owner }) {
  if (!owner) return null
  return h(
    'span',
    { style: S.ovOwnerChip, 'data-owner-chip': owner },
    h(Ant, { name: owner, pose: 'still', size: 'chip' }),
    h('span', { style: S.ovOwnerHandle }, ' ', `@${owner}`),
  )
}

function SeqLink({ seq, detailId, attr = 'data-preview-seq', wrap = true }) {
  const { app, state, t } = useBoard()
  const id = detailId ?? state.detail?.id ?? state.selectedId
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= 0 || !id) return null
  const children = [
    h('span', { key: 'sep', 'aria-hidden': 'true' }, ' · '),
    h(
      'button',
      {
        key: 'btn',
        type: 'button',
        style: S.link,
        [attr]: String(seq),
        'aria-label': t('attention.openPost', { seq }),
        onClick: () => app.showPost(id, seq),
      },
      `#${seq}`,
    ),
  ]
  return wrap ? h('span', { style: S.ovPreviewSeq }, ...children) : h(React.Fragment, null, ...children)
}

function TaskRow({ task, row, waitTargets, messages, t, divided, compact, showPreview, boldTitle, dataAttr }) {
  const showPill = task.status === 'needs_attention' || task.status === 'review' || task.status === 'idle'
  const glyphTip = Boolean(row && !showPill)
  const glyphTrigger = h(
    'span',
    {
      style: S.ovGlyphWrap,
      tabIndex: glyphTip ? 0 : undefined,
      'aria-hidden': glyphTip ? undefined : 'true',
    },
    h(TaskGlyph, { status: task.status }),
  )
  const previewInfo = showPreview ? resolvePreview(row, messages) : null
  return h(
    'div',
    { style: S.ovTaskRow(divided, compact), ...(dataAttr ? { [dataAttr]: '' } : {}) },
    glyphTip ? h(Tip, { label: memberTipLabel(row, t) }, glyphTrigger) : glyphTrigger,
    h(
      'div',
      { style: S.ovTaskHead },
      h('span', { style: S.ovTaskTitle(boldTitle), title: task.title }, ' ', task.title),
      showPill || task.owner
        ? h(
            'span',
            { style: S.ovTaskEnd },
            showPill ? h(TaskStatusPill, { status: task.status, row, waitTargets, t }) : null,
            task.owner ? h(OwnerChip, { owner: task.owner }) : null,
          )
        : null,
    ),
    previewInfo
      ? h(
          'div',
          { style: S.ovPreviewTask },
          h('span', { style: S.ovPreviewText, title: previewInfo.raw }, ' ', previewInfo.text),
          h(SeqLink, { seq: row?.last_post_seq }),
        )
      : null,
  )
}

const renderTaskRows = (
  tasks,
  overviewByName,
  t,
  { prefix = '', divided = false, compact = true, showPreview = false, boldTitle = false, dataAttr, messages } = {},
) =>
  tasks.map((task, i) => {
    const row = task.owner ? overviewByName.get(task.owner) : null
    return h(TaskRow, {
      key: `${prefix}${i}-${task.title}-${task.owner ?? ''}`,
      task,
      row,
      waitTargets: waitTargetsOf(row, overviewByName),
      messages,
      t,
      divided,
      compact,
      showPreview,
      boldTitle,
      dataAttr,
    })
  })

const RING_ARCS = [
  ['done', 'var(--ui-success)'],
  ['review', ATTENTION],
  ['working', 'var(--ui-accent)'],
]

const RING_COMPLETE = { r: 9, fillOpacity: 0.22, d: 'M5.1 9.2 7.7 11.8 12.9 6.4', sw: 2 }

function ProgressRing({ totals }) {
  const total = totals.total || 0
  if (total > 0 && totals.done === total) {
    return h(
      'svg',
      {
        width: 18,
        height: 18,
        viewBox: '0 0 18 18',
        'aria-hidden': 'true',
        'data-progress-ring': '',
        'data-progress-complete': '',
        'data-ring-done': String(totals.done),
        'data-ring-review': String(totals.review),
        'data-ring-working': String(totals.working),
        'data-ring-total': String(totals.total),
        style: { flex: 'none' },
      },
      h('circle', { cx: 9, cy: 9, r: RING_COMPLETE.r, fill: 'var(--ui-success)', fillOpacity: RING_COMPLETE.fillOpacity }),
      h('path', {
        d: RING_COMPLETE.d,
        fill: 'none',
        stroke: 'var(--ui-success)',
        strokeWidth: RING_COMPLETE.sw,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
    )
  }
  let offset = 0
  const arcs = RING_ARCS.map(([key, stroke]) => {
    const pct = total > 0 ? (totals[key] / total) * 100 : 0
    const start = offset
    offset += pct
    if (pct <= 0) return null
    return h('circle', {
      key,
      cx: 9,
      cy: 9,
      r: 7,
      fill: 'none',
      stroke,
      strokeWidth: 2.4,
      pathLength: 100,
      strokeDasharray: `${pct} 100`,
      ...(start > 0 ? { strokeDashoffset: -start } : {}),
      transform: 'rotate(-90 9 9)',
    })
  })
  return h(
    'svg',
    {
      width: 18,
      height: 18,
      viewBox: '0 0 18 18',
      'aria-hidden': 'true',
      'data-progress-ring': '',
      'data-ring-done': String(totals.done),
      'data-ring-review': String(totals.review),
      'data-ring-working': String(totals.working),
      'data-ring-total': String(totals.total),
      style: { flex: 'none' },
    },
    h('circle', { cx: 9, cy: 9, r: 7, fill: 'none', stroke: CONTROL_STROKE, strokeWidth: 2.4 }),
    ...arcs,
  )
}

const ATTENTION_ROW_REASONS = new Set([
  'stopped_with_handoff',
  'ended_with_unread',
  'run_unconfirmed',
  'unanswered_question',
  'not_dispatched',
])
const ATTENTION_STALL_REASONS = new Set([...ATTENTION_ROW_REASONS, 'no_activity', 'unknown'])
const attentionRowReason = (reason) => (ATTENTION_ROW_REASONS.has(reason) ? reason : 'unknown')
const attentionStallReason = (reason) => (ATTENTION_STALL_REASONS.has(reason) ? reason : 'unknown')
const attentionSeq = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

function attentionModel(detail) {
  if (!detail?.swarm || !isActive(detail.swarm)) {
    return { needsYou: false, lines: [], shownRowReasons: new Set() }
  }
  const needsYou = detail.stall?.needs_you === true && detail.leadEnded !== true
  // An ended Lead takes no instruction: its lines state the Member's fact instead.
  const leadKind = detail.leadEnded === true ? 'fact' : 'lead'
  const leadLines = []
  const waitLines = []
  const seen = new Set()
  const shownRowReasons = new Set()
  for (const row of detail.overview?.members ?? []) {
    if (!row || row.status !== 'needs_attention' || !row.name || row.name === LEAD_NAME) continue
    const reason = attentionRowReason(row.reason)
    const dedupKey = `${row.name}\u0000${reason}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    shownRowReasons.add(reason)
    const actor = typeof row.next_actor === 'string' && row.next_actor.trim() ? row.next_actor.trim() : null
    const seq = attentionSeq(row.evidence_seq)
    if (reason === 'unanswered_question' && actor && actor !== LEAD_NAME) {
      waitLines.push({ kind: 'wait', member: row.name, reason, actor, seq })
    } else {
      leadLines.push({ kind: leadKind, member: row.name, reason, seq })
    }
  }
  const lines = [
    ...(needsYou ? [{ kind: 'needs_you', seq: attentionSeq(detail.stall?.evidence_seq) }] : []),
    ...leadLines,
    ...waitLines,
  ]
  return { needsYou, lines, shownRowReasons }
}

const compareCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function waitTargetsOf(row, overviewByName) {
  if (
    !row ||
    !row.name ||
    isLeadMember(row) ||
    isKilledMember(null, row) ||
    row.status !== 'needs_attention' ||
    row.reason !== 'unanswered_question' ||
    !Array.isArray(row.waiting_on) ||
    !row.waiting_on.length
  ) {
    return []
  }
  const seen = new Set()
  const targets = []
  for (const raw of row.waiting_on) {
    const target = typeof raw === 'string' ? raw.trim() : ''
    if (!target || seen.has(target)) continue
    seen.add(target)
    if (overviewByName && isKilledMember(null, overviewByName.get(target))) continue
    targets.push(target)
  }
  return targets
}

function overviewWaitChips(overviewByName, selectedMember) {
  const rows = selectedMember
    ? overviewByName.has(selectedMember)
      ? [overviewByName.get(selectedMember)]
      : []
    : [...overviewByName.values()]
  const byTarget = new Map()
  for (const row of rows) {
    const targets = waitTargetsOf(row, overviewByName)
    if (!targets.length) continue
    const seq =
      typeof row.evidence_seq === 'number' && Number.isInteger(row.evidence_seq) && row.evidence_seq > 0
        ? row.evidence_seq
        : null
    for (const name of targets) {
      const entry = byTarget.get(name) ?? { name, count: 0, seq: null }
      entry.count += 1
      if (seq !== null && (entry.seq === null || seq > entry.seq)) entry.seq = seq
      byTarget.set(name, entry)
    }
  }
  return [...byTarget.values()]
    .sort((a, b) => b.count - a.count || compareCodePoint(a.name, b.name))
    .slice(0, 2)
}

function runningWaitGroups(waitingTasks, overviewByName) {
  const byKey = new Map()
  for (const task of waitingTasks) {
    const targets = task.owner ? waitTargetsOf(overviewByName.get(task.owner), overviewByName) : []
    if (!targets.length) continue
    const key = targets.join('\u0000')
    let group = byKey.get(key)
    if (!group) {
      group = { key, targets, tasks: [] }
      byKey.set(key, group)
    }
    group.tasks.push(task)
  }
  return [...byKey.values()]
}

function threadWaitTargets(thread, overviewByName) {
  if (thread.stateKey !== 'needs_attention') return []
  const blocked = thread.tasks.filter((task) => task.status === 'needs_attention')
  if (!blocked.length) return []
  const union = new Set()
  for (const task of blocked) {
    const targets = task.owner ? waitTargetsOf(overviewByName.get(task.owner), overviewByName) : []
    if (!targets.length) return []
    for (const target of targets) union.add(target)
  }
  return [...union].sort(compareCodePoint)
}

function AttentionSection({ detail, model }) {
  const { t } = useBoard()
  if (!model.lines.length) return null
  return h(
    'section',
    {
      style: S.attentionBlock,
      'data-overview-section': 'attention',
      'data-attention-block': '',
      'aria-label': t(model.needsYou ? 'chip.needsYou' : 'chip.needsAttention'),
    },
    ...model.lines.map((line) => {
      if (line.kind === 'needs_you') {
        return h(
          'div',
          { key: 'needs_you', style: S.attentionLine, 'data-attention-line': 'needs_you' },
          h('span', { style: S.loud, 'data-needs-you': '' }, t('chip.needsYou')),
          t('attention.needsYou'),
          h(SeqLink, { detailId: detail.id, seq: line.seq, attr: 'data-attention-seq', wrap: false }),
        )
      }
      const text =
        line.kind === 'wait'
          ? t('attention.wait', { name: line.member, actor: line.actor })
          : t(`attention.${line.kind}.${line.reason}`, { name: line.member })
      return h(
        'div',
        {
          key: `${line.kind}:${line.member}:${line.reason}`,
          style: S.attentionLine,
          'data-attention-line': line.kind,
          'data-member': line.member,
          'data-reason': line.reason,
        },
        text,
        h(SeqLink, { detailId: detail.id, seq: line.seq, attr: 'data-attention-seq', wrap: false }),
      )
    }),
  )
}

function StallBanner({ detail, stall, shownRowReasons }) {
  const { app, t } = useBoard()
  const minutes = Math.max(1, Math.round((stall.idle_seconds ?? 0) / 60))
  const threshold = Math.round((stall.threshold_seconds ?? 0) / 60)
  const hasPosts = (detail.headSeq ?? 0) > 0
  const pillText = t('stall.pill', { minutes, threshold })
  const pillContext = hasPosts ? t('stall.pillContext', { seq: detail.headSeq }) : undefined
  const reason = attentionStallReason(stall.reason)
  const hideReason = ATTENTION_ROW_REASONS.has(reason) && Boolean(shownRowReasons?.has(reason))
  return h(
    'section',
    { role: 'alert', style: S.banner, 'data-overview-section': 'stall', 'data-stall-banner': '' },
    h('span', { style: S.tint, 'aria-hidden': 'true', 'data-stall-tint': '' }),
    h('span', { style: S.ovStallDot, 'aria-hidden': 'true' }),
    h(
      'div',
      { style: S.ovStallBody },
      h(
        'div',
        { style: S.ovStallHead },
        h('strong', { style: S.ovStallHeadline }, t('stall.headline')),
        h(
          'button',
          {
            type: 'button',
            'data-stall-pill': '',
            disabled: !hasPosts,
            'aria-label': hasPosts ? `${pillText}. ${pillContext}` : undefined,
            title: pillContext,
            style: S.ovStallPill(!hasPosts),
            onClick: hasPosts ? () => app.showPost(detail.id, detail.headSeq) : undefined,
          },
          ' ',
          pillText,
        ),
      ),
      !hideReason ? h('span', { style: S.ovStallText, 'data-stall-reason': '' }, ' ', t(`stall.reason.${reason}`)) : null,
      h('span', { style: S.ovStallMeta }, ' ', t('stall.idle', { minutes, threshold })),
      h(
        'div',
        { style: S.ovStallActions },
        stall.needs_you !== true && detail.stallEpisode
          ? h(
              Button,
              {
                type: 'button',
                variant: 'outline',
                size: 'xs',
                'data-stall-acknowledge': '',
                onClick: () => app.acknowledgeStall(detail.id, detail.stallEpisode),
              },
              t('stall.acknowledge'),
            )
          : null,
        h(CopyCloseButton, { id: detail.id }),
      ),
    ),
  )
}

/** Copies the CLI close preview of Swarm `id` (the same command as the Lead ended section). */
function CopyCloseButton({ id }) {
  const { app, t } = useBoard()
  return h(
    Button,
    { type: 'button', variant: 'outline', size: 'xs', 'data-copy-close': '', onClick: () => app.copyCloseCommand(id) },
    t('leadEnded.copy'),
  )
}

/** An Acknowledged Stall: the viewer marked this Stall episode as seen on this Desktop, so it shows
 *  quietly until a new episode starts. The Swarm is still stalled and nothing was sent. */
function StallAcknowledgedSection({ detail }) {
  const { app, t } = useBoard()
  return h(
    'section',
    { style: S.ovGroup, 'data-overview-section': 'stall-acknowledged', 'data-stall-acknowledged': '' },
    h('span', { style: S.ovStallMeta, 'data-stall-acknowledged-text': '' }, t('stall.acknowledged')),
    h(
      'div',
      { style: S.ovStallActions },
      h(
        Button,
        { type: 'button', variant: 'outline', size: 'xs', 'data-stall-undo': '', onClick: () => app.undoStallAck(detail.id) },
        t('stall.undo'),
      ),
      h(CopyCloseButton, { id: detail.id }),
    ),
  )
}

/** The quiet state of a stalled Swarm whose Lead session Hermes recorded as ended: nobody will
 *  continue it, and the operator closes it with the CLI (the copied command only previews). */
function LeadEndedSection({ detail }) {
  const { app, t } = useBoard()
  return h(
    'section',
    { style: S.ovGroup, 'data-overview-section': 'lead-ended' },
    h('div', { style: S.ovSecHead, 'data-lead-ended-title': '' }, t('leadEnded.title')),
    h('div', { style: S.muted, 'data-lead-ended-body': '' }, t('leadEnded.body')),
    h(
      'div',
      null,
      h(
        Button,
        { type: 'button', variant: 'outline', size: 'xs', 'data-copy-close': '', onClick: () => app.copyCloseCommand(detail.id) },
        t('leadEnded.copy'),
      ),
    ),
  )
}

function OutcomeSection({ detail }) {
  const { state, t } = useBoard()
  if (detail.swarm?.state !== 'closed') return null
  const close = acceptedCloseOf(detail.swarm.state, boardMessages(detail, state.history))
  if (!close) return null
  const cleaned = close.summary.trim() ? cleanPreview(close.summary) : ''
  const summaryText = cleaned ? preview(cleaned) : ''
  return h(
    'section',
    { style: S.ovGroup, 'data-overview-section': 'outcome' },
    h('div', { style: S.ovSecHead }, t('overview.outcome')),
    h(
      'div',
      { style: S.ovOutcomeCard },
      summaryText
        ? h('div', { style: S.ovOutcomeSummary, title: close.raw, 'data-outcome-summary': '' }, ' ', summaryText)
        : null,
      h(
        'div',
        { style: S.ovOutcomeMeta },
        ' ',
        h('span', { title: summaryText ? undefined : close.raw }, t('overview.closedBySystem')),
        h(SeqLink, { detailId: detail.id, seq: close.seq, attr: 'data-outcome-seq', wrap: false }),
      ),
    ),
  )
}

function GoalCard({ detail, goal }) {
  const { app, t } = useBoard()
  const title = goal.title
  return h(
    'section',
    { style: S.ovCard, 'data-overview-section': 'goal' },
    h('div', { style: S.ovEyebrow }, t('overview.goal')),
    h('div', { style: title ? S.ovGoalTitle : S.ovGoalEmpty, 'data-overview-goal': '' }, title || t('overview.noGoal')),
    goal.summary ? h('div', { style: S.ovGoalSummary, 'data-overview-goal-summary': '' }, goal.summary) : null,
    h(
      'div',
      { style: S.ovGoalActions },
      h(
        Button,
        {
          type: 'button',
          variant: 'ghost',
          size: 'xs',
          onClick: () => app.toComposer(statusSummary(detail, t), detail.swarm?.lead_session_id ?? null),
        },
        t('overview.copy'),
      ),
    ),
  )
}

function RunningCard({ tasks, waitingTasks = [], overviewByName, messages }) {
  const { t } = useBoard()
  const groupIdPrefix = React.useId()
  const waitGroups = runningWaitGroups(waitingTasks, overviewByName)
  const rowBase = { divided: true, compact: false, showPreview: true, boldTitle: true, messages }
  const renderGroup = (key, headId, headAttr, label, groupTasks, rowOpts) =>
    h(
      'div',
      { key, role: 'group', 'aria-labelledby': headId, style: { ...OV_COL, gap: '0.25rem' } },
      h(
        'div',
        { id: headId, role: 'heading', 'aria-level': 3, style: S.ovUpNextHead(true), [headAttr]: '' },
        ' ',
        label,
      ),
      ...renderTaskRows(groupTasks, overviewByName, t, { ...rowBase, ...rowOpts }),
    )
  return h(
    'section',
    { style: S.ovCard, 'data-overview-section': 'running' },
    h(
      'div',
      { style: S.ovCardHead },
      h('span', { style: S.ovRunDot, 'aria-hidden': 'true' }),
      h('span', null, t('overview.running'), ' ', h('span', { style: S.ovCardHeadCount }, tasks.length, ' ')),
    ),
    ...(waitGroups.length
      ? [
          ...waitGroups.map((group, gi) =>
            renderGroup(
              `wait-group-${gi}-${group.key}`,
              `${groupIdPrefix}-wait-${gi}`,
              'data-running-wait',
              t('members.waitingOn', { names: group.targets.map((name) => `@${name}`).join(', ') }),
              group.tasks,
              { prefix: `wait-${gi}-`, dataAttr: 'data-running-wait-row' },
            ),
          ),
          ...(tasks.length
            ? [
                renderGroup('exec-group', `${groupIdPrefix}-exec`, 'data-running-exec', t('overview.running'), tasks, {
                  dataAttr: 'data-running-row',
                }),
              ]
            : []),
        ]
      : renderTaskRows(tasks, overviewByName, t, { ...rowBase, dataAttr: 'data-running-row' })),
  )
}

function ProgressCard({ tasks, totals, overviewByName, selectedMember = null, messages, open, onToggle }) {
  const { app, state, t } = useBoard()
  const postId = state.detail?.id ?? state.selectedId
  const waitChips = overviewWaitChips(overviewByName, selectedMember)
  const hasCounters = totals.needs_attention > 0 || totals.review > 0 || totals.idle > 0
  const aboveQueued = ['done', 'needs_attention', 'idle'].flatMap((s) => tasks.filter((task) => task.status === s))
  const queuedTasks = tasks.filter((task) => task.status === 'queued')
  const hasItems = aboveQueued.length > 0 || queuedTasks.length > 0

  return h(
    'section',
    { style: S.ovProgressCard, 'data-overview-section': 'progress' },
    h(
      'button',
      {
        type: 'button',
        'aria-expanded': open ? 'true' : 'false',
        style: S.ovProgressBtn(open && waitChips.length === 0),
        onClick: onToggle,
      },
      h(
        'span',
        { style: S.ovProgressLead },
        h(ProgressRing, { totals }),
        h(
          'span',
          { style: S.ovProgressText },
          h('strong', { style: S.ovStrong }, t('overview.progressCount', { done: totals.done, n: totals.total })),
          ' ',
          t('overview.progressTasks', { n: totals.total }),
        ),
      ),
      h(
        'span',
        { style: S.ovProgressEnd },
        hasCounters
          ? h(
              'span',
              { style: S.ovCounters, 'data-overview-counters': '' },
              totals.needs_attention > 0
                ? h('span', { style: S.ovLoudBadge, 'data-needs-you': '' }, ' ', t('count.needs_attention', { n: totals.needs_attention }))
                : null,
              totals.review > 0
                ? h(
                    'span',
                    { style: S.ovReviewCount },
                    h('span', { style: S.ovAccentDot, 'aria-hidden': 'true' }),
                    ' ',
                    t('count.review', { n: totals.review }),
                  )
                : null,
              totals.idle > 0 ? h('span', { style: S.ovMutedCount }, ' ', t('count.idle', { n: totals.idle })) : null,
            )
          : null,
        h(ChevronIcon, { dir: open ? 'up' : 'down' }),
      ),
    ),
    waitChips.length > 0
      ? h(
          'div',
          { style: S.ovWaitChips(open), 'data-overview-wait-chips': '' },
          ...waitChips.map((chip) => {
            const label = t('overview.waitChip', { n: chip.count, name: chip.name })
            const clickable = Boolean(chip.seq && postId)
            return clickable
              ? h(
                  'button',
                  {
                    key: chip.name,
                    type: 'button',
                    style: S.ovWaitChip(true),
                    'data-wait-chip': chip.name,
                    'data-wait-seq': String(chip.seq),
                    'aria-label': `${label} · ${t('attention.openPost', { seq: chip.seq })}`,
                    onClick: () => app.showPost(postId, chip.seq),
                  },
                  ' ',
                  label,
                )
              : h(
                  'span',
                  {
                    key: chip.name,
                    style: S.ovWaitChip(false),
                    'data-wait-chip': chip.name,
                  },
                  ' ',
                  label,
                )
          }),
        )
      : null,
    open
      ? h(
          'div',
          { style: S.ovProgressBody },
          ...renderTaskRows(aboveQueued, overviewByName, t, { prefix: 'done-', showPreview: true, messages }),
          queuedTasks.length > 0
            ? h('div', { style: S.ovUpNextHead(aboveQueued.length > 0) }, t('overview.upNext', { n: queuedTasks.length }))
            : null,
          ...renderTaskRows(queuedTasks, overviewByName, t, { prefix: 'next-' }),
          !hasItems ? h('div', { style: S.ovProgressEmpty }, t('overview.progressEmpty')) : null,
        )
      : null,
  )
}

function threadStateOwnerRow(thread, overviewByName) {
  const matcher = {
    needs_attention: (task) => task.status === 'needs_attention',
    moving: (task) => task.status === 'working' || task.status === 'review',
    done: (task) => task.status === 'done',
    stopped: (task) => task.status === 'idle',
    queued: (task) => task.status === 'queued',
  }[thread.stateKey]
  if (!matcher) return null
  const driving = thread.tasks.find((task) => matcher(task) && task.owner && overviewByName.has(task.owner))
  return driving?.owner ? overviewByName.get(driving.owner) ?? null : null
}

function threadBarSegments(tasks) {
  if (!tasks.length) return { mode: 'empty', items: [] }
  if (tasks.length <= OV_BAR_MAX_SEGMENTS) {
    return { mode: 'segments', items: tasks.map((task) => ({ key: task.status, count: 1 })) }
  }
  const counts = { done: 0, working: 0, attention: 0, rest: 0 }
  for (const task of tasks) {
    if (task.status === 'done') counts.done += 1
    else if (task.status === 'working') counts.working += 1
    else if (task.status === 'review' || task.status === 'needs_attention') counts.attention += 1
    else counts.rest += 1
  }
  const items = []
  for (const key of ['done', 'working', 'attention', 'rest']) {
    if (counts[key] > 0) items.push({ key, count: counts[key] })
  }
  return { mode: 'runs', items }
}

function ThreadCard({ thread, overviewByName, messages, open, onToggle, active = true }) {
  const { t } = useBoard()
  const displayTitle = thread.title || t('overview.untitledThread', { n: thread.index + 1 })

  // Label-only old-shape thread: title only, no meter or disclosure.
  if (!thread.structured) {
    return h(
      'div',
      { style: S.ovThreadCard, 'data-thread-card': thread.id },
      h('div', { style: S.ovThreadName, title: displayTitle }, displayTitle),
      thread.goal ? h('div', { style: S.ovThreadGoalPlain, title: thread.goal }, thread.goal) : null,
    )
  }

  const nowPreview = newestThreadPreview(thread.tasks, overviewByName, messages)
  const stateLabel = labelOf(
    t,
    'thread.state',
    thread.stateKey === 'queued' && thread.done > 0 ? 'queued_partial' : thread.stateKey,
  )
  const waitTargets = threadWaitTargets(thread, overviewByName)
  const waitText =
    waitTargets.length === 1
      ? t('members.waitingOn', { names: `@${waitTargets[0]}` })
      : waitTargets.length > 1
        ? t('overview.waitPeople', { n: waitTargets.length })
        : null
  const waitTip =
    waitTargets.length > 1 ? t('members.waitingOn', { names: waitTargets.map((name) => `@${name}`).join(', ') }) : null
  const stateOwnerRow = threadStateOwnerRow(thread, overviewByName)
  const bar = threadBarSegments(thread.tasks)
  const expandable = thread.total > 0
  const stateSpan = h(
    'span',
    {
      style: active && thread.stateKey === 'needs_attention' ? S.attentionCue : S.ovThreadStateQuiet,
      'data-thread-state': thread.stateKey,
    },
    ' ',
    waitText ?? stateLabel,
  )
  const headChildren = [
    h('span', { key: 'dot', style: S.ovThreadDot(thread.stateKey), 'aria-hidden': 'true' }),
    h('span', { key: 'name', style: S.ovThreadName, title: displayTitle }, displayTitle),
    waitTip || stateOwnerRow
      ? h(Tip, { key: 'state', label: waitTip ?? memberTipLabel(stateOwnerRow, t) }, stateSpan)
      : h(React.Fragment, { key: 'state' }, stateSpan),
    h(
      'span',
      { key: 'meter', style: S.ovThreadMeter },
      h(
        'span',
        {
          style: S.ovThreadBar(bar.mode === 'empty'),
          'data-thread-bar': '',
          'data-bar-mode': bar.mode,
          'aria-hidden': 'true',
        },
        ...bar.items.map((seg, i) =>
          h('span', {
            key: i,
            style: S.ovBarSeg(seg.key, seg.count, bar.mode === 'runs'),
            'data-bar-segment': seg.key,
            ...(bar.mode === 'runs' ? { 'data-bar-count': String(seg.count) } : {}),
          }),
        ),
      ),
      h('span', null, ' ', `${thread.done}/${thread.total}`),
      expandable ? h(ChevronIcon, { dir: open ? 'down' : 'right' }) : null,
    ),
  ]

  return h(
    'div',
    { style: S.ovThreadCard, 'data-thread-card': thread.id },
    expandable
      ? h(
          'button',
          {
            type: 'button',
            'aria-expanded': open ? 'true' : 'false',
            style: S.ovThreadBtn,
            onClick: onToggle,
          },
          ...headChildren,
        )
      : h('div', { style: S.ovThreadHead }, ...headChildren),
    thread.goal ? h('div', { style: S.ovThreadGoal, title: thread.goal }, ' ', thread.goal) : null,
    nowPreview
      ? h(
          'div',
          { style: S.ovPreviewThread },
          h(
            'span',
            { style: S.ovPreviewText, title: nowPreview.raw },
            ' ',
            h('strong', { style: S.ovThreadNowLabel }, t(threadPreviewLabelKey(thread, nowPreview, overviewByName))),
            ' ',
            nowPreview.text,
          ),
          h(SeqLink, { seq: nowPreview.seq }),
        )
      : null,
    expandable && open ? h('div', { style: S.ovThreadTasks }, ...renderTaskRows(thread.tasks, overviewByName, t)) : null,
  )
}

function ThreadsSection({ threads, overviewByName, messages, threadChoices, onToggleThread, active }) {
  const { t } = useBoard()
  return h(
    'section',
    { style: S.ovGroup, 'data-overview-section': 'threads' },
    h('div', { style: S.ovSecHead }, t('overview.threads')),
    ...threads.map((thread) => {
      const open = threadIsOpen(threadChoices, thread)
      return h(ThreadCard, {
        key: thread.id,
        thread,
        overviewByName,
        messages,
        open,
        onToggle: () => onToggleThread(thread.id, !open),
        active,
      })
    }),
  )
}

function TeamSection({
  leadMember,
  leadRow,
  messages,
  workers,
  hasAnyWorkers = workers.length > 0,
  memberByName,
  swarmState,
  selectedMember,
  onSelectMember,
  onOpenMembers,
}) {
  const { t } = useBoard()
  const rowRef = useRef(null)
  const headingRef = useRef(null)
  const pendingFocusRef = useRef(null)
  const [slots, setSlots] = useState(OV_DEFAULT_SLOTS)
  const hasWorkers = workers.length > 0
  const closed = swarmState === 'closed'

  useEffect(() => {
    const el = rowRef.current
    if (!el || typeof ResizeObserver !== 'function') return undefined
    const measure = (width) => {
      if (!width || width <= 0) return
      const next = Math.max(2, Math.floor((width - 4 + OV_TEAM_GAP_PX) / (OV_TEAM_TILE_PX + OV_TEAM_GAP_PX)))
      setSlots((prev) => (prev === next ? prev : next))
    }
    measure(el.clientWidth)
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width ?? el.clientWidth
      measure(width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasWorkers])

  if (rowRef.current) {
    const active = rowRef.current.ownerDocument?.activeElement
    pendingFocusRef.current =
      active && rowRef.current.contains(active) && active.closest?.('[data-team-tile], [data-team-more]') ? active : null
  } else {
    pendingFocusRef.current = null
  }

  useLayoutEffect(() => {
    const saved = pendingFocusRef.current
    pendingFocusRef.current = null
    if (!saved || saved.isConnected) return
    const doc = headingRef.current?.ownerDocument ?? rowRef.current?.ownerDocument
    const cur = doc?.activeElement
    if (cur && cur !== doc.body && cur.isConnected) return
    const target = rowRef.current?.querySelector('[data-team-tile="all"]') ?? headingRef.current
    target?.focus?.()
  })

  const hasLead = Boolean(leadMember || leadRow)
  const leadMark = hasLead ? antMarkTone(leadMember, leadRow, { swarmState }) : null
  const leadPreview = hasLead ? resolvePreview(leadRow, messages) : null
  const maxWithoutMore = Math.max(1, slots - 1)
  const needsMore = workers.length > maxWithoutMore
  const visibleLimit = needsMore ? Math.max(1, slots - 2) : maxWithoutMore
  let visibleWorkers = workers.slice(0, visibleLimit)
  if (selectedMember && needsMore && !visibleWorkers.some((w) => w.name === selectedMember)) {
    const chosen = workers.find((w) => w.name === selectedMember)
    if (chosen) visibleWorkers = [...visibleWorkers.slice(0, visibleLimit - 1), chosen]
  }
  const hiddenCount = workers.length - visibleWorkers.length
  const allPreviewWorkers = workers.slice(0, 3)

  return h(
    'section',
    { style: S.ovGroup, 'data-overview-section': 'team' },
    h('div', { ref: headingRef, tabIndex: -1, style: S.ovSecHead }, t('overview.team')),
    hasLead
      ? h(
          'div',
          { style: S.ovTeamLead, 'data-team-lead': '' },
          h(
            'span',
            { style: S.ovTileWrap(false) },
            h(Ant, {
              name: LEAD_NAME,
              pose: antPose(leadMember, leadRow, { closed }),
              markTone: leadMark,
              size: 'members',
            }),
            leadRow?.status === 'needs_attention'
              ? h('span', { style: S.ovAttnMark, 'data-needs-you': '', 'aria-hidden': 'true' }, '!')
              : leadMark
                ? null
                : h('span', { style: S.ovStatusDot(leadRow?.status ?? 'idle'), 'aria-hidden': 'true' }),
          ),
          h(
            'div',
            { style: S.ovLeadBody },
            h(
              'div',
              { style: S.ovLeadHead },
              h('div', { style: S.ovLeadTitle }, labelOf(t, 'role', leadMember?.role ?? leadRow?.role ?? 'coordinator')),
              leadRow
                ? h(
                    Tip,
                    { label: memberTipLabel(leadRow, t) },
                    h(
                      'span',
                      {
                        style: leadRow.status === 'needs_attention' ? S.ovLoudBadge : S.ovLeadState,
                        tabIndex: 0,
                        'data-status': leadRow.status,
                        ...(leadRow.status === 'needs_attention' ? { 'data-needs-you': '' } : {}),
                      },
                      ' ',
                      closedLeadLabel(leadMember, leadRow, swarmState, t) ?? labelOf(t, 'status', leadRow.status),
                    ),
                  )
                : null,
            ),
            leadPreview
              ? h(
                  'div',
                  { style: S.ovPreviewRow },
                  h('span', { style: S.ovPreviewText, title: leadPreview.raw }, ' ', leadPreview.text),
                  h(SeqLink, { seq: leadRow?.last_post_seq }),
                )
              : null,
            leadRow?.unread_mentions > 0
              ? h(
                  'div',
                  { style: closed ? S.ovLeadUnreadClosed : S.ovLeadUnread },
                  ' ',
                  closed
                    ? t('member.unreadClosed', { n: leadRow.unread_mentions })
                    : t('member.unread', { n: leadRow.unread_mentions }),
                )
              : null,
          ),
        )
      : null,
    workers.length > 0
      ? h(
          'div',
          { ref: rowRef, style: S.ovTeamRow, 'data-team-row': '' },
          h(
            'button',
            {
              type: 'button',
              'data-team-tile': 'all',
              'aria-pressed': selectedMember === null ? 'true' : 'false',
              style: S.ovTeamTile(selectedMember === null),
              onClick: () => onSelectMember(null),
            },
            h(
              'span',
              { style: S.ovTileBox(selectedMember === null), 'aria-hidden': 'true' },
              ...allPreviewWorkers.map((w) => h(Ant, { key: w.name, name: w.name, pose: 'still', size: 'chip' })),
            ),
            h('span', { style: S.ovTeamLabel }, t('overview.all')),
          ),
          ...visibleWorkers.map((w) => {
            const pressed = selectedMember === w.name
            const memberRec = memberByName.get(w.name)
            const view = resolveMemberState(memberRec, w, t, { closed, waitingKey: null })
            const statusText = view.text
            const unreadText =
              w.unread_mentions > 0
                ? closed
                  ? t('member.unreadClosed', { n: w.unread_mentions })
                  : t('member.unread', { n: w.unread_mentions })
                : ''
            const ariaLabel = unreadText
              ? t('overview.filterMemberUnread', { name: w.name, status: statusText, unread: unreadText })
              : t('overview.filterMember', { name: w.name, status: statusText })
            const needsAttn = w.status === 'needs_attention'
            return h(
              Tip,
              { key: w.name, label: memberTipLabel(w, t) },
              h(
                'button',
                {
                  type: 'button',
                  'data-team-tile': w.name,
                  'aria-pressed': pressed ? 'true' : 'false',
                  'aria-label': ariaLabel,
                  style: S.ovTeamTile(pressed),
                  onClick: () => onSelectMember((cur) => (cur === w.name ? null : w.name)),
                },
                h(
                  'span',
                  { style: S.ovTileWrap(pressed) },
                  h(Ant, { name: w.name, pose: view.pose, markTone: view.markTone, size: 'members' }),
                  needsAttn
                    ? h('span', { style: S.ovAttnMark, 'data-needs-you': '', 'aria-hidden': 'true' }, '!')
                    : w.status === 'working'
                      ? h('span', { style: S.ovStatusDot(w.status), 'aria-hidden': 'true' })
                      : null,
                ),
                h('span', { style: S.ovTeamLabel, title: `@${w.name}` }, `@${w.name}`),
                needsAttn
                  ? h('span', { style: S.ovTileAttnWord, 'data-status': 'needs_attention', 'data-needs-you': '' }, ' ', labelOf(t, 'status', w.status))
                  : null,
                unreadText ? h('span', { style: closed ? S.ovTeamUnreadClosed : S.ovTeamUnread }, ' ', unreadText) : null,
              ),
            )
          }),
          hiddenCount > 0
            ? h(
                'button',
                {
                  type: 'button',
                  'data-team-more': '',
                  'aria-label': t('overview.moreMembers', { n: hiddenCount }),
                  style: S.ovTeamTile(false),
                  onClick: onOpenMembers,
                },
                h('span', { style: S.ovTileBox(false), 'aria-hidden': 'true' }, `+${hiddenCount}`, ' '),
                h('span', { style: S.ovTeamLabel }, t('tab.members')),
              )
            : null,
        )
      : !hasLead && !hasAnyWorkers
        ? h('div', { style: S.muted }, t('overview.noMembers'))
        : null,
  )
}

const START_PLACEHOLDERS = ['start-ant-1', 'start-ant-2', 'start-ant-4', 'start-ant-6', 'start-ant-3', 'start-ant-5']
const START_WORKER_Y = [26, 78, 130]
const START_WORKER_TOP_PCT = START_WORKER_Y.map((y) => (((y - 22) / 156) * 100).toFixed(3))
const START_PATHS = START_WORKER_Y.map((y) => ({
  d: `M76 78 C146 78 174 ${y} 244 ${y}`,
  p0: [76, 78],
  p1: [146, 78],
  p2: [174, y],
  p3: [244, y],
}))
const START_DOT_DURATION_MS = 2400
const START_DOT_STAGGER_MS = 800
const START_DOT_RETURN_OFFSET_MS = 1200
const START_DOT_STEPS = 20
const START_BOB_DURATION_MS = 2600
const START_BOB_OFFSETS_MS = [0, 900, 1700]
const START_WAIT_DURATION_MS = 2200

/** Whether `detail` is eligible for the Overview start screen: resolved active Swarm, resolved
 *  `overview.members` array, no non-Lead row with a positive integer `last_post_seq` (including
 *  retired rows), no Attention lines and no Stall. Pure; ignores filters, previews and messages. */
export function overviewStartEligible(detail, attention) {
  if (!detail || detail.error || !detail.swarm || !isActive(detail.swarm)) return false
  const rows = detail.overview?.members
  if (!Array.isArray(rows)) return false
  if (detail.stall?.stalled) return false
  const attn = attention ?? attentionModel(detail)
  if (Array.isArray(attn?.lines) && attn.lines.length > 0) return false
  for (const row of rows) {
    if (!row || isLeadMember(row)) continue
    if (typeof row.last_post_seq === 'number' && Number.isInteger(row.last_post_seq) && row.last_post_seq > 0) {
      return false
    }
  }
  return true
}

/** Whether unfiltered `detail.runs` contains any Run started by a non-Lead Member. */
function hasStartedWorkerRun(detail) {
  if (!Array.isArray(detail?.runs) || detail.runs.length === 0) return false
  const byName = new Map()
  for (const entry of detail.overview?.members ?? []) if (entry?.name) byName.set(entry.name, entry)
  for (const entry of detail.members ?? []) if (entry?.name && !byName.has(entry.name)) byName.set(entry.name, entry)
  return detail.runs.some((run) => {
    const name = typeof run?.member === 'string' ? run.member.trim() : ''
    if (!name) return false
    return !isLeadMember(byName.get(name) ?? { name })
  })
}

/** First three non-retired non-Lead workers in stable row order, padded with decorative placeholders. */
function startScreenSlots(detail) {
  const rows = detail.overview?.members ?? []
  const rosterByName = new Map((detail.members ?? []).map((entry) => [entry?.name, entry]))
  const real = []
  const used = new Set()
  for (const row of rows) {
    if (!row?.name || isLeadMember(row)) continue
    const rec = rosterByName.get(row.name) ?? null
    if (isLeadMember(rec) || isKilledMember(rec, row)) continue
    real.push({ name: row.name, placeholder: false })
    used.add(row.name)
    if (real.length === 3) break
  }
  for (const name of START_PLACEHOLDERS) {
    if (real.length === 3) break
    if (used.has(name)) continue
    real.push({ name, placeholder: true })
    used.add(name)
  }
  return real
}

function startCurvePoint(lane, t) {
  const { p0, p1, p2, p3 } = START_PATHS[lane]
  const u = 1 - t
  const u2 = u * u
  const t2 = t * t
  const x = u2 * u * p0[0] + 3 * u2 * t * p1[0] + 3 * u * t2 * p2[0] + t2 * t * p3[0]
  const y = u2 * u * p0[1] + 3 * u2 * t * p1[1] + 3 * u * t2 * p2[1] + t2 * t * p3[1]
  return [x, y]
}

function startDotFrames(lane, back, origin) {
  const [ox, oy] = origin
  const frames = []
  for (let i = 0; i <= START_DOT_STEPS; i += 1) {
    const p = i / START_DOT_STEPS
    const [px, py] = startCurvePoint(lane, back ? 1 - p : p)
    const opacity = p < 0.15 ? p / 0.15 : p > 0.85 ? (1 - p) / 0.15 : 1
    frames.push({
      transform: `translate(${(px - ox).toFixed(2)}px, ${(py - oy).toFixed(2)}px)`,
      opacity: Number(opacity.toFixed(2)),
    })
  }
  return frames
}

function StartPathDot({ lane, back, fill }) {
  const ref = useRef(null)
  const origin = startCurvePoint(lane, back ? 0.65 : 0.35)
  useEffect(() => {
    const dot = ref.current
    if (reducedMotion() || typeof dot?.animate !== 'function') return undefined
    const phase = (lane * START_DOT_STAGGER_MS + (back ? START_DOT_RETURN_OFFSET_MS : 0)) % START_DOT_DURATION_MS
    const animation = dot.animate(startDotFrames(lane, back, origin), {
      duration: START_DOT_DURATION_MS,
      delay: phase === 0 ? 0 : -phase,
      iterations: Infinity,
      easing: 'linear',
    })
    return () => animation.cancel()
  }, [lane, back])
  return h('circle', {
    ref,
    cx: origin[0].toFixed(2),
    cy: origin[1].toFixed(2),
    r: 3,
    fill,
    'data-start-dot': back ? 'return' : 'outbound',
    'data-start-lane': String(lane),
    pointerEvents: 'none',
  })
}

function StartWorkerAnt({ lane, name, placeholder }) {
  const bobRef = useRef(null)
  useEffect(() => {
    const el = bobRef.current
    if (reducedMotion() || typeof el?.animate !== 'function') return undefined
    const offset = START_BOB_OFFSETS_MS[lane] ?? 0
    const animation = el.animate(
      [{ transform: 'translateY(0px)' }, { transform: 'translateY(-3px)' }, { transform: 'translateY(0px)' }],
      {
        duration: START_BOB_DURATION_MS,
        delay: offset === 0 ? 0 : -offset,
        iterations: Infinity,
        easing: 'ease-in-out',
      },
    )
    return () => animation.cancel()
  }, [lane])
  return h(
    'span',
    {
      style: S.ovStartWorker(START_WORKER_TOP_PCT[lane]),
      'data-start-slot': String(lane),
      'data-start-placeholder': placeholder ? 'true' : 'false',
    },
    h('span', { ref: bobRef, style: S.ovStartBob }, h(Ant, { name, pose: 'working', size: 'members' })),
  )
}

function StartWaitLine({ text }) {
  const ref = useRef(null)
  useEffect(() => {
    const el = ref.current
    if (reducedMotion() || typeof el?.animate !== 'function') return undefined
    const animation = el.animate(
      [
        { color: 'var(--ui-text-secondary)', opacity: 0.72 },
        { color: 'var(--ui-text-primary)', opacity: 1 },
        { color: 'var(--ui-text-secondary)', opacity: 0.72 },
      ],
      { duration: START_WAIT_DURATION_MS, iterations: Infinity, easing: 'ease-in-out' },
    )
    return () => animation.cancel()
  }, [])
  return h('p', { ref, style: S.ovStartWait, 'data-start-wait': '' }, text)
}

function useOverviewStart(detail, attention) {
  const { app, state } = useBoard()
  useSyncExternalStore(app.startClock.subscribe, app.startClock.snapshot)
  const eligible = overviewStartEligible(detail, attention)
  const startedRun = eligible && hasStartedWorkerRun(detail)
  const visible = paneOnScreen(state) && state.tab === 'overview'
  const show = eligible && !(startedRun && app.startClock.isElapsed(detail.id))
  useEffect(() => {
    if (!show) app.startClock.sync(detail.id, { eligible, startedRun, visible: false })
  }, [app, detail.id, eligible, startedRun, show])
  return show ? { startedRun, visible } : null
}

function OverviewStart({ detail, startedRun, visible }) {
  const { app, t } = useBoard()
  const rootRef = useRef(null)
  const [hasWidth, setHasWidth] = useState(() => typeof ResizeObserver !== 'function')

  useEffect(() => {
    if (hasWidth) return undefined
    const el = rootRef.current
    if (!el) return undefined
    const readWidth = (entry) =>
      entry?.contentRect?.width || el.offsetWidth || el.clientWidth || el.getBoundingClientRect?.().width || 0
    if (readWidth() > 0) {
      setHasWidth(true)
      return undefined
    }
    if (typeof ResizeObserver !== 'function') {
      setHasWidth(true)
      return undefined
    }
    const observer = new ResizeObserver((entries) => {
      if (entries.some((entry) => readWidth(entry) > 0) || readWidth() > 0) {
        observer.disconnect()
        setHasWidth(true)
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasWidth])

  useEffect(() => {
    app.startClock.sync(detail.id, { eligible: true, startedRun, visible: visible && hasWidth })
  }, [app, detail.id, startedRun, visible, hasWidth])

  const slots = startScreenSlots(detail)
  const reduced = reducedMotion()
  const queenColour = coloursOf(antIdentity(LEAD_NAME)).m
  const coordinator = labelOf(t, 'role', 'coordinator')
  const steps = [
    { tile: LEAD_NAME, title: t('overview.start.step1.title'), body: t('overview.start.step1.body', { coordinator }) },
    { tile: slots[0].name, title: t('overview.start.step2.title'), body: t('overview.start.step2.body') },
    { tile: slots[1].name, title: t('overview.start.step3.title'), body: t('overview.start.step3.body') },
  ]

  return h(
    'section',
    { ref: rootRef, style: S.ovStart, 'data-overview-section': 'start', 'data-overview-start': '' },
    h(
      'div',
      { style: S.ovStartStage, 'aria-hidden': 'true', 'data-start-stage': '' },
      h(
        'svg',
        { viewBox: '0 0 320 156', style: S.ovStartSvg, 'aria-hidden': 'true' },
        h(
          'g',
          null,
          ...START_PATHS.map((pathSpec, lane) =>
            h('path', {
              key: lane,
              d: pathSpec.d,
              fill: 'none',
              stroke: CONTROL_STROKE,
              strokeWidth: 1.5,
              strokeDasharray: '3 5',
              'data-start-path': String(lane),
            }),
          ),
        ),
        ...(reduced
          ? []
          : slots.flatMap((slot, lane) => [
              h(StartPathDot, { key: `${lane}-out`, lane, back: false, fill: queenColour }),
              h(StartPathDot, {
                key: `${lane}-ret`,
                lane,
                back: true,
                fill: coloursOf(antIdentity(slot.name)).m,
              }),
            ])),
      ),
      h(
        'span',
        { style: S.ovStartQueen, 'data-start-queen': '' },
        h(Ant, { name: LEAD_NAME, pose: 'still', size: 'members' }),
      ),
      ...slots.map((slot, lane) =>
        h(StartWorkerAnt, { key: lane, lane, name: slot.name, placeholder: slot.placeholder }),
      ),
    ),
    h('h2', { style: S.ovStartHeading, 'data-start-heading': '' }, t('overview.start.heading')),
    h(
      'ol',
      { style: S.ovStartSteps, 'data-start-steps': '' },
      ...steps.map((step, index) =>
        h(
          'li',
          { key: index, style: S.ovStartStep },
          h('span', { style: S.ovStartStepTile, 'aria-hidden': 'true' }, h(Ant, { name: step.tile, pose: 'still', size: 'board' })),
          h(
            'div',
            { style: S.ovStartStepText },
            h('strong', { style: S.ovStartStepTitle }, step.title),
            h('span', { style: S.ovStartStepBody }, step.body),
          ),
        ),
      ),
    ),
    h(StartWaitLine, { text: t('overview.start.wait') }),
  )
}

function Overview({ detail }) {
  const { app } = useBoard()
  const kept = useTabPlace()
  const [selectedMember, setSelectedMember] = useState(() => kept.selectedMember ?? null)
  const [progressOpen, setProgressOpen] = useState(() => kept.progressOpen ?? false)
  const [threadChoices, setThreadChoices] = useState(() => (kept.threadChoices ? new Map(kept.threadChoices) : new Map()))
  useEffect(() => {
    kept.selectedMember = selectedMember
    kept.progressOpen = progressOpen
    kept.threadChoices = threadChoices
  }, [selectedMember, progressOpen, threadChoices])

  const overviewRows = shownOverviewRows(detail)
  const roster = detail.members?.length ? detail.members : overviewRows
  const overviewByName = new Map(overviewRows.map((row) => [row.name, row]))
  const memberByName = new Map(roster.map((entry) => [entry.name, entry]))

  const leadMember = roster.find((entry) => entry.name === LEAD_NAME) ?? null
  const leadRow = overviewByName.get(LEAD_NAME) ?? null
  const workers = byUrgency(overviewRows.filter((row) => !isLeadMember(row) && !isKilledMember(memberByName.get(row.name), row)))
  const workerNames = new Set(workers.map((row) => row.name))
  const activeFilter = selectedMember && workerNames.has(selectedMember) ? selectedMember : null
  if (selectedMember !== null && !workerNames.has(selectedMember)) setSelectedMember(null)

  const model = planModel(detail.plan, detail.overview?.members ?? [], roster, detail.swarm?.goal ?? '')

  const visibleTasks = activeFilter ? model.tasks.filter((task) => task.owner === activeFilter) : model.tasks
  const visibleTotals = activeFilter ? countTaskStatuses(visibleTasks) : model.totals
  const visibleThreads = activeFilter
    ? model.threads
        .map((thread) => {
          const tasks = thread.tasks.filter((task) => task.owner === activeFilter)
          if (!tasks.length) return null
          const { state, stateKey } = threadStateOf(tasks)
          return {
            ...thread,
            tasks,
            done: tasks.filter((task) => task.status === 'done').length,
            total: tasks.length,
            state,
            stateKey,
          }
        })
        .filter(Boolean)
    : model.threads

  const attention = attentionModel(detail)
  const runningTasks = visibleTasks.filter((task) => task.status === 'working' || task.status === 'review')
  const waitingTasks = visibleTasks.filter((task) => task.status === 'needs_attention' && task.owner && waitTargetsOf(overviewByName.get(task.owner), overviewByName).length > 0)

  const toggleThread = (threadId, nextOpen) => {
    setThreadChoices((prev) => {
      if (prev.get(threadId) === nextOpen) return prev
      const next = new Map(prev)
      next.set(threadId, nextOpen)
      return next
    })
  }

  const start = useOverviewStart(detail, attention)

  return h(
    'div',
    { style: S.ovStack },
    start
      ? h(OverviewStart, { detail, startedRun: start.startedRun, visible: start.visible })
      : h(
          React.Fragment,
          null,
    attention.lines.length ? h(AttentionSection, { detail, model: attention }) : null,
    detail.leadEnded === true
      ? h(LeadEndedSection, { detail })
      : detail.stall?.stalled
        ? stallIsAcknowledged(app, detail.id, detail.stall, detail.stallEpisode)
          ? h(StallAcknowledgedSection, { detail })
          : h(StallBanner, { detail, stall: detail.stall, shownRowReasons: attention.shownRowReasons })
        : null,
    h(GoalCard, { detail, goal: model.goal }),
    runningTasks.length || waitingTasks.length
      ? h(RunningCard, { tasks: runningTasks, waitingTasks, overviewByName, messages: detail.messages })
      : null,
    h(ProgressCard, {
      tasks: visibleTasks,
      totals: visibleTotals,
      overviewByName,
      selectedMember: activeFilter,
      messages: detail.messages,
      open: progressOpen,
      onToggle: () => setProgressOpen((prev) => !prev),
    }),
    visibleThreads.length
      ? h(ThreadsSection, {
          threads: visibleThreads,
          overviewByName,
          messages: detail.messages,
          threadChoices,
          onToggleThread: toggleThread,
          active: isActive(detail.swarm),
        })
      : null,
        ),
    h(OutcomeSection, { detail }),
    h(TeamSection, {
      leadMember,
      leadRow,
      messages: detail.messages,
      workers,
      hasAnyWorkers: overviewRows.some((row) => !isLeadMember(row)) || roster.some((entry) => !isLeadMember(entry)),
      memberByName,
      swarmState: detail.swarm?.state,
      selectedMember: activeFilter,
      onSelectMember: setSelectedMember,
      onOpenMembers: () => app.store.set({ tab: 'members' }),
    }),
  )
}

// == Board ========================================================================================

/** How long the Board must stay visible at the latest post before the viewer's read mark advances.
 *  Long enough that arrow keys stepping across tabs never mark posts read, short enough not to feel slow. */
export const READ_MARK_DELAY_MS = 750
export const BOARD_WINDOW = 200

const UNREAD_SURFACE = 'var(--portal-nav-collapse-tint, var(--ui-sash-hover-background))'
const FOCUSED_SURFACE = 'var(--portal-surface-brand-card, var(--theme-accent-soft))'
const FOLD_LINES = 5
const FOLD_LINE_HEIGHT = 1.45
const FOLD_TOLERANCE_PX = 2
const BOARD_LINK_BUTTON = {
  font: 'inherit',
  fontWeight: 600,
  cursor: 'pointer',
  background: 'transparent',
  border: 'none',
  color: 'var(--portal-text-brand, var(--ui-accent))',
}

addStyles({
  // `overflowAnchor: none`: the Board keeps its own anchor when earlier posts are prepended.
  feedStack: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' },
  feedWrap: { position: 'relative', flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' },
  feed: { ...SCROLL, flex: '1 1 0', overflowAnchor: 'none' },
  boardBar: { display: 'flex', alignItems: 'center', gap: '0.375rem', flex: 'none' },
  searchBox: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    alignItems: 'center',
    gap: '0.375rem',
    background: 'var(--portal-surface-field, var(--ui-bg-tertiary))',
    border: '1px solid var(--portal-stroke-field, var(--ui-stroke-primary))',
    borderRadius: RADIUS_SM,
    padding: '0 0.5rem',
    color: QUIET_INK,
  },
  boardSearch: {
    flex: '1 1 auto',
    minWidth: 0,
    font: 'inherit',
    color: 'var(--ui-text-primary)',
    background: 'transparent',
    border: 'none',
    outlineOffset: '-2px',
    padding: '0.25rem 0',
  },
  filterToggle: (open) => ({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '1.875rem',
    height: '1.875rem',
    font: 'inherit',
    cursor: 'pointer',
    color: 'var(--ui-text-primary)',
    background: open
      ? 'var(--portal-surface-selected, var(--ui-bg-secondary))'
      : 'var(--portal-surface-control, var(--ui-bg-card))',
    border: '1px solid var(--portal-stroke-control, var(--ui-stroke-primary))',
    borderRadius: RADIUS_SM,
    padding: 0,
  }),
  filterDot: {
    position: 'absolute',
    top: '0.1875rem',
    right: '0.1875rem',
    width: '0.375rem',
    height: '0.375rem',
    borderRadius: '50%',
    background: 'var(--portal-surface-brand, var(--ui-accent))',
  },
  filterPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.5rem',
    flex: 'none',
    padding: '0.5rem',
    borderRadius: RADIUS,
    background: 'var(--portal-surface-card, var(--ui-bg-card))',
    border: '1px solid var(--portal-stroke-hairline, var(--ui-stroke-secondary))',
  },
  followButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.5rem',
    font: 'inherit',
    cursor: 'pointer',
    background: 'transparent',
    border: 'none',
    padding: '0.125rem 0',
    color: 'var(--ui-text-primary)',
  },
  followTrack: (on) => ({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: on ? 'flex-end' : 'flex-start',
    width: '2rem',
    height: '1.125rem',
    padding: '0.125rem',
    boxSizing: 'border-box',
    borderRadius: 'var(--portal-radius-round, 999px)',
    background: on
      ? 'var(--portal-surface-brand, var(--ui-accent))'
      : 'var(--portal-surface-control, var(--ui-bg-secondary))',
    border: `1px solid ${on ? 'var(--portal-surface-brand, var(--ui-accent))' : 'var(--portal-stroke-strong, var(--ui-stroke-primary))'}`,
  }),
  followThumb: (on) => ({
    display: 'block',
    width: '0.75rem',
    height: '0.75rem',
    borderRadius: '50%',
    background: on ? 'var(--portal-text-on-brand, var(--ui-bg-chrome))' : 'var(--ui-text-secondary)',
  }),
  memberChips: { display: 'flex', flexWrap: 'wrap', gap: '0.375rem' },
  memberChip: (active) => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    font: 'inherit',
    fontSize: '0.75rem',
    cursor: 'pointer',
    padding: '0.1875rem 0.5rem',
    borderRadius: 'var(--portal-radius-round, 999px)',
    color: active ? 'var(--portal-text-brand, var(--ui-accent))' : 'var(--ui-text-primary)',
    background: active
      ? 'var(--portal-surface-brand-selected, var(--theme-accent-soft))'
      : 'var(--portal-surface-control, var(--ui-bg-secondary))',
    border: `1px solid ${active ? 'var(--portal-text-brand, var(--ui-accent))' : 'var(--portal-stroke-control, var(--ui-stroke-primary))'}`,
    fontWeight: active ? 600 : 400,
  }),
  memberChipCount: {
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
  },
  noMatch: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    textAlign: 'center',
    gap: '0.5rem',
    padding: '1.5rem 0.75rem',
    color: 'var(--ui-text-secondary)',
  },
  historyStatus: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.5rem',
    flexWrap: 'wrap',
    flex: 'none',
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
  },
  resumeHistory: { ...BOARD_LINK_BUTTON, padding: 0 },
  post: (focused, unread) => ({
    display: 'flex',
    alignItems: 'flex-start',
    gap: '0.625rem',
    border: 'none',
    borderRadius: RADIUS_SM,
    background: focused ? FOCUSED_SURFACE : unread ? UNREAD_SURFACE : 'transparent',
    outline: focused ? '2px solid var(--portal-text-brand, var(--ui-accent))' : 'none',
    outlineOffset: focused ? '-2px' : undefined,
    color: 'var(--ui-text-primary)',
    padding: '0.5rem 0.5rem',
    flexShrink: 0,
  }),
  systemAvatar: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '32px',
    height: '28px',
    borderRadius: RADIUS,
    background: 'var(--portal-surface-control, var(--ui-bg-secondary))',
    color: QUIET_INK,
  },
  postMain: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '0.25rem',
  },
  postRouting: {
    color: QUIET_INK,
    overflowWrap: 'anywhere',
  },
  postKind: {
    fontSize: '0.6875rem',
    color: QUIET_INK,
    background: 'var(--portal-surface-control, var(--ui-bg-secondary))',
    borderRadius: RADIUS_SM,
    padding: '0 0.3125rem',
  },
  postOutcome: {
    fontSize: '0.6875rem',
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
    background: 'var(--portal-surface-control, var(--ui-bg-secondary))',
    border: `1px solid ${CONTROL_STROKE}`,
    borderRadius: RADIUS_SM,
    padding: '0 0.3125rem',
  },
  postBody: { ...S.postText, lineHeight: FOLD_LINE_HEIGHT },
  postBodyFolded: (maxHeight) => ({
    ...S.postText,
    lineHeight: FOLD_LINE_HEIGHT,
    maxHeight: `${maxHeight}px`,
    overflow: 'hidden',
    maskImage: 'linear-gradient(to bottom, currentColor 58%, transparent 100%)',
    WebkitMaskImage: 'linear-gradient(to bottom, currentColor 58%, transparent 100%)',
  }),
  foldButton: {
    ...BOARD_LINK_BUTTON,
    alignSelf: 'flex-start',
    fontSize: '0.75rem',
    padding: '0.125rem 0',
  },
  mention: {
    display: 'inline-block',
    padding: '0 0.25rem',
    borderRadius: RADIUS_SM,
    background: 'var(--portal-surface-control, var(--ui-bg-secondary))',
    color: 'var(--ui-text-primary)',
    fontWeight: 500,
    textDecoration: 'none',
  },
  boardMention: {
    display: 'inline-block',
    padding: '0 0.1875rem',
    borderRadius: RADIUS_SM,
    background: 'var(--portal-surface-field, var(--ui-bg-tertiary))',
    color: 'var(--ui-text-primary)',
    fontWeight: 500,
    textDecoration: 'none',
    whiteSpace: 'nowrap',
  },
  seqChip: {
    display: 'inline-block',
    font: 'inherit',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.75rem',
    padding: '0 0.25rem',
    borderRadius: RADIUS_SM,
    background: 'var(--portal-surface-control, var(--ui-bg-secondary))',
    color: 'var(--ui-text-primary)',
    border: '1px solid var(--portal-stroke-hairline, var(--ui-stroke-secondary))',
    cursor: 'pointer',
    textDecoration: 'none',
  },
  divider: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.5rem',
    color: 'var(--portal-text-brand, var(--ui-accent))',
    fontSize: '0.6875rem',
    fontWeight: 600,
    padding: '0.25rem 0',
  },
  dividerLine: {
    flex: '1 1 auto',
    height: '1px',
    background: 'var(--portal-stroke-divider, var(--ui-stroke-secondary))',
  },
  jumpLatest: {
    position: 'absolute',
    bottom: '0.75rem',
    right: '0.75rem',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    font: 'inherit',
    fontSize: '0.75rem',
    fontWeight: 600,
    cursor: 'pointer',
    padding: '0.375rem 0.75rem',
    borderRadius: 'var(--portal-radius-round, 999px)',
    background: 'var(--portal-surface-floating, var(--ui-bg-elevated))',
    color: 'var(--ui-text-primary)',
    border: '1px solid var(--portal-stroke-floating, var(--ui-stroke-primary))',
    boxShadow: 'var(--portal-shadow-floating, none)',
  },
  boardResumeBar: {
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    padding: '0.5rem 0.5rem 0.125rem',
    borderTop: `1px solid ${DIVIDER}`,
    boxSizing: 'border-box',
  },
  boardResumeButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    font: 'inherit',
    fontSize: '0.75rem',
    fontWeight: 600,
    cursor: 'pointer',
    padding: '0.375rem 0.75rem',
    borderRadius: 'var(--portal-radius-round, 999px)',
    background: 'var(--portal-surface-control, var(--ui-bg-card))',
    color: 'var(--ui-text-primary)',
    border: '1px solid var(--portal-stroke-control, var(--ui-stroke-primary))',
  },
  boardEarlierCount: {
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  boardScopeSelect: {
    font: 'inherit',
    fontSize: '0.75rem',
    maxWidth: '100%',
    minWidth: 0,
    color: 'var(--ui-text-primary)',
    background: 'var(--portal-surface-select, var(--ui-bg-tertiary))',
    border: '1px solid var(--portal-stroke-field, var(--ui-stroke-primary))',
    borderRadius: RADIUS_SM,
    padding: '0.125rem 0.25rem',
  },
  boardBanner: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '0.25rem 0.5rem',
    flex: 'none',
    minWidth: 0,
    padding: '0.3125rem 0.5rem',
    borderRadius: RADIUS_SM,
    background: 'var(--portal-surface-card, var(--ui-bg-card))',
    border: '1px solid var(--portal-stroke-hairline, var(--ui-stroke-secondary))',
    fontSize: '0.75rem',
    color: 'var(--ui-text-primary)',
    boxSizing: 'border-box',
  },
  boardScopeLabel: {
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  boardScopeCount: {
    color: 'var(--ui-text-secondary)',
    fontVariantNumeric: 'tabular-nums',
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  boardScopePartial: {
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  boardBannerAction: {
    ...BOARD_LINK_BUTTON,
    marginInlineStart: 'auto',
    flex: 'none',
    padding: '0.0625rem 0.25rem',
    borderRadius: RADIUS_SM,
  },
  // Pure CSS head: author may ellipsize, routing wraps over lines, stamp never shrinks or wraps.
  boardPostHead: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '0.375rem',
    minWidth: 0,
  },
  boardPostWho: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: '0.375rem',
    rowGap: '0.125rem',
  },
  boardPostAuthor: {
    fontWeight: 600,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  boardPostRouting: {
    fontSize: '0.6875rem',
    color: QUIET_INK,
    minWidth: 0,
    maxWidth: '100%',
    whiteSpace: 'normal',
    overflowWrap: 'break-word',
  },
  boardPostRecipient: {
    display: 'inline-block',
    maxWidth: '100%',
    overflowWrap: 'break-word',
  },
  boardPostStamp: {
    marginLeft: 'auto',
    flex: 'none',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.6875rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  boardJumpText: {
    flex: '1 1 auto',
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
})

addMessages({
  en: {
    'board.search': 'Search posts',
    'board.mentionStatus': '@{name} · now: {status}',
    'board.filters': 'Filters',
    'board.follow': 'Follow',
    'board.loadEarlier': 'Load earlier',
    'board.empty': 'No posts to show.',
    'board.noMatch': 'No posts match these filters.',
    'board.searching': 'Searching older posts…',
    'board.partialHistory': 'Older posts were not searched.',
    'board.resumeHistory': 'Keep loading',
    'board.clearFilters': 'Clear filters',
    'board.showMore': 'Show more',
    'board.showLess': 'Show less',
    'board.unread': 'New since your last visit',
    'board.refs': 'Replies to',
    'board.latest': 'Latest',
    'board.latestCount': 'Latest · {n} new',
    'board.latestCount.one': 'Latest · {n} new',
    'board.latestAria': 'Latest: jump to the latest post',
    'board.latestAriaCount': 'Latest · {n} new: jump to the latest post',
    'board.latestAriaCount.one': 'Latest · {n} new: jump to the latest post',
    'board.resume': 'Resume',
    'board.resumeCount': 'Resume · {n} new',
    'board.resumeCount.one': 'Resume · {n} new',
    'board.resumeAria': 'Resume: follow the latest posts',
    'board.resumeAriaCount': 'Resume · {n} new: follow the latest posts',
    'board.resumeAriaCount.one': 'Resume · {n} new: follow the latest posts',
    'board.newPosts': '{n} new posts',
    'board.newPosts.one': '{n} new post',
    'board.earlierHidden': '{n} earlier posts not shown',
    'board.earlierHidden.one': '{n} earlier post not shown',
    'board.earlierLoading': 'Loading earlier posts…',
    'board.earlierFailed': 'Earlier posts could not be loaded.',
    'board.earlierRetry': 'Retry',
    'board.scope.from': 'From @{name}',
    'board.scope.to': 'To @{name}',
    'board.scope.either': 'From or to @{name}',
    'board.scope.broadcast': 'Broadcast only',
    'board.scope.unaddressed': 'Unaddressed',
    'board.scope.kind': 'Scope',
    'board.scope.clear': 'Clear',
    'board.scope.partial': 'partial: {loaded} of {total} pages',
    'board.scope.count.from': '{n} posts by @{name}',
    'board.scope.count.from.one': '{n} post by @{name}',
    'board.scope.count.to': '{n} posts to @{name}',
    'board.scope.count.to.one': '{n} post to @{name}',
    'board.scope.count.either': '{n} posts by or to @{name}',
    'board.scope.count.either.one': '{n} post by or to @{name}',
    'board.scope.count.broadcast': '{n} posts to everyone only',
    'board.scope.count.broadcast.one': '{n} post to everyone only',
    'board.scope.count.unaddressed': '{n} posts with no recipient',
    'board.scope.count.unaddressed.one': '{n} post with no recipient',
    'board.scope.count.search': '{n} matching posts',
    'board.scope.count.search.one': '{n} matching post',
    'board.post.name': 'Post #{seq} by @{author}',
    'board.post.nameNoAuthor': 'Post #{seq}',
    'kind.brief': 'brief',
    'kind.control': 'control',
    'kind.system': 'system',
    'board.outcome': 'Outcome',
    'board.jump.filterCleared': 'Filter cleared to show #{seq}.',
    'board.jump.backToFilter': 'Back to filter',
    'board.jump.missing': 'Post #{seq} is not on this Board.',
    'board.jump.failed': 'Could not load post #{seq}.',
    'board.jump.budget': 'Stopped after {n} earlier posts without reaching #{seq}.',
  },
  'pt-BR': {
    'board.search': 'Buscar posts',
    'board.mentionStatus': '@{name} · agora: {status}',
    'board.filters': 'Filtros',
    'board.follow': 'Seguir',
    'board.loadEarlier': 'Carregar anteriores',
    'board.empty': 'Nenhum post para mostrar.',
    'board.noMatch': 'Nenhum post corresponde a estes filtros.',
    'board.searching': 'Buscando em posts antigos…',
    'board.partialHistory': 'Posts antigos não foram buscados.',
    'board.resumeHistory': 'Continuar carregando',
    'board.clearFilters': 'Limpar filtros',
    'board.showMore': 'Mostrar mais',
    'board.showLess': 'Mostrar menos',
    'board.unread': 'Novos desde a sua última visita',
    'board.refs': 'Em resposta a',
    'board.latest': 'Mais recentes',
    'board.latestCount': 'Mais recentes · {n} novos',
    'board.latestCount.one': 'Mais recentes · {n} novo',
    'board.latestAria': 'Mais recentes: ir para as mensagens mais recentes',
    'board.latestAriaCount': 'Mais recentes · {n} novos: ir para as mensagens mais recentes',
    'board.latestAriaCount.one': 'Mais recentes · {n} novo: ir para as mensagens mais recentes',
    'board.resume': 'Retomar',
    'board.resumeCount': 'Retomar · {n} novos',
    'board.resumeCount.one': 'Retomar · {n} novo',
    'board.resumeAria': 'Retomar: voltar a seguir as mensagens mais recentes',
    'board.resumeAriaCount': 'Retomar · {n} novos: voltar a seguir as mensagens mais recentes',
    'board.resumeAriaCount.one': 'Retomar · {n} novo: voltar a seguir as mensagens mais recentes',
    'board.newPosts': '{n} posts novos',
    'board.newPosts.one': '{n} post novo',
    'board.earlierHidden': '{n} posts anteriores não exibidos',
    'board.earlierHidden.one': '{n} post anterior não exibido',
    'board.earlierLoading': 'Carregando posts anteriores…',
    'board.earlierFailed': 'Não foi possível carregar os posts anteriores.',
    'board.earlierRetry': 'Tentar novamente',
    'board.scope.from': 'De @{name}',
    'board.scope.to': 'Para @{name}',
    'board.scope.either': 'De ou para @{name}',
    'board.scope.broadcast': 'Só para todos',
    'board.scope.unaddressed': 'Sem destinatário',
    'board.scope.kind': 'Escopo',
    'board.scope.clear': 'Limpar',
    'board.scope.partial': 'parcial: {loaded} de {total} páginas',
    'board.scope.count.from': '{n} posts de @{name}',
    'board.scope.count.from.one': '{n} post de @{name}',
    'board.scope.count.to': '{n} posts para @{name}',
    'board.scope.count.to.one': '{n} post para @{name}',
    'board.scope.count.either': '{n} posts de ou para @{name}',
    'board.scope.count.either.one': '{n} post de ou para @{name}',
    'board.scope.count.broadcast': '{n} posts só para todos',
    'board.scope.count.broadcast.one': '{n} post só para todos',
    'board.scope.count.unaddressed': '{n} posts sem destinatário',
    'board.scope.count.unaddressed.one': '{n} post sem destinatário',
    'board.scope.count.search': '{n} posts encontrados',
    'board.scope.count.search.one': '{n} post encontrado',
    'board.post.name': 'Post #{seq} de @{author}',
    'board.post.nameNoAuthor': 'Post #{seq}',
    'kind.brief': 'briefing',
    'kind.control': 'controle',
    'kind.system': 'sistema',
    'board.outcome': 'Resultado',
    'board.jump.filterCleared': 'Filtro removido para mostrar o #{seq}.',
    'board.jump.backToFilter': 'Voltar ao filtro',
    'board.jump.missing': 'O post #{seq} não está neste Board.',
    'board.jump.failed': 'Não foi possível carregar o post #{seq}.',
    'board.jump.budget': 'Parou após {n} posts anteriores sem chegar ao #{seq}.',
  },
})

// Same Mention shape as swarm_board/core/mentions.py; #seq citations follow the reference's
// 1-9 digit boundary rule and stay plain inside ``` code fences.
const TOKEN_RE =
  /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9][A-Za-z0-9_-]{0,23})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])|(?<![\p{L}\p{N}_&#/-])#([1-9][0-9]{0,8})(?![\p{L}\p{N}_-])/gu
const LEADING_MENTION_RE = /^\s*@([A-Za-z0-9][A-Za-z0-9_-]{0,23})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])([,:;]*)(?:\s+|$)/

/** Split post text into plain text, Mention and `#seq` segments; everything stays text. */
export function postSegments(text) {
  const source = String(text ?? '')
  if (!source) return []
  const segments = []
  const pushText = (chunk) => {
    if (!chunk) return
    const prev = segments.at(-1)
    if (prev && !prev.mention && !prev.seq) prev.text += chunk
    else segments.push({ text: chunk })
  }
  let inFence = false
  let pos = 0
  while (pos < source.length) {
    const nl = source.indexOf('\n', pos)
    const end = nl === -1 ? source.length : nl + 1
    const line = source.slice(pos, end)
    pos = end
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      pushText(line)
      continue
    }
    if (inFence) {
      pushText(line)
      continue
    }
    let last = 0
    for (const match of line.matchAll(TOKEN_RE)) {
      if (match.index > last) pushText(line.slice(last, match.index))
      if (match[1]) segments.push({ text: match[0], mention: match[1].toLowerCase() })
      else segments.push({ text: match[0], seq: Number(match[2]) })
      last = match.index + match[0].length
    }
    if (last < line.length) pushText(line.slice(last))
  }
  return segments
}

/** Stored recipients of a Board post (`mention_all` and `mentions`), never parsed from text. */
export function postRecipients(message) {
  if (!message) return []
  const list = []
  const seen = new Set()
  if (message.mention_all) {
    list.push('all')
    seen.add('all')
  }
  for (const raw of message.mentions ?? []) {
    const name = String(raw ?? '').trim().toLowerCase()
    if (name && !seen.has(name)) {
      seen.add(name)
      list.push(name)
    }
  }
  return list
}

/** Whether a Board post matches `scope` using stored routing fields only (`author`, `mentions`, `mention_all`). */
export function boardScopeMatches(message, scope) {
  if (!scope) return true
  if (!message) return false
  switch (scope.kind) {
    case 'from':
      return message.author === scope.member
    case 'to':
      return (Array.isArray(message.mentions) && message.mentions.includes(scope.member)) || Boolean(message.mention_all)
    case 'either':
      return (
        message.author === scope.member ||
        (Array.isArray(message.mentions) && message.mentions.includes(scope.member)) ||
        Boolean(message.mention_all)
      )
    case 'broadcast':
      return Boolean(message.mention_all) && !(Array.isArray(message.mentions) && message.mentions.length > 0)
    case 'unaddressed':
      return !message.mention_all && !(Array.isArray(message.mentions) && message.mentions.length > 0)
    default:
      return true
  }
}

/** Strip leading `@mentions` already shown in the routing line; never mutates `message.text`. */
export function stripLeadingMentions(text, message) {
  const source = String(text ?? '')
  const recipients = postRecipients(message)
  if (!recipients.length) return source
  const routed = new Set(recipients)
  let rest = source
  for (;;) {
    const match = LEADING_MENTION_RE.exec(rest)
    if (!match) break
    const handle = match[1].toLowerCase()
    if (!routed.has(handle) && !recipients.some((name) => name.startsWith(`${handle}-`))) break
    rest = rest.slice(match[0].length)
  }
  return rest
}

/** Resolved line height of `el` in px, falling back to `fontSize * FOLD_LINE_HEIGHT`. */
function lineHeightOf(el) {
  if (!el || typeof getComputedStyle !== 'function') return 0
  const style = getComputedStyle(el)
  const lh = parseFloat(style?.lineHeight)
  if (Number.isFinite(lh) && lh > 0) return lh
  const fs = parseFloat(style?.fontSize) * FOLD_LINE_HEIGHT
  return Number.isFinite(fs) && fs > 0 ? fs : 0
}

/** Unix seconds formatted as time only in `language`; empty string on non-numbers. */
export function formatClock(seconds, language) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return ''
  try {
    return new Date(seconds * 1000).toLocaleTimeString(language, { timeStyle: 'short' })
  } catch {
    return new Date(seconds * 1000).toISOString().slice(11, 16)
  }
}

function SearchIcon() {
  return h(
    'svg',
    { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', style: { flex: 'none' } },
    h('circle', { cx: 7, cy: 7, r: 4.75, stroke: 'currentColor', strokeWidth: 1.5 }),
    h('path', { d: 'M10.7 10.7L14 14', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
  )
}

function FilterIcon() {
  return h(
    'svg',
    { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M2.5 4h11M4.5 8h7M6.5 12h3',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
    }),
  )
}

function DownArrowIcon() {
  return h(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M6 2.5v7M3 6.75L6 9.75l3-3',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

function SystemAvatar() {
  return h(
    'span',
    { style: S.systemAvatar, 'data-system-avatar': '', 'aria-hidden': 'true' },
    h(
      'svg',
      { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none' },
      h('circle', { cx: 8, cy: 8, r: 5.5, stroke: 'currentColor', strokeWidth: 1.5 }),
      h('path', { d: 'M8 5.25v3.25M8 10.75h.01', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
    ),
  )
}

function boardAtBottom(el) {
  return !el.hasAttribute('data-board-has-newer') && el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX
}

function boardAwayFromEnd(el) {
  return (
    Boolean(el) &&
    (el.hasAttribute('data-board-has-newer') || el.scrollHeight - el.scrollTop - el.clientHeight > LATEST_THRESHOLD_PX)
  )
}

function captureFeedAnchor(el) {
  const feedTop = el.getBoundingClientRect().top
  const posts = el.querySelectorAll('[data-seq]')
  for (const node of posts) {
    const rect = node.getBoundingClientRect()
    if (rect.bottom > feedTop) return { seq: Number(node.getAttribute('data-seq')), top: rect.top - feedTop }
  }
  const first = posts[0]
  if (!first) return null
  return { seq: Number(first.getAttribute('data-seq')), top: first.getBoundingClientRect().top - feedTop }
}

function restoreFeedAnchor(el, anchor, writeScroll) {
  if (!anchor) return false
  const node = el.querySelector(`[data-seq="${anchor.seq}"]`)
  if (!node) return false
  const feedTop = el.getBoundingClientRect().top
  const delta = node.getBoundingClientRect().top - feedTop - anchor.top
  if (Math.abs(delta) >= 0.5) {
    if (writeScroll) writeScroll(el, el.scrollTop + delta)
    else el.scrollTop += delta
  }
  return true
}

function keepFeedPostUnclipped(el, seq, writeScroll) {
  if (!el || seq === null || seq === undefined) return false
  const node = el.querySelector(`[data-seq="${Number(seq)}"]`)
  if (!node) return false
  const postRect = node.getBoundingClientRect()
  const feedRect = el.getBoundingClientRect()
  const topRel = postRect.top - feedRect.top
  const bottomRel = postRect.bottom - feedRect.top
  const viewH = el.clientHeight
  const maxTop = Math.max(0, el.scrollHeight - viewH)
  let nextTop = null
  if (topRel < 0) nextTop = Math.max(0, el.scrollTop + topRel)
  else if (postRect.height <= viewH && bottomRel > viewH) {
    nextTop = Math.min(maxTop, el.scrollTop + (bottomRel - viewH))
  }
  if (nextTop === null || nextTop === el.scrollTop) return false
  writeScroll(el, nextTop)
  return true
}

function readFeedSize(el, entries) {
  return {
    width: el.clientWidth || entries?.[0]?.contentRect?.width || 0,
    height: el.clientHeight || entries?.[0]?.contentRect?.height || 0,
  }
}

function boardLowerBound(list, seq) {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (list[mid].seq < seq) lo = mid + 1
    else hi = mid
  }
  return lo
}

function boardIndexOfSeq(list, seq) {
  const idx = boardLowerBound(list, seq)
  return idx < list.length && list[idx].seq === seq ? idx : -1
}

function boardCenterWin(list, seq) {
  const idx = boardIndexOfSeq(list, seq)
  if (idx < 0) return null
  const maxStart = Math.max(0, list.length - BOARD_WINDOW)
  const start = Math.max(0, Math.min(idx - Math.floor(BOARD_WINDOW / 2), maxStart))
  return { start, win: start >= maxStart ? null : list[start].seq }
}

// Keep 'from' with no later single quote on its line (limits.test.mjs SPECIFIER_RE scans raw text).
const MEMBER_SCOPE_KINDS = new Set(['to', 'either', 'from'])
const BOARD_SCOPE_KINDS = new Set([...MEMBER_SCOPE_KINDS, 'broadcast', 'unaddressed'])
const isMemberScope = (scope) => Boolean(scope && MEMBER_SCOPE_KINDS.has(scope.kind))

function boardScopeLabel(t, scope) {
  if (!scope || !BOARD_SCOPE_KINDS.has(scope.kind)) return null
  return t(`board.scope.${scope.kind}`, isMemberScope(scope) ? { name: scope.member } : undefined)
}

function boardScopeCount(t, scope, n) {
  if (!scope || !BOARD_SCOPE_KINDS.has(scope.kind)) return t('board.scope.count.search', { n })
  return t(`board.scope.count.${scope.kind}`, isMemberScope(scope) ? { n, name: scope.member } : { n })
}

function focusIsIdle(doc, allow = null) {
  const cur = doc?.activeElement ?? null
  return !cur || cur === allow || cur === doc?.body || cur === doc?.documentElement || !cur.isConnected
}

function focusNearestRow(el, seq) {
  const rows = [...el.querySelectorAll('article[data-seq]')]
  const target = rows.find((node) => Number(node.getAttribute('data-seq')) >= seq) ?? rows.at(-1) ?? null
  target?.focus?.({ preventScroll: true })
}

const EARLIER_IDLE = { status: 'idle' }
const EARLIER_LOADING = { status: 'loading' }

const ANY_MEMBER = Symbol('any')
const EMPTY_MEMBER_COUNTS = { counts: new Map(), all: 0 }

function boardSearchMatches(m, needle) {
  if (!needle) return true
  return (
    String(m.text ?? '').toLowerCase().includes(needle) ||
    `@${String(m.author ?? '').toLowerCase()}`.includes(needle)
  )
}

function boardMemberScopeCounts(messages, kind) {
  const counts = new Map()
  let all = 0
  const probe = { kind, member: ANY_MEMBER }
  for (const m of messages) {
    if (!m) continue
    probe.member = ANY_MEMBER
    if (boardScopeMatches(m, probe)) {
      all += 1
      continue
    }
    const author = m.author
    let countedAuthor = false
    if (author) {
      probe.member = author
      if (boardScopeMatches(m, probe)) {
        counts.set(author, (counts.get(author) ?? 0) + 1)
        countedAuthor = true
      }
    }
    const mentions = m.mentions
    if (!Array.isArray(mentions) || !mentions.length) continue
    for (let i = 0; i < mentions.length; i += 1) {
      const name = mentions[i]
      if (!name || (countedAuthor && name === author)) continue
      if (i > 0 && mentions.indexOf(name) !== i) continue
      probe.member = name
      if (boardScopeMatches(m, probe)) counts.set(name, (counts.get(name) ?? 0) + 1)
    }
  }
  return { counts, all }
}

function boardFilterMessages(messages, { needle, scope }) {
  if (!needle && !scope) return messages
  return messages.filter((m) => boardSearchMatches(m, needle) && boardScopeMatches(m, scope))
}

function initialBoardVisit(id) {
  return { id: id ?? null, follow: true, reading: { mode: 'live' }, highlight: null }
}
function isDefaultBoardVisit(visit, id) {
  return visit?.id === (id ?? null) && visit.follow === true && visit.reading?.mode === 'live' && visit.highlight === null
}
function reduceBoardVisit(visit, id, action) {
  const targetId = id ?? null
  const cur = visit?.id === targetId ? visit : initialBoardVisit(targetId)
  const r = cur.reading
  const toAway = () => (r.mode === 'live' ? { ...cur, reading: { mode: 'away', newCount: 0 } } : cur)
  switch (action.type) {
    case 'mount':
      if (r.mode === 'held' && (action.hasJump || cur.highlight !== null)) {
        return cur.follow && !r.seenInput
          ? cur
          : { ...cur, follow: true, reading: { mode: 'held', seenInput: false, newCount: r.newCount } }
      }
      return cur.follow && r.mode === 'live' ? cur : { ...cur, follow: true, reading: { mode: 'live' } }
    case 'jumpStart':
      return {
        id: targetId,
        follow: action.fromBoard ? cur.follow : true,
        reading: { mode: 'held', seenInput: false, newCount: r.mode === 'live' ? 0 : r.newCount },
        highlight: action.highlight ?? null,
      }
    case 'jumpLand':
      return {
        ...cur,
        reading: { mode: 'held', seenInput: false, newCount: r.mode === 'live' ? 0 : r.newCount },
        highlight: { seq: action.seq, token: action.token },
      }
    case 'feedInput':
      return r.mode === 'held' && !r.seenInput ? { ...cur, reading: { ...r, seenInput: true } } : cur
    case 'feedResize':
      return r.mode === 'held' && r.seenInput ? { ...cur, reading: { ...r, seenInput: false } } : cur
    case 'userScroll':
      if (!action.atBottom) return toAway()
      return r.mode === 'away' || (r.mode === 'held' && r.seenInput) ? { ...cur, reading: { mode: 'live' } } : cur
    case 'layoutSync':
      if (!action.atBottom) return toAway()
      return r.mode === 'away' && !action.filtered ? { ...cur, reading: { mode: 'live' } } : cur
    case 'timerOffBottom':
    case 'leaveBottom':
      return toAway()
    case 'postsArrived':
      return action.count > 0 && r.mode !== 'live' ? { ...cur, reading: { ...r, newCount: r.newCount + action.count } } : cur
    case 'stopFollow':
      return cur.follow ? { ...cur, follow: false } : cur
    case 'latest':
      return cur.follow && r.mode === 'live' ? cur : { ...cur, follow: true, reading: { mode: 'live' } }
    case 'clearHighlight':
      return cur.highlight === null ? cur : { ...cur, highlight: null }
    case 'reset':
      return isDefaultBoardVisit(cur, targetId) ? cur : initialBoardVisit(targetId)
    default:
      return cur
  }
}

function BoardTab({ detail }) {
  const { app, state, t, language } = useBoard()
  const kept = useTabPlace()
  const folds = kept.folds ?? (kept.folds = new Set())
  const [query, setQuery] = useState(() => {
    const snap = app.store.get()
    return snap.boardScope || snap.jump?.id === detail.id ? '' : (kept.query ?? '')
  })
  const [filtersOpen, setFiltersOpen] = useState(() =>
    app.store.get().jump?.id === detail.id ? false : (kept.filtersOpen ?? false),
  )
  const filterPanelId = React.useId()
  const [scope, setScope] = useState(() => {
    const snap = app.store.get()
    return snap.boardScope ?? (snap.jump?.id === detail.id ? null : (kept.scope ?? null))
  })
  useEffect(() => {
    kept.query = query
    kept.scope = scope
    kept.filtersOpen = filtersOpen
  }, [query, scope, filtersOpen])
  const [feedWidth, setFeedWidth] = useState(0)
  // The divider sits after the last post seen on the previous visit, and stays put during this one.
  const [readUpTo] = useState(() => app.readMark(detail.id))
  const [announcement, setAnnouncement] = useState(null)
  const [boardWin, setBoardWin] = useState(null)
  const [earlier, setEarlier] = useState(EARLIER_IDLE)
  const [awayFromEnd, setAwayFromEnd] = useState(false)
  const [scrolledFocusToken, setScrolledFocusToken] = useState(0)

  const visit = state.boardVisit?.id === detail.id ? state.boardVisit : initialBoardVisit(detail.id)
  const activeJump = state.jump?.id === detail.id ? state.jump : null
  const focusSeq = visit.highlight?.seq ?? null
  const focusToken = visit.highlight?.token ?? 0
  const held = visit.reading.mode === 'held'
  const atBottom = visit.reading.mode === 'live'
  const follow = visit.follow
  const newWhileAway = visit.reading.mode === 'live' ? 0 : visit.reading.newCount
  const savedFilter = activeJump?.status === 'filterCleared' ? (activeJump.savedFilter ?? null) : null

  const hist = state.history?.id === detail.id ? state.history : null
  const isComplete = historyComplete(detail, hist)
  const isHistoryLoading = Boolean(hist?.loading) && !isComplete
  const allMessages = React.useMemo(() => boardMessages(detail, hist), [detail, hist])
  const outcomeSeq = React.useMemo(
    () => acceptedCloseOf(detail.swarm?.state, allMessages)?.seq ?? null,
    [detail.swarm?.state, allMessages],
  )
  const needle = query.trim().toLowerCase()
  const hasPanelFilter = Boolean(scope)
  const filtered = Boolean(needle || hasPanelFilter)
  const scopeKey = scope ? `${scope.kind}\u0001${scope.member ?? ''}` : ''

  const isPinnedNow = () => {
    const v = app.store.get().boardVisit
    return v?.id === detail.id ? v.follow && v.reading.mode === 'live' : true
  }
  const dispatchVisit = (action) => {
    const prev = app.store.get().boardVisit
    const next = reduceBoardVisit(prev, detail.id, action)
    if (next !== prev) app.store.set({ boardVisit: next })
  }

  // The mark moves only after the Board stays on screen, unfiltered, and at the bottom for
  // READ_MARK_DELAY_MS: passing through the tab with arrow keys or jumping leaves it untouched.
  const shownUpTo = !filtered && atBottom && paneOnScreen(state) ? (allMessages.at(-1)?.seq ?? null) : null
  useEffect(() => {
    if (shownUpTo === null) return undefined
    const previous = app.readMark(detail.id)
    if (previous !== null && shownUpTo <= previous) return undefined
    return app.after(() => {
      const el = feedRef.current
      if (!el || !boardAtBottom(el)) {
        scrollGuardRef.current.writtenTop = null
        if (el) {
          syncAwayFromEnd(el)
          dispatchVisit({ type: 'timerOffBottom' })
        }
        return
      }
      const current = app.readMark(detail.id)
      if (current === null || shownUpTo > current) app.writeMark(detail.id, shownUpTo)
    }, READ_MARK_DELAY_MS)
  }, [detail.id, shownUpTo])

  const roster = React.useMemo(() => {
    const list = (detail.members?.length ? detail.members : (detail.overview?.members ?? [])).slice()
    list.sort((a, b) => (b.name === LEAD_NAME) - (a.name === LEAD_NAME) || a.name.localeCompare(b.name))
    return list
  }, [detail.members, detail.overview])
  const memberByName = React.useMemo(() => new Map(roster.map((m) => [m.name, m])), [roster])
  const mentionTitlesRef = useRef(null)
  const mentionTitles = React.useMemo(() => {
    const statusByLower = new Map()
    for (const row of detail.overview?.members ?? []) {
      const key = String(row?.name ?? '').trim().toLowerCase()
      if (key && !statusByLower.has(key)) statusByLower.set(key, row)
    }
    const next = new Map()
    const add = (memberRec, statusRow) => {
      const canonical = String(memberRec?.name ?? statusRow?.name ?? '').trim()
      const key = canonical.toLowerCase()
      if (!key || next.has(key)) return
      const killed = isKilledMember(memberRec) || isKilledMember(statusRow)
      const waiting = !killed && Array.isArray(statusRow?.waiting_on) ? statusRow.waiting_on.filter(Boolean) : []
      const code = typeof statusRow?.status === 'string' && statusRow.status.trim() ? statusRow.status.trim() : null
      if (!killed && waiting.length === 0 && !code) {
        next.set(key, `@${canonical}`)
        return
      }
      const status = statusRow && code ? (statusRow.status === code ? statusRow : { ...statusRow, status: code }) : statusRow
      // Reuse Members' localized state wording without the Lead row prefix; unobservable states stay handle-only.
      const { text } = memberStateDisplay({ killed_at: killed ? 1 : null, run_state: killed ? 'killed' : null }, status, t)
      next.set(key, t('board.mentionStatus', { name: canonical, status: text }))
    }
    for (const m of roster) {
      const key = String(m?.name ?? '').trim().toLowerCase()
      add(m, statusByLower.get(key))
    }
    for (const row of detail.overview?.members ?? []) {
      add(undefined, row)
    }
    const prev = mentionTitlesRef.current
    if (prev && prev.size === next.size) {
      let same = true
      for (const [k, v] of next) {
        if (prev.get(k) !== v) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    mentionTitlesRef.current = next
    return next
  }, [roster, detail.overview, language])
  const chipKind = isMemberScope(scope) ? scope.kind : 'either'
  const searchMatched = React.useMemo(
    () => (needle ? allMessages.filter((m) => boardSearchMatches(m, needle)) : allMessages),
    [allMessages, needle],
  )
  const postCounts = React.useMemo(
    () => (filtersOpen ? boardMemberScopeCounts(searchMatched, chipKind) : EMPTY_MEMBER_COUNTS),
    [searchMatched, chipKind, filtersOpen],
  )

  const visible = React.useMemo(
    () => (scope ? searchMatched.filter((m) => boardScopeMatches(m, scope)) : searchMatched),
    [searchMatched, scope],
  )
  const firstUnread = React.useMemo(
    () => (readUpTo === null ? null : visible.find((m) => m.seq > readUpTo)),
    [visible, readUpTo],
  )
  // Pin to the newest post only while both Follow is on and the viewer is at the bottom.
  const feedRef = useRef(null)
  const searchInputRef = useRef(null)
  const scopeBarRef = useRef(null)
  const filterToggleRef = useRef(null)
  const latestBtnRef = useRef(null)
  const resumeBtnRef = useRef(null)
  const jumpActionRef = useRef(null)
  const pendingFocusRef = useRef(app.store.get().boardScope ? 'scopeIfIdle' : null)
  const boardRowFocusRef = useRef(null)
  const controlFocusRef = useRef(null)
  const historyEdgeRef = useRef({ loading: Boolean(hist?.loading), token: hist?.token ?? null })
  const scrollGuardRef = useRef({ inJump: null, writtenTop: null })
  const feedSizeRef = useRef({ width: 0, height: 0 })
  const stayAtEndRef = useRef(false)
  const jumpDockPendingRef = useRef(0)
  const jumpClipTokenRef = useRef(0)
  const pendingJumpResumeRef = useRef({ token: 0, showResume: false })
  const firstShown = useRef(null)
  const readingAnchor = useRef(null)
  const pendingAnchor = useRef(null)
  const lastHeadSeq = useRef(allMessages.at(-1)?.seq ?? 0)
  const landedTokenRef = useRef(0)
  const boardFilterKey = `${needle}\u0000${scopeKey}`
  const boardFilterKeyRef = useRef(boardFilterKey)
  const boardMountedRef = useRef(true)
  const boardEarlierBusyRef = useRef(false)
  const boardWinNavRef = useRef(0)
  const boardJumpOriginRef = useRef(null)
  if (feedRef.current) {
    const active = feedRef.current.ownerDocument?.activeElement ?? null
    const row = active && feedRef.current.contains(active) ? active.closest?.('[data-seq]') : null
    const seq = row ? Number(row.getAttribute('data-seq')) : NaN
    boardRowFocusRef.current = row && Number.isFinite(seq) ? { el: active, seq } : null
    controlFocusRef.current =
      active && active === latestBtnRef.current
        ? 'latest'
        : active && active === resumeBtnRef.current
          ? 'resume'
          : null
  } else {
    boardRowFocusRef.current = null
    controlFocusRef.current = null
  }
  useEffect(() => {
    const handed = state.boardScope
    if (!handed) return
    setQuery('')
    setScope(handed)
    pendingFocusRef.current = 'scopeIfIdle'
    app.store.set({ boardScope: null })
  }, [state.boardScope])
  useEffect(() => {
    const kind = pendingFocusRef.current
    if (!kind) return
    const node = kind === 'search' ? searchInputRef.current : scopeBarRef.current
    if (!node) return
    pendingFocusRef.current = null
    if (kind === 'scopeIfIdle' && !focusIsIdle(node.ownerDocument)) return
    node.focus?.({ preventScroll: true })
  }, [query, scope])
  useEffect(() => {
    if (needle || scope) app.loadFullHistory(detail.id)
  }, [detail.id, needle, scopeKey])
  useEffect(() => {
    boardMountedRef.current = true
    return () => {
      boardMountedRef.current = false
      boardEarlierBusyRef.current = false
    }
  }, [])
  const boardMaxStart = Math.max(0, visible.length - BOARD_WINDOW)
  const boardFilterChanged = boardFilterKey !== boardFilterKeyRef.current
  let boardWinStartIdx = boardMaxStart
  let boardEffectiveWin = null
  const needsJumpRealize = held && visit.highlight !== null && focusToken !== landedTokenRef.current
  const boardJumpTarget = needsJumpRealize ? boardCenterWin(visible, focusSeq) : null
  if (boardJumpTarget) {
    boardWinStartIdx = boardJumpTarget.start
    boardEffectiveWin = boardJumpTarget.win
  } else if (boardFilterChanged) {
    boardWinStartIdx = boardMaxStart
    boardEffectiveWin = null
  } else if (boardWin !== null) {
    boardWinStartIdx = Math.min(boardLowerBound(visible, boardWin), boardMaxStart)
    boardEffectiveWin = boardWinStartIdx >= boardMaxStart ? null : boardWin
  } else {
    const tailFirstSeq = visible[boardMaxStart]?.seq ?? null
    const anchorSeq = readingAnchor.current?.seq ?? null
    const prevFirst = firstShown.current
    const wouldEvictReader =
      !(follow && atBottom) &&
      anchorSeq !== null &&
      prevFirst !== null &&
      tailFirstSeq !== null &&
      tailFirstSeq > anchorSeq &&
      prevFirst <= anchorSeq
    if (wouldEvictReader) {
      boardWinStartIdx = Math.min(boardLowerBound(visible, prevFirst), boardMaxStart)
      boardEffectiveWin = boardWinStartIdx >= boardMaxStart ? null : (visible[boardWinStartIdx]?.seq ?? null)
    }
  }
  const boardMounted = React.useMemo(
    () => visible.slice(boardWinStartIdx, boardWinStartIdx + BOARD_WINDOW),
    [visible, boardWinStartIdx],
  )
  const boardEarlierCount = boardWinStartIdx
  const boardHasNewer = boardWinStartIdx + boardMounted.length < visible.length
  const boardHasEarlier = boardEarlierCount > 0 || !isComplete
  const focusLoaded = focusSeq !== null && boardIndexOfSeq(boardMounted, focusSeq) >= 0
  const pendingFilterClear =
    held &&
    activeJump?.status === 'landed' &&
    focusToken !== landedTokenRef.current &&
    filtered &&
    boardIndexOfSeq(visible, focusSeq) < 0 &&
    boardIndexOfSeq(allMessages, focusSeq) >= 0
  const showFloatingLatest = visible.length > 0 && (boardHasNewer || awayFromEnd)
  const pendingToken = activeJump?.status === 'pending' ? activeJump.token : 0
  if (pendingToken === 0) {
    if (pendingJumpResumeRef.current.token !== 0) pendingJumpResumeRef.current = { token: 0, showResume: false }
  } else if (pendingJumpResumeRef.current.token !== pendingToken) {
    pendingJumpResumeRef.current = { token: pendingToken, showResume: !showFloatingLatest }
  } else if (!pendingJumpResumeRef.current.showResume && !showFloatingLatest) {
    pendingJumpResumeRef.current = { token: pendingToken, showResume: true }
  }
  const jumpLanding = Boolean(
    held && focusToken > 0 && focusToken !== scrolledFocusToken && (focusLoaded || pendingFilterClear),
  )
  const jumpInFlight = Boolean(pendingToken > 0 || jumpLanding)
  const jumpDeferred = follow && (jumpLanding || (pendingToken > 0 && !pendingJumpResumeRef.current.showResume))
  const showDockedResume = visible.length > 0 && !jumpDeferred && (!follow || held)
  const syncAwayFromEnd = (el) => {
    const next = boardAwayFromEnd(el)
    setAwayFromEnd((prev) => (prev === next ? prev : next))
  }
  const boardSetWin = (next) => {
    boardWinNavRef.current += 1
    setBoardWin(next)
  }
  const boardMountNewer = () => {
    const nextStart = Math.min(boardWinStartIdx + EARLIER_LIMIT, boardMaxStart)
    boardSetWin(nextStart >= boardMaxStart ? null : visible[nextStart].seq)
  }
  const runProgrammaticScroll = (el, fn) => {
    if (!el) {
      fn()
      return
    }
    const scrollGuard = scrollGuardRef.current
    const beforeTop = el.scrollTop
    const guard = { saw: false }
    scrollGuard.inJump = guard
    try {
      fn()
    } finally {
      scrollGuard.inJump = null
    }
    if (guard.saw) scrollGuard.writtenTop = null
    else if (el.scrollTop !== beforeTop) scrollGuard.writtenTop = el.scrollTop
  }
  const writeScrollTop = (el, next) =>
    runProgrammaticScroll(el, () => {
      el.scrollTop = next
    })
  const stopFollow = () => dispatchVisit({ type: 'stopFollow' })
  const onToggleFollowOff = () => {
    const el = feedRef.current
    stayAtEndRef.current = Boolean(el && boardAtBottom(el))
    stopFollow()
  }
  const noteFeedSize = (el, entries) => {
    if (!el) return false
    const { width, height } = readFeedSize(el, entries)
    if (!(width > 0) && !(height > 0)) return false
    const prev = feedSizeRef.current
    const changed = (prev.width > 0 || prev.height > 0) && (width !== prev.width || height !== prev.height)
    prev.width = width
    prev.height = height
    return changed
  }
  const onFeedInput = () => {
    noteFeedSize(feedRef.current)
    dispatchVisit({ type: 'feedInput' })
  }
  const onScroll = () => {
    const el = feedRef.current
    if (!el) return
    const scrollGuard = scrollGuardRef.current
    if (scrollGuard.inJump) {
      scrollGuard.inJump.saw = true
      return
    }
    if (scrollGuard.writtenTop !== null) {
      const written = scrollGuard.writtenTop
      scrollGuard.writtenTop = null
      if (Math.abs(el.scrollTop - written) <= 0.5) {
        if (noteFeedSize(el)) dispatchVisit({ type: 'feedResize' })
        return
      }
    }
    if (noteFeedSize(el)) {
      readingAnchor.current = captureFeedAnchor(el)
      syncAwayFromEnd(el)
      dispatchVisit({ type: 'feedResize' })
      dispatchVisit({ type: 'layoutSync', atBottom: boardAtBottom(el), filtered })
      return
    }
    stayAtEndRef.current = false
    jumpDockPendingRef.current = 0
    jumpClipTokenRef.current = 0
    pendingAnchor.current = null
    readingAnchor.current = captureFeedAnchor(el)
    syncAwayFromEnd(el)
    // Hold ends on an at-bottom scroll after feed input; keyboard-only readers release it with Latest.
    dispatchVisit({ type: 'userScroll', atBottom: boardAtBottom(el) })
    if (boardHasNewer && el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX) boardMountNewer()
  }
  const toLatest = () => {
    pendingAnchor.current = null
    stayAtEndRef.current = false
    jumpDockPendingRef.current = 0
    jumpClipTokenRef.current = 0
    pendingJumpResumeRef.current = { token: 0, showResume: false }
    boardJumpOriginRef.current = null
    app.cancelJump(true)
    dispatchVisit({ type: 'latest' })
    boardSetWin(null)
    setAwayFromEnd(false)
    const el = feedRef.current
    if (el) writeScrollTop(el, el.scrollHeight)
  }
  const onFoldSettle = (seq) => {
    const el = feedRef.current
    if (!el) return
    if (isPinnedNow() || stayAtEndRef.current) {
      writeScrollTop(el, el.scrollHeight)
      readingAnchor.current = captureFeedAnchor(el)
      syncAwayFromEnd(el)
      return
    }
    const anchor = pendingAnchor.current
    if (anchor) {
      if (anchor.kind === 'recenter' && seq === anchor.seq) {
        const node = el.querySelector(`[data-seq="${seq}"]`)
        if (node) {
          scrollGuardRef.current.writtenTop = null
          runProgrammaticScroll(el, () => {
            if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
          })
          const top = node.getBoundingClientRect().top - el.getBoundingClientRect().top
          pendingAnchor.current = { kind: 'prepend', seq, top, beforeSeq: seq }
          readingAnchor.current = captureFeedAnchor(el)
          syncAwayFromEnd(el)
          return
        }
      }
      const beforeSeq = anchor.kind === 'prepend' ? anchor.beforeSeq : anchor.seq
      if (seq < beforeSeq && restoreFeedAnchor(el, anchor, writeScrollTop)) {
        readingAnchor.current = captureFeedAnchor(el)
      }
    }
    const curVisit = app.store.get().boardVisit
    if (
      jumpClipTokenRef.current > 0 &&
      curVisit?.id === detail.id &&
      curVisit.reading.mode === 'held' &&
      curVisit.highlight?.token === jumpClipTokenRef.current &&
      keepFeedPostUnclipped(el, curVisit.highlight.seq, writeScrollTop)
    ) {
      readingAnchor.current = captureFeedAnchor(el)
    }
    syncAwayFromEnd(el)
  }
  const onFoldToggle = (seq, open) => {
    if (open) folds.add(seq)
    else folds.delete(seq)
    stayAtEndRef.current = false
    jumpClipTokenRef.current = 0
    scrollGuardRef.current.writtenTop = null
    const el = feedRef.current
    if (el) syncAwayFromEnd(el)
  }
  useLayoutEffect(() => {
    dispatchVisit({ type: 'mount', hasJump: app.store.get().jump?.id === detail.id })
  }, [])
  useLayoutEffect(() => {
    const el = feedRef.current
    if (!el) return undefined
    const measure = (entries) => {
      const width = el.clientWidth || entries?.[0]?.contentRect?.width || el.getBoundingClientRect?.().width || 0
      setFeedWidth((prev) => (prev === width ? prev : width))
    }
    measure()
    noteFeedSize(el)
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver((entries) => {
      measure(entries)
      if (noteFeedSize(el, entries)) dispatchVisit({ type: 'feedResize' })
      syncAwayFromEnd(el)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (boardFilterChanged) boardWinNavRef.current += 1
    boardFilterKeyRef.current = boardFilterKey
    if (boardWin !== boardEffectiveWin) setBoardWin(boardEffectiveWin)
    const missingNow = nextMissingBefore(hist, detail)
    const historyLoadingNow = Boolean(hist?.loading)
    const historyTokenNow = hist?.token ?? null
    const edge = historyEdgeRef.current
    const historyFailedNow =
      !historyLoadingNow &&
      hist?.stopped === 'error' &&
      missingNow !== null &&
      (edge.loading || (historyTokenNow !== null && historyTokenNow !== edge.token))
    edge.loading = historyLoadingNow
    if (historyTokenNow !== null) edge.token = historyTokenNow
    if (historyFailedNow) {
      if (earlier.status !== 'failed' || earlier.before !== missingNow) {
        setEarlier({ status: 'failed', before: missingNow })
      }
    } else if (
      earlier.status === 'failed' &&
      (boardFilterChanged || missingNow === null || missingNow !== earlier.before)
    ) {
      setEarlier(EARLIER_IDLE)
    }
    const el = feedRef.current
    if (!el) return
    if (noteFeedSize(el)) dispatchVisit({ type: 'feedResize' })
    const first = boardMounted[0]?.seq ?? null
    const prepended = firstShown.current !== null && first !== null && first < firstShown.current
    const boardTrimmedTop = firstShown.current !== null && first !== null && first > firstShown.current
    const jumping = needsJumpRealize && focusLoaded
    const arrived = allMessages.filter((m) => m.seq > lastHeadSeq.current).length
    if (arrived > 0 || boardFilterChanged) stayAtEndRef.current = false
    if (boardFilterChanged) jumpClipTokenRef.current = 0
    if (pendingFilterClear) {
      setQuery('')
      setScope(null)
      app.setJumpFilterCleared(activeJump.token, { query, scope })
    }
    // Earlier posts went in above: keep the post the viewer was reading where it was, even after they fold.
    if (jumping) {
      pendingAnchor.current = null
      stayAtEndRef.current = false
      scrollGuardRef.current.writtenTop = null
      landedTokenRef.current = focusToken
      boardWinNavRef.current += 1
    } else if ((prepended || boardTrimmedTop) && !isPinnedNow()) {
      stayAtEndRef.current = false
      jumpClipTokenRef.current = 0
      const anchor = readingAnchor.current
        ? { kind: 'prepend', ...readingAnchor.current, beforeSeq: firstShown.current }
        : null
      pendingAnchor.current = prepended ? anchor : null
      restoreFeedAnchor(el, anchor, writeScrollTop)
    } else {
      pendingAnchor.current = null
      if (isPinnedNow()) {
        stayAtEndRef.current = false
        writeScrollTop(el, el.scrollHeight)
      } else if (stayAtEndRef.current) {
        writeScrollTop(el, el.scrollHeight)
        const nextWidth = el.clientWidth
        if (nextWidth > 0 && nextWidth !== feedWidth) setFeedWidth(nextWidth)
      } else if (
        jumpDockPendingRef.current === focusToken &&
        showDockedResume &&
        focusSeq !== null &&
        !boardFilterChanged
      ) {
        keepFeedPostUnclipped(el, focusSeq, writeScrollTop)
      }
    }
    if (!jumpInFlight && jumpDockPendingRef.current !== 0) jumpDockPendingRef.current = 0
    firstShown.current = first
    readingAnchor.current = captureFeedAnchor(el)
    syncAwayFromEnd(el)

    const pendingJump = activeJump?.status === 'pending'
    const pendingFocus =
      needsJumpRealize &&
      (focusLoaded || Boolean(detail.olderAvailable) || (filtered && boardIndexOfSeq(allMessages, focusSeq) >= 0))

    if (!jumping && !pendingAnchor.current && !pendingJump && !pendingFocus) {
      const bottomNow = boardAtBottom(el)
      if (
        !bottomNow &&
        !prepended &&
        !boardTrimmedTop &&
        scrollGuardRef.current.writtenTop !== null &&
        Math.abs(el.scrollTop - scrollGuardRef.current.writtenTop) > 0.5
      ) {
        scrollGuardRef.current.writtenTop = null
      }
      dispatchVisit({ type: 'layoutSync', atBottom: bottomNow, filtered })
    }

    if (arrived > 0) {
      lastHeadSeq.current = allMessages.at(-1).seq
      if (paneOnScreen(state)) {
        setAnnouncement((prev) => ({ id: (prev?.id ?? 0) + 1, count: arrived }))
      }
      dispatchVisit({ type: 'postsArrived', count: arrived })
    }
    const jumpSettledWithoutLanding =
      !jumping &&
      !pendingFocus &&
      !pendingJump &&
      (!activeJump ||
        activeJump.status === 'missing' ||
        activeJump.status === 'failed' ||
        activeJump.status === 'budget')
    if (jumpSettledWithoutLanding && boardJumpOriginRef.current) {
      const origin = boardJumpOriginRef.current
      boardJumpOriginRef.current = null
      if (!origin.isConnected && focusIsIdle(el.ownerDocument)) {
        if (jumpActionRef.current) jumpActionRef.current.focus?.({ preventScroll: true })
        else focusNearestRow(el, activeJump?.seq ?? 0)
      }
    }
    const focusedControl = controlFocusRef.current
    controlFocusRef.current = null
    if (focusedControl === 'resume' && !showDockedResume && showFloatingLatest && latestBtnRef.current) {
      latestBtnRef.current.focus?.({ preventScroll: true })
    } else if (focusedControl === 'latest' && !showFloatingLatest && showDockedResume && resumeBtnRef.current) {
      resumeBtnRef.current.focus?.({ preventScroll: true })
    }
    const savedFocus = boardRowFocusRef.current
    boardRowFocusRef.current = null
    if (
      savedFocus &&
      !savedFocus.el.isConnected &&
      !jumping &&
      !boardJumpOriginRef.current &&
      focusIsIdle(el.ownerDocument)
    ) {
      focusNearestRow(el, savedFocus.seq)
    }
  })
  useEffect(() => {
    if (!stayAtEndRef.current) return undefined
    let cancelled = false
    Promise.resolve().then(() => {
      if (cancelled) return
      const el = feedRef.current
      if (!el || el.clientWidth === feedWidth || !(el.clientWidth > 0)) stayAtEndRef.current = false
    })
    return () => {
      cancelled = true
    }
  })
  useEffect(() => {
    let cancelled = false
    Promise.resolve().then(() => {
      if (cancelled) return
      const el = feedRef.current
      if (!el) return
      const pending = []
      for (const node of el.querySelectorAll('[data-seq]')) {
        if (node.style.contentVisibility === 'auto') continue
        const rectHeight = node.getBoundingClientRect().height
        if (!(rectHeight > 0)) continue
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
        const pad = (parseFloat(cs?.paddingTop) || 0) + (parseFloat(cs?.paddingBottom) || 0)
        const content = Math.max(0, rectHeight - pad)
        if (content > 0) pending.push([node, content])
      }
      for (const [node, content] of pending) {
        node.style.containIntrinsicBlockSize = `auto ${content}px`
        node.style.contentVisibility = 'auto'
      }
    })
    return () => {
      cancelled = true
    }
  }, [boardMounted, feedWidth])
  const updateFilter = (nextQuery, nextScope) => {
    const nextScopeKey = nextScope ? `${nextScope.kind}\u0001${nextScope.member ?? ''}` : ''
    if (nextQuery === query && nextScopeKey === scopeKey) return
    if (nextQuery !== query) setQuery(nextQuery)
    if (nextScopeKey !== scopeKey) setScope(nextScope)
    app.cancelJump(true)
  }
  const clearFilters = () => updateFilter('', null)
  const clearScopeBar = () => {
    clearFilters()
    filterToggleRef.current?.focus?.()
  }
  const onSearchChange = (event) => updateFilter(event.target.value, scope)
  const toggleFilters = () => setFiltersOpen((open) => !open)
  const startJump = (seq) => {
    boardJumpOriginRef.current = feedRef.current?.ownerDocument?.activeElement ?? null
    pendingAnchor.current = null
    stayAtEndRef.current = false
    jumpDockPendingRef.current = 0
    jumpClipTokenRef.current = 0
    scrollGuardRef.current.writtenTop = null
    boardWinNavRef.current += 1
    app.showPost(detail.id, seq)
  }
  const loadEarlier = async () => {
    if (boardEarlierBusyRef.current) return
    stayAtEndRef.current = false
    boardJumpOriginRef.current = null
    dispatchVisit({ type: 'leaveBottom' })
    const missingBefore = nextMissingBefore(hist, detail)
    const firstMountedSeq = boardMounted[0]?.seq ?? null
    const prevVisibleSeq = boardEarlierCount > 0 ? visible[boardWinStartIdx - 1].seq : null
    const needsApiPage =
      missingBefore !== null &&
      (earlier.status === 'failed' ||
        boardEarlierCount === 0 ||
        (firstMountedSeq !== null && missingBefore <= firstMountedSeq && missingBefore > prevVisibleSeq))
    if (!needsApiPage && boardEarlierCount > 0) {
      const nextStart = Math.max(0, boardWinStartIdx - EARLIER_LIMIT)
      setEarlier(EARLIER_IDLE)
      boardSetWin(nextStart >= boardMaxStart ? null : visible[nextStart].seq)
      return
    }
    if (!needsApiPage) return
    const id = detail.id
    const filtersBefore = { needle, scope }
    const filterKeyBefore = boardFilterKey
    const navBefore = boardWinNavRef.current
    const snapBefore = app.store.get()
    const jumpTokenBefore = snapBefore.jump?.token ?? 0
    const histBefore = snapBefore.history?.id === id ? snapBefore.history : null
    const missingBeforeCall = nextMissingBefore(histBefore, snapBefore.detail)
    boardEarlierBusyRef.current = true
    setEarlier(EARLIER_LOADING)
    try {
      await app.loadEarlierPage(id)
    } finally {
      boardEarlierBusyRef.current = false
    }
    if (!boardMountedRef.current) return
    const snapAfter = app.store.get()
    if (snapAfter.selectedId !== id || snapAfter.detail?.id !== id || snapAfter.detail.error) return
    const histAfter = snapAfter.history?.id === id ? snapAfter.history : null
    const missingAfterCall = nextMissingBefore(histAfter, snapAfter.detail)
    const failed = missingBeforeCall !== null && missingAfterCall === missingBeforeCall && !histAfter?.loading
    if (failed) {
      setEarlier({ status: 'failed', before: missingBeforeCall })
      return
    }
    setEarlier(EARLIER_IDLE)
    const moved =
      boardWinNavRef.current !== navBefore ||
      boardFilterKeyRef.current !== filterKeyBefore ||
      (snapAfter.jump?.token ?? 0) !== jumpTokenBefore
    if (moved) return
    const nextVisible = boardFilterMessages(boardMessages(snapAfter.detail, histAfter), filtersBefore)
    if (!nextVisible.length) return
    const anchorIdx = firstMountedSeq !== null ? boardLowerBound(nextVisible, firstMountedSeq) : nextVisible.length
    const nextStart = Math.max(0, anchorIdx - EARLIER_LIMIT)
    const nextMaxStart = Math.max(0, nextVisible.length - BOARD_WINDOW)
    if (nextStart < anchorIdx) boardSetWin(nextStart >= nextMaxStart ? null : nextVisible[nextStart].seq)
  }
  const onFocusScroll = (nonce, seq, node) => {
    if (!node || boardScrolledFocusRef.current === nonce) return
    boardScrolledFocusRef.current = nonce
    const el = feedRef.current
    runProgrammaticScroll(el, () => {
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
    })
    if (el) {
      dispatchVisit({ type: 'leaveBottom' })
      const top = node.getBoundingClientRect().top - el.getBoundingClientRect().top
      pendingAnchor.current = { kind: 'recenter', seq, top }
      readingAnchor.current = captureFeedAnchor(el)
      jumpDockPendingRef.current = nonce
      jumpClipTokenRef.current = nonce
      syncAwayFromEnd(el)
    }
    setScrolledFocusToken(nonce)
    const origin = boardJumpOriginRef.current
    boardJumpOriginRef.current = null
    const target = el?.querySelector?.(`article[data-seq="${Number(seq)}"]`) ?? node
    if (focusIsIdle(target.ownerDocument, origin)) target.focus?.({ preventScroll: true })
  }
  const boardPostHandlersRef = useRef(null)
  boardPostHandlersRef.current = { onJump: startJump, onFoldSettle, onFoldToggle, onExpand: stopFollow, onFocusScroll }
  const boardScrolledFocusRef = useRef(0)
  const boardHandleJump = React.useCallback((seq) => boardPostHandlersRef.current.onJump(seq), [])
  const boardHandleFoldSettle = React.useCallback((seq) => boardPostHandlersRef.current.onFoldSettle(seq), [])
  const boardHandleFoldToggle = React.useCallback((seq, open) => boardPostHandlersRef.current.onFoldToggle(seq, open), [])
  const boardHandleExpand = React.useCallback(() => boardPostHandlersRef.current.onExpand(), [])
  const boardHandleFocusScroll = React.useCallback(
    (nonce, seq, node) => boardPostHandlersRef.current.onFocusScroll(nonce, seq, node),
    [],
  )
  const onBackToFilter = () => {
    if (!savedFilter) return
    const restored = savedFilter
    pendingFocusRef.current = restored.scope ? 'scope' : 'search'
    app.cancelJump(true)
    dispatchVisit({ type: 'clearHighlight' })
    setQuery(restored.query)
    setScope(restored.scope)
  }
  let jumpNotice = null
  if (activeJump) {
    if (activeJump.status === 'filterCleared') {
      jumpNotice = {
        status: 'filterCleared',
        key: activeJump.token,
        text: t('board.jump.filterCleared', { seq: activeJump.seq }),
        action: savedFilter ? 'back' : null,
        actionLabel: t('board.jump.backToFilter'),
        onAction: onBackToFilter,
      }
    } else if (activeJump.status === 'missing') {
      jumpNotice = {
        status: 'missing',
        key: activeJump.token,
        text: t('board.jump.missing', { seq: activeJump.seq }),
        action: null,
      }
    } else if (activeJump.status === 'failed') {
      jumpNotice = {
        status: 'failed',
        key: activeJump.token,
        text: t('board.jump.failed', { seq: activeJump.seq }),
        action: activeJump.canRetry ? 'retry' : null,
        actionLabel: t('board.earlierRetry'),
        onAction: () => startJump(activeJump.seq),
      }
    } else if (activeJump.status === 'budget') {
      jumpNotice = {
        status: 'budget',
        key: activeJump.token,
        text: t('board.jump.budget', { n: activeJump.requested, seq: activeJump.seq }),
        action: 'retry',
        actionLabel: t('board.earlierRetry'),
        onAction: () => startJump(activeJump.seq),
      }
    }
  }
  const showSearchingInFeed = isHistoryLoading && allMessages.length > 0 && visible.length === 0
  const showSearchingBar = isHistoryLoading && !showSearchingInFeed && (filtered || filtersOpen)
  const showIncomplete = !isComplete && !isHistoryLoading && Boolean(hist?.stopped || filtered || filtersOpen)
  const scopeLabel = boardScopeLabel(t, scope)
  const scopeCountText = filtered ? boardScopeCount(t, scope, visible.length) : ''
  const partialTotal = Math.max(1, Math.ceil((detail.headSeq ?? allMessages.length) / EARLIER_LIMIT))
  const partialLoaded = Math.max(0, Math.min(partialTotal - 1, Math.floor(allMessages.length / EARLIER_LIMIT)))
  return h(
    'div',
    { style: S.view },
    h(
      'div',
      { style: S.boardBar },
      h(
        'div',
        { style: S.searchBox },
        h(SearchIcon),
        h('input', {
          ref: searchInputRef,
          type: 'search',
          'data-board-search': '',
          placeholder: t('board.search'),
          'aria-label': t('board.search'),
          value: query,
          style: S.boardSearch,
          onChange: onSearchChange,
          onInput: onSearchChange,
        }),
      ),
      h(
        'button',
        {
          ref: filterToggleRef,
          type: 'button',
          'data-board-filter-toggle': '',
          'aria-label': t('board.filters'),
          title: t('board.filters'),
          'aria-expanded': filtersOpen,
          'aria-controls': filtersOpen ? filterPanelId : undefined,
          style: S.filterToggle(filtersOpen),
          onClick: toggleFilters,
        },
        h(FilterIcon),
        hasPanelFilter ? h('span', { style: S.filterDot, 'data-filter-dot': '', 'aria-hidden': 'true' }) : null,
      ),
    ),
    filtersOpen
      ? h(
          'div',
          { id: filterPanelId, style: S.filterPanel, 'data-board-filter-panel': '' },
          h(
            'div',
            { style: S.row },
            h(
              'button',
              {
                type: 'button',
                role: 'switch',
                'aria-checked': follow,
                'data-board-follow': '',
                style: S.followButton,
                onClick: () => (follow ? onToggleFollowOff() : toLatest()),
              },
              h('span', { style: S.followTrack(follow), 'aria-hidden': 'true' }, h('span', { style: S.followThumb(follow) })),
              t('board.follow'),
            ),
            isMemberScope(scope)
              ? h(
                  'select',
                  {
                    'data-board-scope-kind': '',
                    'aria-label': t('board.scope.kind'),
                    value: scope.kind,
                    style: S.boardScopeSelect,
                    onChange: (event) => {
                      const kind = event.target.value
                      if (isMemberScope(scope)) updateFilter(query, { kind, member: scope.member })
                    },
                  },
                  h(
                    'option',
                    { value: 'from' },
                    t('board.scope.from', { name: scope.member }),
                  ),
                  h('option', { value: 'to' }, t('board.scope.to', { name: scope.member })),
                  h('option', { value: 'either' }, t('board.scope.either', { name: scope.member })),
                )
              : null,
          ),
          roster.length
            ? h(
                'div',
                { style: S.memberChips },
                ...roster.map((m) => {
                  const active = isMemberScope(scope) && scope.member === m.name
                  const count = postCounts.all + (postCounts.counts.get(m.name) ?? 0)
                  const chipLabel = boardScopeCount(t, { kind: chipKind, member: m.name }, count)
                  return h(
                    'button',
                    {
                      key: m.name,
                      type: 'button',
                      'data-member-chip': m.name,
                      'aria-pressed': active,
                      'aria-label': chipLabel,
                      title: chipLabel,
                      style: S.memberChip(active),
                      onClick: () =>
                        updateFilter(
                          query,
                          isMemberScope(scope) && scope.member === m.name
                            ? null
                            : { kind: isMemberScope(scope) ? scope.kind : 'either', member: m.name },
                        ),
                    },
                    m.name,
                    ' ',
                    h(
                      'span',
                      { style: S.memberChipCount, 'data-partial': isComplete ? undefined : 'true' },
                      isComplete ? count : isHistoryLoading ? '…' : `${count}+`,
                    ),
                  )
                }),
              )
            : null,
          h(
            'div',
            { style: S.memberChips },
            ...['broadcast', 'unaddressed'].map((kind) => {
              const active = scope?.kind === kind
              return h(
                'button',
                {
                  key: kind,
                  type: 'button',
                  'data-board-category': kind,
                  'aria-pressed': active,
                  style: S.memberChip(active),
                  onClick: () => updateFilter(query, scope?.kind === kind ? null : { kind }),
                },
                kind === 'broadcast' ? t('board.scope.broadcast') : t('board.scope.unaddressed'),
              )
            }),
          ),
        )
      : null,
    filtered
      ? h(
          'div',
          {
            ref: scopeBarRef,
            role: 'group',
            tabIndex: -1,
            'aria-label': scopeLabel ?? t('board.filters'),
            'data-board-scope-bar': '',
            style: S.boardBanner,
          },
          scope ? h('span', { style: S.boardScopeLabel, 'data-board-scope-label': '' }, scopeLabel) : null,
          scope ? ' ' : null,
          h('span', { role: 'status', style: S.boardScopeCount, 'data-board-scope-count': '' }, scopeCountText),
          !isComplete ? ' ' : null,
          !isComplete
            ? h(
                'span',
                { style: S.boardScopePartial, 'data-board-scope-partial': '' },
                t('board.scope.partial', { loaded: partialLoaded, total: partialTotal }),
              )
            : null,
          ' ',
          h(
            'button',
            {
              type: 'button',
              'data-board-scope-clear': '',
              style: S.boardBannerAction,
              onClick: clearScopeBar,
            },
            t('board.scope.clear'),
          ),
        )
      : null,
    showSearchingBar
      ? h('div', { role: 'status', style: S.historyStatus, 'data-board-searching': '' }, t('board.searching'))
      : null,
    showIncomplete
      ? h(
          'div',
          { role: 'status', style: S.historyStatus, 'data-board-history-incomplete': '' },
          h('span', null, t('board.partialHistory')),
          h(
            'button',
            {
              type: 'button',
              'data-board-resume-history': '',
              style: S.resumeHistory,
              onClick: () => app.loadFullHistory(detail.id),
            },
            t('board.resumeHistory'),
          ),
        )
      : null,
    jumpNotice
      ? h(
          'div',
          { style: S.boardBanner, 'data-board-jump-notice': jumpNotice.status },
          h(
            'span',
            { role: 'status', 'aria-live': 'polite', style: S.boardJumpText },
            h('span', { key: jumpNotice.key }, jumpNotice.text),
          ),
          jumpNotice.action
            ? h(
                'button',
                {
                  ref: jumpActionRef,
                  type: 'button',
                  'data-board-jump-action': jumpNotice.action,
                  style: S.boardBannerAction,
                  onClick: jumpNotice.onAction,
                },
                jumpNotice.actionLabel,
              )
            : null,
        )
      : null,
    h(
      'div',
      { style: S.feedStack },
      h(
        'div',
        { style: S.feedWrap },
        h(
          'div',
          {
            ref: feedRef,
            style: S.feed,
            onScroll,
            onWheel: onFeedInput,
            onTouchMove: onFeedInput,
            onPointerDown: onFeedInput,
            'data-board-feed': '',
            'data-board-has-newer': boardHasNewer ? 'true' : undefined,
          },
          boardHasEarlier
            ? h(
                'div',
                { key: 'earlier', style: S.historyStatus, 'data-board-earlier': '', 'data-state': earlier.status },
                h(
                  Button,
                  {
                    type: 'button',
                    variant: 'ghost',
                    size: 'xs',
                    'aria-disabled': earlier.status === 'loading' || undefined,
                    onClick: () => {
                      app.cancelJump()
                      loadEarlier()
                    },
                  },
                  t(earlier.status === 'failed' ? 'board.earlierRetry' : 'board.loadEarlier'),
                ),
                boardEarlierCount > 0
                  ? h(
                      'span',
                      { style: S.boardEarlierCount, 'data-board-earlier-count': '' },
                      t('board.earlierHidden', { n: boardEarlierCount }),
                    )
                  : null,
                earlier.status === 'loading'
                  ? h('span', { role: 'status' }, t('board.earlierLoading'))
                  : earlier.status === 'failed'
                    ? h('span', { role: 'status' }, t('board.earlierFailed'))
                    : null,
              )
            : null,
          allMessages.length === 0 ? h('div', { key: 'empty', style: S.muted }, t('board.empty')) : null,
          showSearchingInFeed
            ? h('div', { key: 'searching', role: 'status', style: S.noMatch, 'data-board-searching': '' }, t('board.searching'))
            : null,
          allMessages.length > 0 && visible.length === 0 && showIncomplete && filtered
            ? h(
                'div',
                { key: 'clear-partial', style: S.noMatch },
                h(Button, { type: 'button', size: 'xs', onClick: clearFilters }, t('board.clearFilters')),
              )
            : null,
          allMessages.length > 0 && visible.length === 0 && isComplete
            ? h(
                'div',
                { key: 'no-match', style: S.noMatch, 'data-board-no-match': '' },
                h('span', null, t('board.noMatch')),
                h(Button, { type: 'button', size: 'xs', onClick: clearFilters }, t('board.clearFilters')),
              )
            : null,
          ...boardMounted.flatMap((m) => {
            const authorMember = memberByName.get(m.author)
            const retired = authorMember?.killed_at != null || authorMember?.run_state === 'killed'
            return [
              m === firstUnread
                ? h(
                    'div',
                    { key: 'unread', style: S.divider, 'data-unread-divider': '' },
                    h('span', null, t('board.unread')),
                    h('span', { style: S.dividerLine, 'aria-hidden': 'true' }),
                  )
                : null,
              h(Post, {
                key: m.seq,
                message: m,
                retired,
                unread: Boolean(firstUnread && m.seq >= firstUnread.seq),
                focused: focusSeq === m.seq,
                focus: held && focusSeq === m.seq ? focusToken : 0,
                feedWidth,
                onJump: boardHandleJump,
                onFoldSettle: boardHandleFoldSettle,
                onFoldToggle: boardHandleFoldToggle,
                expandedAtMount: folds.has(m.seq),
                onExpand: boardHandleExpand,
                onFocusScroll: boardHandleFocusScroll,
                language,
                mentionTitles,
                outcome: m.seq === outcomeSeq,
              }),
            ]
          }),
        ),
        showFloatingLatest
          ? h(
              'button',
              {
                ref: latestBtnRef,
                type: 'button',
                'data-jump-latest': '',
                'aria-label':
                  newWhileAway > 0 ? t('board.latestAriaCount', { n: newWhileAway }) : t('board.latestAria'),
                style: S.jumpLatest,
                onClick: toLatest,
              },
              h(DownArrowIcon),
              newWhileAway > 0 ? t('board.latestCount', { n: newWhileAway }) : t('board.latest'),
            )
          : null,
      ),
      showDockedResume
        ? h(
            'div',
            { style: S.boardResumeBar, 'data-board-resume-bar': '' },
            h(
              'button',
              {
                ref: resumeBtnRef,
                type: 'button',
                'data-board-resume': '',
                'aria-label':
                  newWhileAway > 0 ? t('board.resumeAriaCount', { n: newWhileAway }) : t('board.resumeAria'),
                style: S.boardResumeButton,
                onClick: toLatest,
              },
              newWhileAway > 0 ? t('board.resumeCount', { n: newWhileAway }) : t('board.resume'),
            ),
          )
        : null,
    ),
    h(
      'div',
      { role: 'status', 'aria-live': 'polite', style: S.srOnly },
      announcement ? h('span', { key: announcement.id }, t('board.newPosts', { n: announcement.count })) : null,
    ),
  )
}

const Post = React.memo(function Post({
  message,
  retired,
  unread,
  focused,
  focus,
  feedWidth,
  onJump,
  onFoldSettle,
  onFoldToggle,
  onExpand,
  onFocusScroll,
  language,
  mentionTitles,
  outcome,
  expandedAtMount = false,
}) {
  const ref = React.useRef(null)
  const bodyRef = React.useRef(null)
  const [expanded, setExpanded] = useState(expandedAtMount)
  const [foldCap, setFoldCap] = useState(null)
  const tRow = (key, vars) => translate(language, key, vars)
  useEffect(() => {
    if (focus > 0) onFocusScroll?.(focus, message.seq, ref.current)
  }, [focus])
  const recipients = postRecipients(message)
  const recordedMentions = new Set(recipients.filter((name) => name !== 'all'))
  const allowBroadcast = Boolean(message.mention_all)
  const stripped = stripLeadingMentions(message.text, message)
  const bodyText = stripped.trim() ? stripped : String(message.text ?? '')
  useLayoutEffect(() => {
    if (ref.current?.style?.contentVisibility) {
      ref.current.style.contentVisibility = ''
      ref.current.style.containIntrinsicBlockSize = ''
    }
    const el = bodyRef.current
    if (!el) return
    const lh = lineHeightOf(el)
    if (!lh) {
      setFoldCap((prev) => (prev === null ? prev : null))
      return
    }
    const limit = FOLD_LINES * lh
    const next = el.scrollHeight > limit + FOLD_TOLERANCE_PX ? limit : null
    setFoldCap((prev) => (prev === next ? prev : next))
  }, [bodyText, feedWidth])
  const foldedOnce = React.useRef(false)
  useLayoutEffect(() => {
    if (!foldedOnce.current) {
      foldedOnce.current = true
      return
    }
    onFoldSettle?.(message.seq)
  }, [foldCap])
  const expandedOnce = React.useRef(false)
  useLayoutEffect(() => {
    if (!expandedOnce.current) {
      expandedOnce.current = true
      return
    }
    onFoldToggle?.(message.seq, expanded)
  }, [expanded])
  const long = foldCap !== null
  const folded = long && !expanded
  const stampTitle = formatTime(message.created_at, language)
  const clock = stampTitle ? formatClock(message.created_at, language) : ''
  const segments = postSegments(bodyText)
  const replyRefs = message.refs?.length
    ? (() => {
        const inline = new Set(segments.map((segment) => segment.seq).filter(Boolean))
        return message.refs.filter((seq) => Number.isInteger(seq) && seq >= 1 && seq <= 999_999_999 && !inline.has(seq))
      })()
    : []
  const author = typeof message.author === 'string' && message.author.trim() ? message.author : ''
  const jump = (seq, key) =>
    h('button', { key, type: 'button', style: S.seqChip, 'data-seq-ref': seq, onClick: () => onJump(seq) }, `#${seq}`)
  return h(
    'article',
    {
      ref,
      tabIndex: -1,
      'aria-label': author
        ? tRow('board.post.name', { seq: message.seq, author })
        : tRow('board.post.nameNoAuthor', { seq: message.seq }),
      style: S.post(focused, unread),
      'data-seq': message.seq,
      'data-focused': focused ? 'true' : undefined,
      'data-unread': unread ? 'true' : undefined,
    },
    message.author === 'system'
      ? h(SystemAvatar)
      : h(Ant, { name: message.author, size: 'board', pose: retired ? 'retired' : 'still' }),
    h(
      'div',
      { style: S.postMain },
      h(
        'div',
        { style: S.boardPostHead, 'data-post-head': '' },
        h(
          'span',
          { style: S.boardPostWho, 'data-post-who': '' },
          h(
            'span',
            { style: S.boardPostAuthor, 'data-post-author': '', title: author ? `@${author}` : undefined },
            `@${message.author}`,
          ),
          recipients.length
            ? h(
                'span',
                { style: S.boardPostRouting, 'data-post-routing': '' },
                '→ ',
                ...recipients.flatMap((name, i) => [
                  i > 0 ? ' ' : null,
                  h(
                    'span',
                    { key: name, style: S.boardPostRecipient },
                    `@${name}${i < recipients.length - 1 ? ',' : ''}`,
                  ),
                ]),
              )
            : null,
          message.kind && message.kind !== 'post'
            ? h('span', { style: S.postKind, 'data-post-kind': '' }, labelOf(tRow, 'kind', message.kind))
            : null,
          outcome ? ' ' : null,
          outcome ? h('span', { style: S.postOutcome, 'data-post-outcome': '' }, tRow('board.outcome')) : null,
        ),
        h(
          'span',
          { style: S.boardPostStamp, 'data-post-stamp': '', title: stampTitle || undefined },
          `#${message.seq}`,
          clock
            ? h(
                'span',
                { 'data-post-clock': '' },
                ' · ',
                h('time', { dateTime: new Date(message.created_at * 1000).toISOString() }, clock),
              )
            : null,
        ),
      ),
      h(
        'div',
        {
          ref: bodyRef,
          style: folded ? S.postBodyFolded(foldCap) : S.postBody,
          'data-post-body': '',
          'data-folded': folded ? 'true' : undefined,
        },
        ...segments.map((segment, i) => {
          if (segment.mention) {
            const recorded = segment.mention === 'all' ? allowBroadcast : recordedMentions.has(segment.mention)
            if (!recorded) return segment.text
            const title = segment.mention === 'all' ? '@all' : (mentionTitles?.get(segment.mention) ?? `@${segment.mention}`)
            return h('span', { key: i, style: S.boardMention, 'data-mention': segment.mention, title }, segment.text)
          }
          if (segment.seq) return jump(segment.seq, `seg-${i}`)
          return segment.text
        }),
      ),
      long
        ? h(
            'button',
            {
              type: 'button',
              'data-post-fold': expanded ? 'less' : 'more',
              'aria-expanded': expanded,
              style: S.foldButton,
              onClick: () => {
                if (!expanded) onExpand?.()
                setExpanded((open) => !open)
              },
            },
            tRow(expanded ? 'board.showLess' : 'board.showMore'),
          )
        : null,
      replyRefs.length
        ? h('div', { style: S.row }, h('span', { style: S.muted }, tRow('board.refs')), ...replyRefs.map((seq) => jump(seq, `ref-${seq}`)))
        : null,
    ),
  )
})

// == Members and the transcript viewer ============================================================
//
// The roster and the Worker Transcript Viewer. Reading the transcript (`session.transcript`) is the
// controller's job, in createSwarmBoard (Shared).

const MEM_FIELD_BG = 'var(--portal-surface-field, var(--ui-bg-tertiary))'
const MEM_FIELD_STROKE = 'var(--portal-stroke-field, var(--ui-stroke-primary))'
const MEM_SURFACE_RADIUS = 'var(--portal-radius-surface, calc(var(--radius-scalar) * 0.375rem))'
const MEM_PANEL_RADIUS = 'var(--portal-radius-panel, calc(var(--radius-scalar) * 0.5625rem))'
const MEM_PREVIEW = { ...OV_ELLIPSIS, flex: '1 1 0', fontSize: '0.75rem' }

addStyles({
  memStack: { ...OV_COL, gap: '0.625rem' },
  memSearchWrap: (focused) => ({
    display: 'flex',
    alignItems: 'center',
    gap: '0.4375rem',
    padding: '0.3125rem 0.625rem',
    borderRadius: MEM_SURFACE_RADIUS,
    background: MEM_FIELD_BG,
    border: `1px solid ${focused ? 'var(--portal-text-brand, var(--ui-accent))' : MEM_FIELD_STROKE}`,
    outline: focused ? '2px solid var(--portal-text-brand, var(--ui-accent))' : 'none',
    outlineOffset: focused ? '-2px' : undefined,
    color: QUIET_INK,
    minWidth: 0,
    boxSizing: 'border-box',
  }),
  memSearchInput: {
    flex: '1 1 auto',
    minWidth: 0,
    width: '100%',
    border: 'none',
    background: 'transparent',
    color: 'var(--ui-text-primary)',
    font: 'inherit',
    fontSize: '0.8125rem',
    outline: 'none',
    padding: 0,
    boxSizing: 'border-box',
  },
  memLeadWrap: (divided) => ({
    ...OV_COL,
    borderBottom: divided ? `1px solid ${DIVIDER}` : 'none',
    paddingBottom: divided ? '0.625rem' : 0,
  }),
  memGroup: (separated) => ({
    ...OV_COL,
    gap: '0.375rem',
    borderTop: separated ? `1px solid ${DIVIDER}` : 'none',
    paddingTop: separated ? '0.625rem' : '0.125rem',
  }),
  memGroupHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.375rem',
    minWidth: 0,
  },
  memGroupBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.375rem',
    width: '100%',
    padding: '0.125rem 0',
    border: 'none',
    background: 'transparent',
    color: QUIET_INK,
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  memGroupLabel: S.ovEyebrow,
  memGroupCount: {
    fontSize: '0.6875rem',
    fontWeight: 400,
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
  },
  memGroupChev: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: QUIET_INK,
    flex: 'none',
  },
  memRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.625rem',
    padding: '0.25rem 0',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  memTileWrap: {
    position: 'relative',
    display: 'inline-flex',
    flex: 'none',
  },
  memTileDot: (tone) => tileDotStyle(tone === 'attention' ? ATTENTION : 'var(--ui-accent)'),
  memBody: { ...OV_COL, gap: '0.125rem', flex: '1 1 auto' },
  memHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: '0.125rem 0.4375rem',
    minWidth: 0,
  },
  memHandle: {
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  memState: (tone) => ({
    fontSize: '0.75rem',
    fontWeight: tone === 'attention' ? 600 : tone === 'working' ? 500 : 400,
    color: tone === 'working' ? 'var(--ui-accent)' : tone === 'attention' ? ATTENTION : QUIET_INK,
    overflowWrap: 'anywhere',
    maxWidth: '100%',
  }),
  memStamp: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.25rem',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.6875rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
    minWidth: 0,
    maxWidth: '100%',
    overflowWrap: 'anywhere',
  },
  memStampLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.25rem',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.6875rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  memModelWrap: {
    display: 'inline-flex',
    minWidth: 0,
    maxWidth: 'min(20rem, 100%)',
  },
  memModel: {
    ...OV_ELLIPSIS,
    display: 'inline-block',
    maxWidth: 'min(20rem, 100%)',
  },
  memSeqBtn: {
    font: 'inherit',
    color: QUIET_INK,
    background: 'transparent',
    border: 'none',
    padding: '0 0.125rem',
    borderRadius: CONTROL_RADIUS,
    cursor: 'pointer',
    textDecoration: 'underline',
  },
  memUnread: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.3125rem',
    fontSize: '0.75rem',
    fontWeight: 500,
    color: ATTENTION,
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  memUnreadDot: dotStyle('0.375rem', ATTENTION),
  memTask: {
    fontSize: '0.8125rem',
    color: 'var(--ui-text-primary)',
    lineHeight: 1.35,
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  memFoot: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '0.5rem',
    minWidth: 0,
    marginTop: '0.0625rem',
  },
  memPreview: { ...MEM_PREVIEW, color: 'var(--ui-text-secondary)' },
  memNoPosts: { flex: '1 1 0', minWidth: 0, fontSize: '0.75rem', lineHeight: 1.35, color: QUIET_INK, overflowWrap: 'anywhere' },
  memLeadStateGroup: {
    display: 'inline-flex',
    alignItems: 'baseline',
    flexWrap: 'nowrap',
    maxWidth: '100%',
    minWidth: 0,
  },
  memLeadCloseSep: {
    fontSize: '0.75rem',
    color: QUIET_INK,
    whiteSpace: 'pre',
    flex: 'none',
  },
  memLeadCloseBtn: {
    font: 'inherit',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.75rem',
    fontVariantNumeric: 'tabular-nums',
    color: QUIET_INK,
    background: 'transparent',
    border: 'none',
    padding: '0 0.125rem',
    borderRadius: CONTROL_RADIUS,
    cursor: 'pointer',
    textDecoration: 'underline',
    whiteSpace: 'nowrap',
    flex: 'none',
  },
  memLeadFoot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    gap: '0.25rem 0.5rem',
    minWidth: 0,
    marginTop: '0.125rem',
  },
  memLeadPreview: {
    flex: '1 1 10rem',
    minWidth: 0,
    fontSize: '0.75rem',
    lineHeight: 1.4,
    color: 'var(--ui-text-secondary)',
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
  },
  memLeadActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.5rem',
    marginInlineStart: 'auto',
    flex: 'none',
  },
  memQuietBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.25rem',
    flex: 'none',
    marginInlineStart: 'auto',
    font: 'inherit',
    fontSize: '0.75rem',
    color: QUIET_INK,
    background: 'transparent',
    border: 'none',
    padding: '0.0625rem 0.125rem',
    borderRadius: CONTROL_RADIUS,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },
  trPanel: { ...OV_COL, position: 'relative', gap: '0.625rem' },
  trBackBtn: {
    order: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.25rem',
    alignSelf: 'flex-start',
    font: 'inherit',
    fontSize: '0.8125rem',
    color: QUIET_INK,
    background: 'transparent',
    border: 'none',
    padding: '0.125rem 0',
    borderRadius: CONTROL_RADIUS,
    cursor: 'pointer',
  },
  trHeader: {
    order: 0,
    display: 'flex',
    alignItems: 'flex-start',
    gap: '0.625rem',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  trMeta: {
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
    lineHeight: 1.35,
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  trNotice: {
    order: 0,
    display: 'flex',
    alignItems: 'flex-start',
    gap: '0.5rem',
    borderRadius: MEM_PANEL_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    fontSize: '0.75rem',
    lineHeight: 1.4,
    padding: '0.5rem 0.75rem',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  trNoticeDot: (tone) =>
    dotStyle('0.4375rem', tone === 'running' ? 'var(--ui-accent)' : 'var(--ui-success)', { marginTop: '0.3125rem' }),
  trOmitted: {
    order: 1,
    fontSize: '0.75rem',
    color: QUIET_INK,
    padding: '0.125rem 0',
    overflowWrap: 'anywhere',
  },
  trList: { ...OV_COL, order: 1 },
  trRow: { ...OV_COL, gap: '0.3125rem', borderTop: `1px solid ${DIVIDER}`, padding: '0.625rem 0' },
  trRowHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: '0.25rem 0.5rem',
    minWidth: 0,
  },
  trRole: { ...S.ovEyebrow, letterSpacing: '0.05em' },
  trToolName: {
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  trTime: {
    marginInlineStart: 'auto',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.6875rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
    flex: 'none',
  },
  trBody: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    color: 'var(--ui-text-primary)',
    lineHeight: 1.45,
    minWidth: 0,
  },
  trToolOut: {
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.75rem',
    lineHeight: 1.45,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    borderRadius: MEM_SURFACE_RADIUS,
    padding: '0.4375rem 0.625rem',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  modelsNote: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '0.4375rem',
    fontSize: '0.75rem',
    lineHeight: 1.4,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
  modelsInfo: {
    fontSize: '0.75rem',
    lineHeight: 1.4,
    color: QUIET_INK,
    overflowWrap: 'anywhere',
    minWidth: 0,
  },
})

addMessages({
  en: {
    'members.search': 'Search Members',
    'members.group.active': 'Active',
    'members.group.standingBy': 'Standing by',
    'members.group.retired': 'Retired',
    'members.group.team': 'Team',
    'members.leadState': 'Lead · {state}',
    'members.waitingOn': 'Waiting on {names}',
    'members.retired': 'Retired',
    'members.runs': '{n} Runs',
    'members.runs.one': '{n} Run',
    'members.closePost': 'Swarm closed by the system, post #{seq}',
    'members.endedUnread': 'Had unread Mentions when its last Run ended',
    'members.lastPost': 'Last post #{seq}',
    'members.noPosts': 'No posts yet',
    'members.startedNoPosts': 'Run started · no post yet',
    'members.noMatches': 'No matching Members.',
    'members.openLead': 'Lead session',
    'members.openFailed': 'Could not open the Lead session.',
    'members.transcript': 'Transcript',
    'members.transcriptFor': 'Transcript for @{name}',
    'members.back': 'All Members',
    'members.posts': 'Posts',
    'members.postsBy': 'Posts by @{name}',
    'transcript.loading': 'Loading the transcript…',
    'transcript.running': 'Running: new rows appear as the worker writes them.',
    'transcript.finished': 'Finished.',
    'transcript.runOf': 'Run {n} of {total}',
    'transcript.omitted': '{n} earlier rows not shown.',
    'transcript.omitted.one': '{n} earlier row not shown.',
    'transcript.notStarted': 'This Member has not started a Run yet.',
    'transcript.unavailable': 'This transcript is not available: the Lead session does not list this worker, or it was archived.',
    'transcript.error.not_found': 'The gateway does not have the Lead session in the active profile.',
    'transcript.error.profile_mismatch': 'This transcript belongs to another profile.',
    'transcript.error.invalid_params': 'The gateway refused the transcript request.',
    'transcript.error.generic': 'Could not reach the gateway. Retrying.',
    'transcript.role.user': 'User',
    'transcript.role.assistant': 'Assistant',
    'transcript.role.tool': 'Tool',
    'transcript.role.system': 'System',
    'members.route': 'Route: {route}',
    'members.route.default': 'Route: default ({name})',
    'members.route.lead': "Route: Lead's model",
    'members.route.subagent': 'Route: subagent model',
    'members.route.unknown': 'Route: default',
    'members.route.notRecorded': 'Route: not recorded yet',
    'members.route.planned': 'Planned route: {route}',
    'members.route.planned.default': 'Planned route: default ({name})',
    'members.route.planned.lead': "Planned route: Lead's model",
    'members.route.planned.subagent': 'Planned route: subagent model',
    'members.route.planned.unknown': 'Planned route: default',
    'members.model.provider': 'Provider: {provider}',
    'members.model.effort': 'Effort: {effort}',
    'models.notice.mainPinnedModel': "Member models is 'main', but delegation.model pins every subagent to {model}. Members run on the subagent model. Clear delegation.model and delegation.provider (Settings ▸ Model ▸ Subagents) to follow the main model.",
    'models.notice.mainPinnedProvider': "Member models is 'main', but delegation.provider pins every subagent to provider '{provider}'. Members run on the subagent model. Clear delegation.model and delegation.provider (Settings ▸ Model ▸ Subagents) to follow the main model.",
    'models.notice.mainPinnedBaseUrl': "Member models is 'main', but delegation.base_url pins every subagent to a custom endpoint. Members run on the subagent model. Clear delegation.base_url to follow the main model.",
    'models.notice.mainNoRoute': "Member models is 'main', but no model route runs the main model ({model}). Members run on the default route '{default_route}'. Add a route with the main model or pick another setting.",
    'models.notice.mainNoRouteLead': "Member models is 'main', but no model route runs the main model ({model}). Members run on the Lead's model. Add a route with the main model or pick another setting.",
    'models.notice.routesBackend': "Member models is 'routes', but delegation.backend is '{backend}'. Members run on the subagent model. Turn on model routes (hermes delegation config) and start a new session.",
    'models.notice.noText': "Member models is '{mode}', but it is not available with this subagent setup. Members are sent with no route.",
    'models.info.mainRoute': "Members run on route '{route}' ({model}, effort {effort}); the effort comes from the route, not the main model.",
    'models.effort.notSet': 'not set',
  },
  'pt-BR': {
    'members.search': 'Buscar Membros',
    'members.group.active': 'Ativos',
    'members.group.standingBy': 'Em espera',
    'members.group.retired': 'Encerrados',
    'members.group.team': 'Equipe',
    'members.leadState': 'Lead · {state}',
    'members.waitingOn': 'Aguardando {names}',
    'members.retired': 'Encerrado',
    'members.runs': '{n} Runs',
    'members.runs.one': '{n} Run',
    'members.closePost': 'Swarm encerrado pelo sistema, post #{seq}',
    'members.endedUnread': 'Tinha Menções não lidas ao fim do último Run',
    'members.lastPost': 'Último post #{seq}',
    'members.noPosts': 'Nenhum post ainda',
    'members.startedNoPosts': 'Run iniciado · ainda sem post',
    'members.noMatches': 'Nenhum Membro encontrado.',
    'members.openLead': 'Sessão do Lead',
    'members.openFailed': 'Não foi possível abrir a sessão do Lead.',
    'members.transcript': 'Transcrição',
    'members.transcriptFor': 'Transcrição de @{name}',
    'members.back': 'Todos os Membros',
    'members.posts': 'Posts',
    'members.postsBy': 'Posts de @{name}',
    'transcript.loading': 'Carregando a transcrição…',
    'transcript.running': 'Em execução: novas linhas aparecem conforme o executor escreve.',
    'transcript.finished': 'Concluído.',
    'transcript.runOf': 'Run {n} de {total}',
    'transcript.omitted': '{n} linhas anteriores não exibidas.',
    'transcript.omitted.one': '{n} linha anterior não exibida.',
    'transcript.notStarted': 'Este Membro ainda não iniciou um Run.',
    'transcript.unavailable': 'Esta transcrição não está disponível: a sessão do Lead não lista este executor, ou foi arquivada.',
    'transcript.error.not_found': 'O gateway não tem a sessão do Lead no perfil ativo.',
    'transcript.error.profile_mismatch': 'Esta transcrição pertence a outro perfil.',
    'transcript.error.invalid_params': 'O gateway recusou o pedido da transcrição.',
    'transcript.error.generic': 'Não foi possível acessar o gateway. Tentando de novo.',
    'transcript.role.user': 'Usuário',
    'transcript.role.assistant': 'Assistente',
    'transcript.role.tool': 'Ferramenta',
    'transcript.role.system': 'Sistema',
    'members.route': 'Rota: {route}',
    'members.route.default': 'Rota: padrão ({name})',
    'members.route.lead': 'Rota: modelo do Lead',
    'members.route.subagent': 'Rota: modelo dos subagentes',
    'members.route.unknown': 'Rota: padrão',
    'members.route.notRecorded': 'Rota: ainda não registrada',
    'members.route.planned': 'Rota prevista: {route}',
    'members.route.planned.default': 'Rota prevista: padrão ({name})',
    'members.route.planned.lead': 'Rota prevista: modelo do Lead',
    'members.route.planned.subagent': 'Rota prevista: modelo dos subagentes',
    'members.route.planned.unknown': 'Rota prevista: padrão',
    'members.model.provider': 'Provedor: {provider}',
    'members.model.effort': 'Esforço: {effort}',
    'models.notice.mainPinnedModel': "Member models está em 'main', mas delegation.model fixa todo subagente em {model}. Os Membros rodam no modelo dos subagentes. Limpe delegation.model e delegation.provider (Settings ▸ Model ▸ Subagents) para seguir o modelo principal.",
    'models.notice.mainPinnedProvider': "Member models está em 'main', mas delegation.provider fixa todo subagente no provedor '{provider}'. Os Membros rodam no modelo dos subagentes. Limpe delegation.model e delegation.provider (Settings ▸ Model ▸ Subagents) para seguir o modelo principal.",
    'models.notice.mainPinnedBaseUrl': "Member models está em 'main', mas delegation.base_url fixa todo subagente num endpoint próprio. Os Membros rodam no modelo dos subagentes. Limpe delegation.base_url para seguir o modelo principal.",
    'models.notice.mainNoRoute': "Member models está em 'main', mas nenhuma rota de modelo roda o modelo principal ({model}). Os Membros rodam na rota padrão '{default_route}'. Adicione uma rota com o modelo principal ou escolha outra opção.",
    'models.notice.mainNoRouteLead': "Member models está em 'main', mas nenhuma rota de modelo roda o modelo principal ({model}). Os Membros rodam no modelo do Lead. Adicione uma rota com o modelo principal ou escolha outra opção.",
    'models.notice.routesBackend': "Member models está em 'routes', mas delegation.backend é '{backend}'. Os Membros rodam no modelo dos subagentes. Ative as rotas de modelo (hermes delegation config) e comece uma nova sessão.",
    'models.notice.noText': "Member models está em '{mode}', mas não está disponível com esta configuração de subagentes. Os Membros são enviados sem rota.",
    'models.info.mainRoute': "Os Membros rodam na rota '{route}' ({model}, esforço {effort}); o esforço vem da rota, não do modelo principal.",
    'models.effort.notSet': 'não definido',
  },
})

/** Every Plan task assigned to `name` across `plan.tasks` (map or array) and `plan.threads`. */
function memberPlanTasks(plan, name) {
  const out = []
  const add = (value) => { const text = planText(value); if (text) out.push(text) }
  const addOwned = (list) => {
    if (!Array.isArray(list)) return
    for (const entry of list) if (entry && typeof entry === 'object' && entry.owner === name) add(entry)
  }
  const tasks = plan?.tasks
  if (Array.isArray(tasks)) addOwned(tasks)
  else if (tasks && typeof tasks === 'object' && Object.hasOwn(tasks, name)) {
    const raw = tasks[name]
    if (Array.isArray(raw)) raw.forEach(add)
    else add(raw)
  }
  if (Array.isArray(plan?.threads)) for (const thread of plan.threads) addOwned(thread?.tasks)
  return out
}

/** The Plan task assigned to `name`, whether recorded in `plan.tasks` (map or array) or `plan.threads`. */
const memberPlanTask = (plan, name) => planTask(plan, name) || memberPlanTasks(plan, name)[0] || ''

/** The state word, semantic tone, and `data-status` value for one Member row. */
function memberStateDisplay(member, status, t, options = {}) {
  const view = resolveMemberState(member, status, t)
  const stateWord = (options.closed ? closedLeadLabel(member, status, 'closed', t) : null) ?? view.text
  const text = member?.name === LEAD_NAME && view.code !== 'lead_ended' ? t('members.leadState', { state: stateWord }) : stateWord
  return { text, dataStatus: view.dataStatus, tone: view.tone, waiting: view.waiting }
}

/** Group workers by run state (Active / Standing by / Retired) or as Team / Retired when closed/abandoned. */
function groupWorkers(workers, swarmState) {
  const ended = swarmState === 'closed' || swarmState === 'abandoned'
  const retired = workers.filter(isKilledMember)
  const live = workers.filter((m) => !isKilledMember(m))
  if (ended) {
    return [
      { key: 'team', items: live },
      { key: 'retired', items: retired },
    ].filter((g) => g.items.length > 0)
  }
  const active = live.filter((m) => m.run_state === 'running' || m.run_state === 'starting')
  const standingBy = live.filter((m) => m.run_state !== 'running' && m.run_state !== 'starting')
  return [
    { key: 'active', items: active },
    { key: 'standingBy', items: standingBy },
    { key: 'retired', items: retired },
  ].filter((g) => g.items.length > 0)
}

function TranscriptIcon() {
  return h(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true', style: { flex: 'none' } },
    h('path', { d: 'M2 3h8M2 6h8M2 9h5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
  )
}

function ExternalIcon() {
  return h(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true', style: { flex: 'none' } },
    h('path', {
      d: 'M7 2h3v3M10 2 5.5 6.5M9 6.5V9.5a.5.5 0 0 1-.5.5h-6a.5.5 0 0 1-.5-.5v-6a.5.5 0 0 1 .5-.5H5.5',
      stroke: 'currentColor',
      strokeWidth: 1.2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

const isFocusVisible = (el) => {
  try { return Boolean(el?.matches?.(':focus-visible')) } catch { return true }
}

const nonEmptyString = (value) => (typeof value === 'string' && value.trim().length > 0 ? value : null)

/** The Member's displayed route state (`sent` | `planned` | `unknown`) and named route (or null). */
function memberRouteInfo(member, runs) {
  if (runs.length) {
    const latest = runs[runs.length - 1]
    const latestSa = nonEmptyString(latest.subagent_id)
    if (!latestSa) {
      const sent = nonEmptyString(latest.requested_option)
      if (sent) return { state: 'sent', route: sent }
      if (latest.route_settled === true) return { state: 'sent', route: null }
      return { state: 'unknown', route: null }
    }
    let settledAny = false
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      if (runs[i].subagent_id !== latestSa) continue
      const sent = nonEmptyString(runs[i].requested_option)
      if (sent) return { state: 'sent', route: sent }
      if (runs[i].route_settled === true) settledAny = true
    }
    const memberSa = nonEmptyString(member?.subagent_id)
    if (member?.dispatch_recorded === true && (!memberSa || memberSa === latestSa)) {
      return { state: 'sent', route: nonEmptyString(member.dispatch_option) }
    }
    if (settledAny) return { state: 'sent', route: null }
    return { state: 'unknown', route: null }
  }
  if (member?.dispatch_recorded === true) {
    return { state: 'sent', route: nonEmptyString(member.dispatch_option) }
  }
  return { state: 'planned', route: nonEmptyString(member?.option) }
}

/** The label for one worker's route item in the Member row stamp. */
function memberRouteText(routeInfo, models, t) {
  if (routeInfo.state === 'unknown') return t('members.route.notRecorded')
  const prefix = routeInfo.state === 'planned' ? 'members.route.planned' : 'members.route'
  if (nonEmptyString(routeInfo.route)) return t(prefix, { route: routeInfo.route })
  const defaultRoute = nonEmptyString(models?.defaultRoute)
  if (defaultRoute) return t(`${prefix}.default`, { name: defaultRoute })
  if (models?.modelRoutes === true) return t(`${prefix}.lead`)
  if (models?.modelRoutes === false) return t(`${prefix}.subagent`)
  return t(`${prefix}.unknown`)
}

/** Recorded model metadata from the Member's most recent Run, or null when none is recorded. */
function memberModelInfo(runs) {
  if (!runs.length) return null
  const latest = runs[runs.length - 1]
  const model = nonEmptyString(latest.model)
  if (!model) return null
  return {
    model,
    provider: nonEmptyString(latest.provider),
    effort: nonEmptyString(latest.reasoning_effort),
  }
}

/** Tooltip text for a Member's model span: full id plus provider and reasoning effort when known. */
function memberModelTip(modelInfo, t) {
  const parts = [modelInfo.model]
  if (modelInfo.provider) parts.push(t('members.model.provider', { provider: modelInfo.provider }))
  if (modelInfo.effort) parts.push(t('members.model.effort', { effort: modelInfo.effort }))
  return parts.join(' · ')
}

/** Localized unavailable notice or `main_route` information line built from `/health` values, or null. */
function modelsNoteOf(models, language, t) {
  if (!models) return null
  const kind = models.available === false ? 'notice' : models.reason === 'main_route' ? 'info' : null
  if (!kind) return null
  const message = nonEmptyString(models.message)
  if (kind === 'notice' && !message) {
    return { kind, text: t('models.notice.noText', { mode: models.mode ?? '' }), fallback: false }
  }
  if (language === 'en') return message ? { kind, text: message, fallback: false } : null
  const values = models.values
  let text = null
  if (values) {
    if (models.reason === 'main_pinned') {
      if (values.pin === 'model' && nonEmptyString(values.model)) {
        text = t('models.notice.mainPinnedModel', { model: values.model })
      } else if (values.pin === 'provider' && nonEmptyString(values.provider)) {
        text = t('models.notice.mainPinnedProvider', { provider: values.provider })
      } else if (values.pin === 'base_url') {
        text = t('models.notice.mainPinnedBaseUrl')
      }
    } else if (models.reason === 'main_no_route' && nonEmptyString(values.model)) {
      text = nonEmptyString(values.default_route)
        ? t('models.notice.mainNoRoute', { model: values.model, default_route: values.default_route })
        : t('models.notice.mainNoRouteLead', { model: values.model })
    } else if (models.reason === 'routes_backend' && nonEmptyString(values.backend)) {
      text = t('models.notice.routesBackend', { backend: values.backend })
    } else if (models.reason === 'main_route' && nonEmptyString(values.route) && nonEmptyString(values.model)) {
      const effort = values.effort === null ? t('models.effort.notSet') : nonEmptyString(values.effort)
      if (effort) text = t('models.info.mainRoute', { route: values.route, model: values.model, effort })
    }
  }
  if (text) return { kind, text, fallback: false }
  return message ? { kind, text: message, fallback: true } : null
}

function ModelsNote({ models, language, t }) {
  const note = modelsNoteOf(models, language, t)
  if (!note) return null
  if (note.kind === 'notice') {
    return h(
      'div',
      { style: S.modelsNote, 'data-models-notice': '' },
      h('span', { style: { ...S.memUnreadDot, marginTop: '0.3125rem' }, 'aria-hidden': 'true' }),
      h('span', { style: { minWidth: 0 }, ...(note.fallback ? { lang: 'en' } : {}) }, note.text),
    )
  }
  return h(
    'div',
    { style: S.modelsInfo, 'data-models-info': '' },
    note.fallback ? h('span', { lang: 'en' }, note.text) : note.text,
  )
}

const findMemberRow = (root, name) =>
  root
    ? [...root.querySelectorAll('[data-member-row]')].find((el) => el.getAttribute('data-member-row') === name) ?? null
    : null

/** Shared display state, unread flag, tile dot tone, pose, mark tone, and rule tooltip for MemberRow and TranscriptPanel. */
function memberRowMeta(member, status, runs, t, options = {}) {
  const killed = member ? isKilledMember(member, status) : false
  // Runs arrive oldest first; the flag is the one the Overview reads, on the latest finished Run.
  const unread = Boolean(runs.filter((r) => r.ended_at != null).at(-1)?.ended_with_unread)
  const display = member ? memberStateDisplay(member, status, t, options) : null
  const markTone = antMarkTone(member, status, options)
  const dotTone =
    killed || markTone
      ? null
      : unread || status?.status === 'needs_attention' || (display?.waiting.length ?? 0) > 0
        ? 'attention'
        : status?.status === 'working'
          ? 'working'
          : null
  const tipLabel = member ? memberTipLabel({ rule: status?.rule, run_state: status?.run_state ?? member.run_state }, t) : ''
  const pose = antPose(member, status, options)
  return { unread, display, dotTone, tipLabel, pose, markTone }
}

function MemberBadge({ name, member, status, meta, retired = false, headAttr = false, controlStatus = false, stateSuffix = null, stamp = null, stampLine = null, children }) {
  const { display, dotTone, tipLabel } = meta
  const bodyChildren = Array.isArray(children) ? children : [children]
  const statusTip = display
    ? h(
        Tip,
        { label: tipLabel },
        h(
          'span',
          {
            style: S.memState(display.tone),
            tabIndex: 0,
            'data-status': display.dataStatus,
            ...(controlStatus ? { 'data-member-control': 'status' } : {}),
          },
          display.text,
        ),
      )
    : null
  return h(
    React.Fragment,
    null,
    h(
      'span',
      { style: S.memTileWrap },
      h(Ant, { name, pose: meta.pose ?? antPose(member, status), markTone: meta.markTone ?? antMarkTone(member, status), size: 'members' }),
      dotTone ? h('span', { style: S.memTileDot(dotTone), 'aria-hidden': 'true' }) : null,
    ),
    h(
      'div',
      { style: S.memBody },
      h(
        'div',
        { style: S.memHead, ...(headAttr ? { 'data-member-head': '' } : {}) },
        h('span', { style: retired ? { ...S.memHandle, opacity: 0.65 } : S.memHandle }, `@${name}`),
        statusTip ? ' ' : null,
        statusTip && stateSuffix ? h('span', { style: S.memLeadStateGroup }, statusTip, stateSuffix) : statusTip,
        stamp ? ' ' : null,
        stamp,
      ),
      stampLine,
      ...bodyChildren,
    ),
  )
}

function MembersTab({ detail }) {
  const { app, state, t, language } = useBoard()
  const kept = useTabPlace()
  const [query, setQuery] = useState(() => kept.query ?? '')
  const [searchFocused, setSearchFocused] = useState(false)
  const [retiredOpen, setRetiredOpen] = useState(() => kept.retiredOpen ?? false)
  useEffect(() => {
    kept.query = query
    kept.retiredOpen = retiredOpen
  }, [query, retiredOpen])
  const rosterRef = useRef(null)
  const pendingControlFocus = useRef(null)
  const returnFocusRef = useRef(null)
  const open = state.transcript?.swarmId === detail.id ? state.transcript : null

  if (!open && rosterRef.current) {
    const active = rosterRef.current.ownerDocument?.activeElement
    const row = active && rosterRef.current.contains(active) ? active.closest?.('[data-member-row]') : null
    const ctrl = row ? active.closest?.('[data-member-control]') : null
    pendingControlFocus.current =
      row && ctrl
        ? { el: active, member: row.getAttribute('data-member-row'), control: ctrl.getAttribute('data-member-control') }
        : null
  } else {
    pendingControlFocus.current = null
  }

  useLayoutEffect(() => {
    const saved = pendingControlFocus.current
    pendingControlFocus.current = null
    if (!saved || !rosterRef.current || saved.el.isConnected) return
    const doc = rosterRef.current.ownerDocument
    const cur = doc?.activeElement
    if (cur && cur !== doc.body && cur.isConnected) return
    findMemberRow(rosterRef.current, saved.member)?.querySelector(`[data-member-control="${saved.control}"]`)?.focus?.()
  })

  useEffect(() => {
    if (open || !returnFocusRef.current) return
    const target = returnFocusRef.current
    returnFocusRef.current = null
    findMemberRow(rosterRef.current, target)?.querySelector('[data-member-control="transcript"]')?.focus?.()
  }, [open])

  useEffect(() => {
    const target = state.focusMember
    if (!target || open) return
    const memberRec = detail.members.find((m) => m.name === target)
    if (memberRec) {
      if (!rosterRef.current) return
      const row = findMemberRow(rosterRef.current, target)
      if (!row) {
        const openRetired = isKilledMember(memberRec) && !retiredOpen
        const clearQuery = Boolean(query)
        if (openRetired || clearQuery) {
          if (openRetired) setRetiredOpen(true)
          if (clearQuery) setQuery('')
          return
        }
      } else {
        row.scrollIntoView?.({ block: 'nearest' })
        row.querySelector('[data-member-control]')?.focus?.()
      }
    }
    app.store.set({ focusMember: null })
  }, [state.focusMember, detail.id, detail.members, retiredOpen, query, open])

  const closed = detail.swarm?.state === 'closed'
  const statusOf = new Map(shownOverviewRows(detail).map((row) => [row.name, row]))
  if (open) {
    const closeAndReturnFocus = () => {
      returnFocusRef.current = open.member
      app.closeTranscript()
    }
    return h(TranscriptPanel, {
      transcript: open,
      detail,
      status: statusOf.get(open.member),
      closed,
      t,
      language,
      closeTranscript: closeAndReturnFocus,
    })
  }

  const runsByMember = new Map()
  for (const r of detail.runs) {
    let list = runsByMember.get(r.member)
    if (!list) {
      list = []
      runsByMember.set(r.member, list)
    }
    list.push(r)
  }
  const closeSeq = closed ? (acceptedCloseOf(detail.swarm?.state, boardMessages(detail, state.history))?.seq ?? null) : null

  const needle = query.trim().toLowerCase()
  const searching = needle.length > 0
  const matches = (member) => {
    if (!searching) return true
    const status = statusOf.get(member.name)
    const haystack = [
      member.name,
      `@${member.name}`,
      member.role ?? '',
      labelOf(t, 'role', member.role),
      ...memberPlanTasks(detail.plan, member.name),
      memberStateDisplay(member, status, t, { closed }).text,
    ]
    const previewInfo = resolvePreview(status, detail.messages)
    if (previewInfo?.text) haystack.push(previewInfo.text)
    if (member.name !== LEAD_NAME) {
      const memberRuns = runsByMember.get(member.name) ?? []
      const routeInfo = memberRouteInfo(member, memberRuns)
      const modelInfo = memberModelInfo(memberRuns)
      haystack.push(memberRouteText(routeInfo, state.models, t))
      if (modelInfo?.model) haystack.push(modelInfo.model)
    }
    return haystack.some((part) => String(part).toLowerCase().includes(needle))
  }

  const filtered = detail.members.filter(matches)
  const lead = filtered.find((m) => m.name === LEAD_NAME) ?? null
  const workers = filtered.filter((m) => m.name !== LEAD_NAME)
  const groups = groupWorkers(workers, detail.swarm?.state)

  const renderRow = (m, retired = false) =>
    h(MemberRow, {
      key: m.name,
      app,
      detail,
      member: m,
      status: statusOf.get(m.name),
      runs: runsByMember.get(m.name) ?? [],
      task: memberPlanTask(detail.plan, m.name),
      retired,
      closed,
      models: state.models,
      t,
      closeSeq: m.name === LEAD_NAME ? closeSeq : null,
    })

  return h(
    'div',
    { ref: rosterRef, style: S.memStack },
    h(ModelsNote, { models: state.models, language, t }),
    h(
      'div',
      { style: S.memSearchWrap(searchFocused), 'data-members-search': '' },
      h(SearchIcon),
      h('input', {
        type: 'search',
        value: query,
        placeholder: t('members.search'),
        'aria-label': t('members.search'),
        style: S.memSearchInput,
        onInput: (event) => setQuery(event.target.value),
        onChange: (event) => setQuery(event.target.value),
        onFocus: (event) => setSearchFocused(isFocusVisible(event.currentTarget)),
        onBlur: () => setSearchFocused(false),
      }),
    ),
    lead
      ? h('div', { style: S.memLeadWrap(groups.length > 0) }, renderRow(lead, false))
      : null,
    ...groups.map((group, idx) => {
      const isRetired = group.key === 'retired'
      const expanded = isRetired ? searching || retiredOpen : true
      return h(
        'section',
        { key: group.key, style: S.memGroup(isRetired && (idx > 0 || Boolean(lead))), 'data-member-group': group.key },
        isRetired
          ? h(
              'button',
              {
                type: 'button',
                disabled: searching,
                'aria-expanded': expanded ? 'true' : 'false',
                style: S.memGroupBtn,
                onClick: () => setRetiredOpen((prev) => !prev),
              },
              h('span', { style: S.memGroupLabel }, t(`members.group.${group.key}`)),
              ' ',
              h('span', { style: S.memGroupCount }, group.items.length),
              h(ChevronIcon, { dir: expanded ? 'up' : 'down', size: 13, style: S.memGroupChev }),
            )
          : h(
              'div',
              { style: S.memGroupHead },
              h('span', { style: S.memGroupLabel }, t(`members.group.${group.key}`)),
              ' ',
              h('span', { style: S.memGroupCount }, group.items.length),
            ),
        ...(expanded ? group.items.map((m) => renderRow(m, isRetired)) : []),
      )
    }),
    searching && !lead && groups.length === 0 ? h('div', { style: S.muted }, t('members.noMatches')) : null,
  )
}

/** Localized unread-mention notice shared by MemberRow and TranscriptPanel headers. */
function endedUnreadNotice(unread, t) {
  if (!unread) return null
  return h(
    'div',
    { style: S.memUnread, 'data-ended-unread': '' },
    h('span', { style: S.memUnreadDot, 'aria-hidden': 'true' }),
    t('members.endedUnread'),
  )
}

function MemberRow({ app, detail, member, status, runs, task, retired, closed, models, t, closeSeq = null }) {
  const isClosed = closed ?? detail.swarm?.state === 'closed'
  const isLead = member.name === LEAD_NAME
  const meta = memberRowMeta(member, status, runs, t, { closed: isClosed })
  const seq = status?.last_post_seq
  const previewInfo = resolvePreview(status, detail.messages)
  const hasPost = hasAuthoredPost(status)
  const runState = member?.run_state ?? status?.run_state
  const startedNoPosts = !isLeadMember(member) && !isKilledMember(member, status) && runState === 'running'
  const emptyPostText = !hasPost ? t(startedNoPosts ? 'members.startedNoPosts' : 'members.noPosts') : null

  const stampItems = []
  if (!isLead) {
    const routeInfo = memberRouteInfo(member, runs)
    const route = memberRouteText(routeInfo, models, t)
    stampItems.push(h('span', { key: 'route', 'data-member-route': '' }, route))
    const modelInfo = memberModelInfo(runs)
    if (modelInfo) {
      stampItems.push(
        h(
          'span',
          { key: 'model', style: S.memModelWrap },
          h(
            Tip,
            { label: memberModelTip(modelInfo, t) },
            h('span', { style: S.memModel, tabIndex: 0, 'data-member-model': '' }, modelInfo.model),
          ),
        ),
      )
      if (modelInfo.effort && !retired) stampItems.push(h('span', { key: 'effort', 'data-member-effort': '' }, modelInfo.effort))
    }
    stampItems.push(h('span', { key: 'runs' }, t('members.runs', { n: runs.length })))
  }
  if (seq) {
    stampItems.push(
      h(
        'button',
        {
          key: 'seq',
          type: 'button',
          style: S.memSeqBtn,
          'data-member-control': 'last-post',
          'aria-label': t('members.lastPost', { seq }),
          onClick: () => app.showPost(detail.id, seq),
        },
        `#${seq}`,
      ),
    )
  }
  const stampChildren = stampItems.flatMap((item, i) =>
    i === 0 ? [item] : [h('span', { key: `sep-${i}`, 'aria-hidden': 'true' }, ' · '), item],
  )
  const closeSuffix =
    isLead && typeof closeSeq === 'number' && Number.isInteger(closeSeq) && closeSeq > 0
      ? h(
          React.Fragment,
          null,
          h('span', { style: S.memLeadCloseSep, 'aria-hidden': 'true' }, ' · '),
          h(
            'button',
            {
              type: 'button',
              style: S.memLeadCloseBtn,
              'data-member-control': 'close-post',
              'aria-label': t('members.closePost', { seq: closeSeq }),
              onClick: () => app.showPost(detail.id, closeSeq),
            },
            `#${closeSeq}`,
          ),
        )
      : null

  const action =
    !isLead
      ? h(
          'button',
          {
            type: 'button',
            style: S.memQuietBtn,
            'data-member-control': 'transcript',
            'aria-label': t('members.transcriptFor', { name: member.name }),
            onClick: () => app.openTranscript(detail.id, member, detail.swarm?.lead_session_id),
          },
          h(TranscriptIcon),
          t('members.transcript'),
        )
      : app.canOpenSession() && detail.swarm?.lead_session_id
        ? h(
            'button',
            {
              type: 'button',
              style: S.memQuietBtn,
              'data-member-control': 'lead',
              onClick: () => app.openLead(detail.swarm.lead_session_id),
            },
            h(ExternalIcon),
            t('members.openLead'),
          )
        : null

  const postsBtn = h(
    'button',
    {
      type: 'button',
      style: S.memQuietBtn,
      'data-member-control': 'posts',
      'aria-label': t('members.postsBy', { name: member.name }),
      onClick: () => app.showBoardScope(detail.id, { kind: 'from', member: member.name }),
    },
    t('members.posts'),
  )

  return h(
    'div',
    { style: S.memRow, 'data-member-row': member.name },
    h(
      MemberBadge,
      {
        name: member.name,
        member,
        status,
        meta,
        retired,
        headAttr: true,
        controlStatus: true,
        stateSuffix: closeSuffix,
        // The Lead keeps its #seq in the head line; a worker's stamp is its own line under the name.
        stamp: isLead && stampChildren.length ? h('span', { style: S.memStamp, 'data-member-stamp': '' }, ...stampChildren) : null,
        stampLine: !isLead && stampChildren.length ? h('div', { style: S.memStampLine, 'data-member-stamp': '' }, ...stampChildren) : null,
      },
      meta.unread ? ' ' : null,
      endedUnreadNotice(meta.unread, t),
      task ? ' ' : null,
      task ? h('div', { style: S.memTask, title: task, 'data-member-task': '' }, task) : null,
      ' ',
      isLead
        ? h(
            'div',
            { style: S.memLeadFoot },
            previewInfo
              ? h('span', { style: S.memLeadPreview, title: previewInfo.raw, 'data-last-post': '' }, previewInfo.text)
              : emptyPostText
                ? h('span', { style: S.memNoPosts }, emptyPostText)
                : null,
            ' ',
            h('span', { style: S.memLeadActions }, action, action ? ' ' : null, postsBtn),
          )
        : h(
            'div',
            { style: S.memFoot },
            previewInfo
              ? h('span', { style: S.memPreview, title: previewInfo.raw, 'data-last-post': '' }, previewInfo.text)
              : emptyPostText
                ? h('span', { style: S.memNoPosts }, emptyPostText)
                : null,
            action ? ' ' : null,
            action,
            ' ',
            postsBtn,
          ),
    ),
  )
}

/** One Member's transcript in place of the roster: rows oldest first, as text. */
function TranscriptPanel({ transcript, detail, status, closed, t, language, closeTranscript }) {
  const statusId = React.useId()
  const backRef = useRef(null)
  useEffect(() => {
    backRef.current?.focus?.()
  }, [transcript.token])

  const member = detail.members.find((m) => m.name === transcript.member)
  const runs = detail.runs.filter((r) => r.member === transcript.member)
  const task = memberPlanTask(detail.plan, transcript.member)
  const meta = memberRowMeta(member, status, runs, t, { closed: closed ?? detail.swarm?.state === 'closed' })

  const metaParts = []
  if (member?.role) metaParts.push(labelOf(t, 'role', member.role))
  if (task) metaParts.push(task)
  if (runs.length > 0) {
    let runIndex = -1
    if (transcript.subagentId) {
      for (let i = runs.length - 1; i >= 0; i -= 1) {
        if (runs[i].subagent_id === transcript.subagentId) {
          runIndex = i
          break
        }
      }
    }
    const n = runIndex >= 0 ? runIndex + 1 : runs.length
    metaParts.push(t('transcript.runOf', { n, total: runs.length }))
  }

  // One persistent live region stays mounted at the same child slot across every phase so assistive
  // tech hears status updates; flex `order` keeps Finished visually below the rows.
  const isFinished = transcript.phase === 'live' && !transcript.running && !transcript.error
  const statusState = transcript.phase === 'loading' || transcript.phase === 'live' ? transcript.phase : undefined
  let statusDot = null
  let statusText = ''
  if (transcript.phase === 'refused') {
    statusText = ''
  } else if (transcript.error) {
    statusText = t(transcript.error)
  } else if (transcript.phase === 'loading') {
    statusText = t('transcript.loading')
  } else if (transcript.phase === 'live') {
    statusDot = transcript.running ? 'running' : 'finished'
    statusText = t(transcript.running ? 'transcript.running' : 'transcript.finished')
  } else if (transcript.phase === 'notStarted') {
    statusText = t('transcript.notStarted')
  } else if (transcript.phase === 'unavailable') {
    statusText = t('transcript.unavailable')
  }
  const statusStyle = !statusText ? S.srOnly : isFinished ? { ...S.trNotice, order: 2 } : S.trNotice

  return h(
    'div',
    { style: S.trPanel, 'data-transcript': transcript.member },
    h(
      'button',
      { ref: backRef, type: 'button', style: S.trBackBtn, onClick: closeTranscript },
      h(ChevronIcon, { dir: 'left', size: 12 }),
      t('members.back'),
    ),
    h(
      'div',
      { style: S.trHeader },
      h(
        MemberBadge,
        { name: transcript.member, member, status, meta },
        meta.unread ? ' ' : null,
        endedUnreadNotice(meta.unread, t),
        metaParts.length ? ' ' : null,
        metaParts.length ? h('div', { style: S.trMeta }, metaParts.join(' · ')) : null,
      ),
    ),
    h(
      'div',
      { id: statusId, role: 'status', style: statusStyle, 'data-transcript-state': statusState },
      statusDot ? h('span', { style: S.trNoticeDot(statusDot), 'aria-hidden': 'true' }) : null,
      statusText || null,
    ),
    transcript.phase === 'refused' ? h('div', { role: 'alert', style: S.urgent }, t(transcript.error)) : null,
    transcript.phase === 'live' && transcript.omitted > 0
      ? h('div', { style: S.trOmitted, 'data-transcript-omitted': String(transcript.omitted) }, t('transcript.omitted', { n: transcript.omitted }))
      : null,
    h(TranscriptRows, {
      rows: transcript.rows,
      omitted: transcript.omitted,
      resetCount: transcript.resetCount,
      language,
    }),
  )
}

const TranscriptRows = React.memo(function TranscriptRows({ rows, omitted, resetCount, language }) {
  if (!rows.length) return null
  return h(
    'div',
    { style: S.trList },
    ...rows.map((row, i) => h(TranscriptRow, { key: `${resetCount}:${omitted + i}`, row, language })),
  )
})

const TranscriptRow = React.memo(function TranscriptRow({ row, language }) {
  const tool = row.role === 'tool'
  const tRow = (key, vars) => translate(language, key, vars)
  return h(
    'article',
    { style: S.trRow, 'data-transcript-row': '', 'data-role': String(row.role ?? '') },
    h(
      'div',
      { style: S.trRowHead },
      h('span', { style: S.trRole }, labelOf(tRow, 'transcript.role', row.role)),
      tool && row.name ? ' ' : null,
      tool && row.name ? h('span', { style: S.trToolName }, String(row.name)) : null,
      ' ',
      h('span', { style: S.trTime }, formatTime(row.timestamp, language)),
    ),
    h('div', { style: tool ? S.trToolOut : S.trBody }, String((tool ? row.context : row.text) ?? '')),
  )
})

// == History / Raw ================================================================================

addStyles({
  rawToolbar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.5rem',
    flexWrap: 'wrap',
    minWidth: 0,
  },
  rawSegmentGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.125rem',
    padding: '0.125rem',
    borderRadius: CHIP_RADIUS,
    background: CONTROL_BG,
    maxWidth: '100%',
  },
  rawSegment: (active) => ({
    font: 'inherit',
    fontSize: '0.75rem',
    lineHeight: '1.25rem',
    fontWeight: active ? 600 : 400,
    color: active ? 'var(--ui-text-primary)' : QUIET_INK,
    background: active ? STAGE_BG : 'transparent',
    border: `1px solid ${active ? CONTROL_STROKE : 'transparent'}`,
    borderRadius: CONTROL_RADIUS,
    padding: '0.1875rem 0.625rem',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  }),
  auditList: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', minWidth: 0 },
  auditRow: (last) => ({
    display: 'flex',
    flexDirection: 'column',
    gap: '0.1875rem',
    padding: '0.5rem 0',
    background: 'transparent',
    borderBottom: last ? 'none' : `1px solid ${DIVIDER}`,
    minWidth: 0,
  }),
  auditHead: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '0.25rem 0.5rem', minWidth: 0 },
  auditAction: { fontFamily: 'var(--dt-font-mono)', fontSize: '0.75rem', color: 'var(--ui-text-primary)', overflowWrap: 'anywhere' },
  auditActor: { fontSize: '0.75rem', color: 'var(--ui-text-secondary)', overflowWrap: 'anywhere' },
  auditTime: {
    marginInlineStart: 'auto',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.75rem',
    fontVariantNumeric: 'tabular-nums',
    color: 'var(--ui-text-secondary)',
    whiteSpace: 'nowrap',
  },
  auditDetail: { fontFamily: 'var(--dt-font-mono)', fontSize: '0.6875rem', color: 'var(--ui-text-secondary)', overflowWrap: 'anywhere' },
  rawMeta: {
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.75rem',
    fontVariantNumeric: 'tabular-nums',
    color: 'var(--ui-text-secondary)',
    overflowWrap: 'anywhere',
  },
  pre: {
    margin: 0,
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.75rem',
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    border: 'none',
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    padding: '0.75rem 0.875rem',
    minWidth: 0,
    maxWidth: '100%',
    boxSizing: 'border-box',
  },
})

addMessages({
  en: {
    'history.title': 'History',
    'history.loading': 'Loading History…',
    'history.empty': 'No History events yet.',
    'history.copy': 'Copy JSON',
    'history.refresh': 'Refresh',
    'raw.segments': 'Raw views',
    'raw.json': 'swarm.json',
    'raw.lines': '{n} lines',
    'raw.lines.one': '{n} line',
    'notice.jsonCopied': 'Copied the JSON to the clipboard.',
  },
  'pt-BR': {
    'history.title': 'Histórico',
    'history.loading': 'Carregando Histórico…',
    'history.empty': 'Nenhum evento no Histórico ainda.',
    'history.copy': 'Copiar JSON',
    'history.refresh': 'Atualizar',
    'raw.segments': 'Visualizações do JSON',
    'raw.json': 'swarm.json',
    'raw.lines': '{n} linhas',
    'raw.lines.one': '{n} linha',
    'notice.jsonCopied': 'JSON copiado para a área de transferência.',
  },
})

const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null
const utf8ByteLength = (text) => (utf8Encoder ? utf8Encoder.encode(text).length : text.length)

function formatBytes(bytes, language) {
  if (bytes < 1024) return `${bytes} B`
  const unit = bytes >= 1024 * 1024 ? 'MB' : 'KB'
  const value = bytes / (unit === 'MB' ? 1024 * 1024 : 1024)
  try {
    return `${new Intl.NumberFormat(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)} ${unit}`
  } catch {
    return `${value.toFixed(1)} ${unit}`
  }
}

function HistoryTab({ detail: { id } }) {
  const { app, state, t, language } = useBoard()
  const [segment, setSegment] = useState('history')
  useEffect(() => {
    if (app.store.get().raw?.id !== id) app.loadRaw(id)
  }, [id])
  const raw = state.raw?.id === id ? state.raw : null
  if (!raw || (raw.loading && !raw.data)) return h('div', { role: 'status', style: S.muted }, t('history.loading'))
  const isHistory = segment === 'history'
  const events = isHistory ? [...(raw.data.audit_events ?? [])].sort((a, b) => b.id - a.id) : null
  const json = isHistory ? null : JSON.stringify(raw.data, null, 2)
  const action = isHistory
    ? h(Button, { type: 'button', variant: 'ghost', size: 'xs', onClick: () => app.loadRaw(id) }, t('history.refresh'))
    : h(Button, { type: 'button', variant: 'outline', size: 'xs', onClick: () => app.copyJson(json) }, t('history.copy'))
  return h(
    'div',
    { style: S.stack },
    h(
      'div',
      { style: S.rawToolbar },
      h(
        'div',
        { role: 'group', 'aria-label': t('raw.segments'), style: S.rawSegmentGroup },
        h(
          'button',
          {
            type: 'button',
            'data-raw-segment': 'history',
            'aria-pressed': isHistory ? 'true' : 'false',
            style: S.rawSegment(isHistory),
            onClick: () => setSegment('history'),
          },
          t('history.title'),
        ),
        h(
          'button',
          {
            type: 'button',
            'data-raw-segment': 'json',
            'aria-pressed': !isHistory ? 'true' : 'false',
            style: S.rawSegment(!isHistory),
            onClick: () => setSegment('json'),
          },
          t('raw.json'),
        ),
      ),
      action,
    ),
    isHistory
      ? events.length
        ? h(
            'ol',
            { style: S.auditList },
            ...events.map((event, index) => {
              const hasDetail = Boolean(event.detail && Object.keys(event.detail).length)
              return h(
                'li',
                { key: event.id, style: S.auditRow(index === events.length - 1), 'data-audit-event': String(event.id) },
                h(
                  'div',
                  { style: S.auditHead },
                  h('span', { style: S.auditAction }, event.action),
                  ' ',
                  h('span', { style: S.auditActor }, `@${event.actor}`),
                  ' ',
                  h('span', { style: S.auditTime }, formatTime(event.at, language)),
                ),
                hasDetail ? ' ' : null,
                hasDetail ? h('div', { style: S.auditDetail }, JSON.stringify(event.detail)) : null,
              )
            }),
          )
        : h('div', { style: S.muted }, t('history.empty'))
      : h(
          React.Fragment,
          null,
          h(
            'div',
            { style: S.rawMeta, 'data-raw-meta': '' },
            `${formatBytes(utf8ByteLength(json), language)} · ${t('raw.lines', { n: json.split('\n').length })}`,
          ),
          h('pre', { style: S.pre, 'data-raw-json': '' }, json),
        ),
  )
}

// == Graph tab ====================================================================================
//
// The Graph tab's Colony honeycomb map, Mentions graph and Board Replay, sharing the one-time
// full-history loader with Board search.

const COLONY_SQRT3 = Math.sqrt(3)
const COLONY_K = COLONY_SQRT3 / 2
const COLONY_RING1 = [
  [0, -1],
  [1, 0],
  [-1, 1],
  [1, -1],
  [0, 1],
  [-1, 0],
]
const COLONY_RING2 = [
  [2, -1],
  [-2, 1],
  [0, -2],
  [2, 0],
  [-2, 2],
  [1, -2],
  [1, 1],
  [-2, 0],
  [2, -2],
  [0, 2],
  [-1, 2],
  [-1, -1],
]
const COLONY_SLOT18 = [0, 3]
const COLONY_STATE_IDS = ['working', 'waiting', 'resting', 'done']
const COLONY_ZOOM_FACTOR = 1.6
const COLONY_ZOOM_STEP_MIN_PX = 1
const COLONY_FIT_SNAP_PX = 0.5
const COLONY_FIT_MIN = 12
const COLONY_FIT_MAX = 108
const COLONY_PAD = { colonyQueen: 36, colonyLarge: 24, colony: 13 }
const COLONY_GLIDE = 'transform 0.55s cubic-bezier(.3, .7, .2, 1), opacity 0.3s, filter 0.3s'
const COLONY_HUB_TINT = antColours(antIdentity(LEAD_NAME)).tile
const COLONY_CONTROL_BG = 'var(--portal-surface-control, var(--ui-bg-card))'
const GRAPH_BADGE_BG = 'var(--portal-surface-control, var(--ui-bg-secondary))'
const GRAPH_ROUND = 'var(--portal-radius-round, 9999px)'
const GRAPH_ELLIPSIS = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
const GRAPH_SVG = { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block', overflow: 'visible' }
const GRAPH_ICON_BTN = (disabled) => ({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '1.75rem',
  height: '1.75rem',
  padding: 0,
  color: disabled ? 'var(--ui-text-secondary)' : 'var(--ui-text-primary)',
  cursor: disabled ? 'default' : 'pointer',
  font: 'inherit',
})
const MENTIONS_BADGE_BASE = {
  display: 'inline-flex',
  alignItems: 'center',
  height: '1.125rem',
  borderRadius: GRAPH_ROUND,
  background: GRAPH_BADGE_BG,
  border: `1px solid ${CONTROL_STROKE}`,
  color: 'var(--ui-text-primary)',
  fontSize: '0.6875rem',
  fontWeight: 500,
  lineHeight: 1,
}
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

addStyles({
  graphRoot: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.625rem',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  graphSummary: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '0.25rem',
    flexWrap: 'wrap',
    fontSize: '0.8125rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
  },
  graphSummaryStrong: {
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
  },
  colonyStage: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.375rem',
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  colonyTopBar: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '0.75rem',
    minWidth: 0,
  },
  colonyTally: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexWrap: 'wrap',
    gap: '0.25rem 0.875rem',
    fontSize: '0.8125rem',
    color: 'var(--ui-text-primary)',
    fontVariantNumeric: 'tabular-nums',
  },
  graphInlineItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    whiteSpace: 'nowrap',
  },
  colonyTallyDot: (kind) => ({
    display: 'inline-block',
    width: '7px',
    height: '7px',
    borderRadius: '999px',
    background: kind === 'waiting' ? ATTENTION : kind === 'done' ? 'var(--ui-success)' : 'var(--ui-accent)',
  }),
  colonyZoomBar: {
    display: 'inline-flex',
    alignItems: 'center',
    marginLeft: 'auto',
    flex: 'none',
    border: `1px solid ${CONTROL_STROKE}`,
    borderRadius: CONTROL_RADIUS,
    background: COLONY_CONTROL_BG,
    overflow: 'hidden',
  },
  colonyZoomBtn: (divided, disabled = false, text = false) => ({
    ...GRAPH_ICON_BTN(disabled),
    ...(text ? { width: 'auto', padding: '0 0.5rem', fontSize: '0.75rem', fontWeight: 500, whiteSpace: 'nowrap' } : {}),
    border: 'none',
    borderLeft: divided ? `1px solid ${DIVIDER}` : 'none',
    background: 'transparent',
    opacity: disabled ? 0.45 : 1,
  }),
  colonyScroll: (zoomed, boxHeight) => ({
    position: 'relative',
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    overflow: zoomed ? 'auto' : 'hidden',
    transitionProperty: 'none',
    ...(zoomed ? { height: `${boxHeight}px`, borderRadius: CARD_RADIUS, cursor: 'grab' } : {}),
  }),
  colonyMap: (width, height) => ({
    position: 'relative',
    width: `${width}px`,
    height: `${height}px`,
    userSelect: 'none',
    transitionProperty: 'none',
  }),
  graphSvg: (noPointer = false) => ({ ...GRAPH_SVG, ...(noPointer ? { pointerEvents: 'none' } : {}) }),
  colonyAntLayer: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
  },
  colonyAntBtn: (x, y, width, height, glide) => ({
    position: 'absolute',
    left: 0,
    top: 0,
    width: `${width}px`,
    height: `${height}px`,
    padding: 0,
    margin: 0,
    border: 'none',
    background: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    pointerEvents: 'auto',
    transform: `translate(${Math.round(x - width / 2)}px, ${Math.round(y - height / 2)}px)`,
    ...(glide ? { transition: COLONY_GLIDE } : {}),
  }),
  colonyAntName: {
    position: 'absolute',
    top: '100%',
    left: '50%',
    transform: 'translateX(-50%)',
    marginTop: '1px',
    maxWidth: '56px',
    ...GRAPH_ELLIPSIS,
    fontSize: '10px',
    lineHeight: 1.2,
    color: 'var(--ui-text-secondary)',
    pointerEvents: 'none',
  },
  colonySvgTitle: (fontSize) => ({
    fill: 'var(--ui-text-primary)',
    fontSize: `${fontSize}px`,
    fontWeight: 600,
    textAnchor: 'middle',
  }),
  colonySvgCount: (fontSize, warn = false) => ({
    fill: warn ? ATTENTION : QUIET_INK,
    fontSize: `${fontSize}px`,
    fontWeight: warn ? 500 : 400,
    textAnchor: 'middle',
    fontVariantNumeric: 'tabular-nums',
  }),
  graphLegend: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem 0.875rem',
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
  },
  colonyCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.5rem',
    borderRadius: CARD_RADIUS,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    padding: '0.75rem 0.875rem',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  colonyCardHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.5rem',
    minWidth: 0,
  },
  colonyCardTitle: {
    flex: '1 1 auto',
    minWidth: 0,
    fontSize: '0.9375rem',
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere',
  },
  colonyCardMeta: {
    flex: 'none',
    fontSize: '0.75rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  colonyCloseBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '1.5rem',
    height: '1.5rem',
    padding: 0,
    border: 'none',
    borderRadius: CONTROL_RADIUS,
    background: 'transparent',
    color: QUIET_INK,
    cursor: 'pointer',
    font: 'inherit',
    fontSize: '0.875rem',
    lineHeight: 1,
  },
  colonyCardGoal: {
    fontSize: '0.8125rem',
    color: 'var(--ui-text-secondary)',
    overflowWrap: 'anywhere',
  },
  colonyCardRows: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.5rem',
    minWidth: 0,
  },
  colonyCardRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.5rem',
    width: '100%',
    minWidth: 0,
    padding: '0.25rem 0.375rem',
    border: 'none',
    borderRadius: CONTROL_RADIUS,
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    boxSizing: 'border-box',
  },
  colonyCardRowMain: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '0.125rem',
  },
  colonyCardRowTop: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '0.375rem',
    minWidth: 0,
    ...GRAPH_ELLIPSIS,
  },
  colonyCardRowHandle: {
    flex: 'none',
    fontWeight: 600,
    color: 'var(--ui-text-primary)',
  },
  colonyCardRowTask: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    color: 'var(--ui-text-primary)',
  },
  colonyCardRowNow: {
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
    ...GRAPH_ELLIPSIS,
  },
  colonyCardRowStatus: (status, verifiedDone = false, wrap = false) => ({
    flex: 'none',
    fontSize: '0.75rem',
    fontWeight: 500,
    ...(wrap ? { maxWidth: '45%', textAlign: 'right', lineHeight: 1.25, overflowWrap: 'anywhere' } : { whiteSpace: 'nowrap' }),
    color: verifiedDone
      ? 'var(--ui-success)'
      : status === 'working'
        ? 'var(--ui-accent)'
        : status === 'needs_attention' || status === 'review'
          ? ATTENTION
          : 'var(--ui-text-secondary)',
  }),
  colonyCardEmpty: {
    fontSize: '0.75rem',
    color: 'var(--ui-text-secondary)',
  },
  mentionsHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.5rem',
    flexWrap: 'wrap',
    minWidth: 0,
  },
  mentionsSegmentGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.125rem',
    padding: '0.125rem',
    borderRadius: CHIP_RADIUS,
    background: COLONY_CONTROL_BG,
    maxWidth: '100%',
  },
  mentionsSegment: (active) => ({
    font: 'inherit',
    fontSize: '0.75rem',
    lineHeight: '1.25rem',
    fontWeight: active ? 600 : 400,
    color: active ? 'var(--ui-text-primary)' : QUIET_INK,
    background: active ? STAGE_BG : 'transparent',
    border: `1px solid ${active ? CONTROL_STROKE : 'transparent'}`,
    borderRadius: CONTROL_RADIUS,
    padding: '0.1875rem 0.625rem',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  }),
  mentionsControls: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '0.375rem 1rem',
    minWidth: 0,
  },
  mentionsSwitch: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.4375rem',
    font: 'inherit',
    fontSize: '0.8125rem',
    cursor: 'pointer',
    background: 'transparent',
    border: 'none',
    padding: '0.125rem 0',
    color: 'var(--ui-text-primary)',
  },
  mentionsSwitchTrack: (on) => ({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: on ? 'flex-end' : 'flex-start',
    width: '2rem',
    height: '1.125rem',
    padding: '0.125rem',
    boxSizing: 'border-box',
    borderRadius: 'var(--portal-radius-round, 999px)',
    background: on ? 'var(--portal-surface-brand, var(--ui-accent))' : GRAPH_BADGE_BG,
    border: `1px solid ${on ? 'var(--portal-surface-brand, var(--ui-accent))' : 'var(--portal-stroke-strong, var(--ui-stroke-primary))'}`,
  }),
  mentionsSwitchThumb: (on) => ({
    display: 'block',
    width: '0.75rem',
    height: '0.75rem',
    borderRadius: '50%',
    background: on ? 'var(--portal-text-on-brand, var(--ui-bg-chrome))' : 'var(--ui-text-secondary)',
  }),
  mentionsStatus: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '0.5rem',
    fontSize: '0.75rem',
    color: QUIET_INK,
    minWidth: 0,
  },
  mentionsStatusBtn: {
    font: 'inherit',
    fontSize: '0.75rem',
    fontWeight: 600,
    cursor: 'pointer',
    background: 'transparent',
    border: 'none',
    padding: 0,
    color: 'var(--portal-text-brand, var(--ui-accent))',
  },
  mentionsStage: (height, width = null) => ({
    position: 'relative',
    width: width != null ? `${width}px` : '100%',
    height: `${height}px`,
    minWidth: 0,
    overflow: 'hidden',
    boxSizing: 'border-box',
  }),
  mentionsNode: (node, retired) => ({
    position: 'absolute',
    left: `${node.x}px`,
    top: `${node.y}px`,
    width: `${node.w}px`,
    height: `${node.h}px`,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '0.3125rem',
    padding: '0 0.5rem',
    boxSizing: 'border-box',
    borderRadius: GRAPH_ROUND,
    border: `1px ${retired ? 'dashed' : 'solid'} ${CONTROL_STROKE}`,
    background: CARD_BG,
    color: retired ? 'var(--ui-text-secondary)' : 'var(--ui-text-primary)',
    font: 'inherit',
    fontSize: '0.75rem',
    fontWeight: 500,
    cursor: 'pointer',
  }),
  mentionsNodeName: (retired) => ({
    minWidth: 0,
    ...GRAPH_ELLIPSIS,
    textDecoration: retired ? 'line-through' : 'none',
  }),
  mentionsBroadcastBadge: (left, top) => ({
    ...MENTIONS_BADGE_BASE,
    position: 'absolute',
    left: `${left}px`,
    top: `${top}px`,
    padding: '0 0.3125rem',
    boxSizing: 'border-box',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
  }),
  mentionsLegendBadge: {
    ...MENTIONS_BADGE_BASE,
    padding: '0 0.375rem',
  },
  replayTransport: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.375rem',
    minWidth: 0,
  },
  replayBtn: (disabled) => ({
    ...GRAPH_ICON_BTN(disabled),
    border: `1px solid ${CONTROL_STROKE}`,
    borderRadius: CONTROL_RADIUS,
    background: COLONY_CONTROL_BG,
    opacity: disabled ? 0.5 : 1,
    flex: 'none',
  }),
  replaySlider: (disabled) => ({
    flex: '1 1 8rem',
    minWidth: 0,
    cursor: disabled ? 'default' : 'pointer',
  }),
  replayLiveBtn: (isLive) => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    height: '1.75rem',
    padding: '0 0.5rem',
    border: `1px solid ${isLive ? 'var(--ui-success)' : CONTROL_STROKE}`,
    borderRadius: CONTROL_RADIUS,
    background: COLONY_CONTROL_BG,
    color: isLive ? 'var(--ui-text-primary)' : QUIET_INK,
    font: 'inherit',
    fontSize: '0.75rem',
    fontWeight: isLive ? 600 : 400,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    flex: 'none',
  }),
  replayLiveDot: (isLive) => ({
    display: 'inline-block',
    width: '0.4375rem',
    height: '0.4375rem',
    borderRadius: '50%',
    background: isLive ? 'var(--ui-success)' : 'var(--ui-text-secondary)',
    flex: 'none',
  }),
  replayOptions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.5rem',
    minWidth: 0,
  },
  replayOptionLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    fontSize: '0.75rem',
    color: QUIET_INK,
  },
  replaySelect: {
    font: 'inherit',
    fontSize: '0.75rem',
    height: '1.75rem',
    padding: '0 0.375rem',
    border: `1px solid ${CONTROL_STROKE}`,
    borderRadius: CONTROL_RADIUS,
    background: COLONY_CONTROL_BG,
    color: 'var(--ui-text-primary)',
    cursor: 'pointer',
  },
  replayNote: {
    fontSize: '0.75rem',
    color: QUIET_INK,
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  replayNodeCurrent: (retired) => ({
    border: `2px ${retired ? 'dashed' : 'solid'} var(--ui-text-primary)`,
  }),
  replayCaption: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.375rem',
    borderRadius: CARD_RADIUS,
    border: `1px solid ${DIVIDER}`,
    background: CARD_BG,
    color: 'var(--ui-text-primary)',
    padding: '0.625rem 0.75rem',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  replayCaptionHead: {
    display: 'flex',
    alignItems: 'baseline',
    flexWrap: 'wrap',
    gap: '0.375rem',
    minWidth: 0,
  },
  replayCaptionStamp: {
    marginLeft: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.25rem',
    flex: 'none',
    fontFamily: 'var(--dt-font-mono)',
    fontSize: '0.6875rem',
    color: QUIET_INK,
    fontVariantNumeric: 'tabular-nums',
  },
  replayCaptionBody: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    fontSize: '0.8125rem',
    lineHeight: 1.45,
    color: 'var(--ui-text-primary)',
  },
})

addMessages({
  en: {
    'graph.posts': '{n} posts',
    'graph.posts.one': '{n} post',
    'graph.inMinutes': 'in {minutes} min',
    'colony.mapLabel': 'Colony map',
    'colony.hubDone': '{done}/{total} done',
    'colony.other': 'Other',
    'colony.state.working': 'Working',
    'colony.state.waiting': 'Waiting',
    'colony.state.resting': 'Resting',
    'colony.state.done': 'Done',
    'colony.zoomIn': 'Zoom in',
    'colony.zoomOut': 'Zoom out',
    'colony.fit': 'Fit',
    'colony.fitWhole': 'Fit whole Colony',
    'colony.legend.done': 'Tasks done',
    'colony.legend.beam': 'Just-sent message',
    'colony.legend.waiting': 'Waiting',
    'colony.cardProgress': '{done} of {n} done',
    'colony.cardProgress.one': '{done} of {n} done',
    'colony.closeCard': 'Close details',
    'colony.waitingOn': 'Waiting {names}',
    'colony.noMembers': 'No Members in this cell.',
    'colony.noUpdate': 'No update yet',
    'graph.views': 'Graph views',
    'graph.view.colony': 'Colony',
    'graph.view.mentions': 'Mentions',
    'mentions.graphLabel': 'Mentions graph',
    'mentions.hideInactive': 'Hide inactive',
    'mentions.expandAll': 'Expand @all',
    'mentions.loading': 'Loading full Board history…',
    'mentions.partialCap': 'Showing partial history: page limit reached.',
    'mentions.partialError': 'Showing partial history: could not load earlier posts.',
    'mentions.loadMore': 'Load more',
    'mentions.retry': 'Retry',
    'mentions.legend.direct': '@mention, thickness = count',
    'mentions.legend.broadcast': 'via @all',
    'mentions.legend.unmentioned': 'posted without a Mention',
    'mentions.legend.allPosts': 'posts to everyone',
    'mentions.alt.edgeDirect': '@{from} to @{to}: {n} direct',
    'mentions.alt.edgeDirect.one': '@{from} to @{to}: {n} direct',
    'mentions.alt.edgeBroadcast': '@{from} to @{to}: {count} via @all',
    'mentions.alt.edgeMixed': '@{from} to @{to}: {count} ({direct} direct, {broadcast} via @all)',
    'mentions.alt.broadcast': '@{author}: @all {n} posts to everyone',
    'mentions.alt.broadcast.one': '@{author}: @all {n} post to everyone',
    'mentions.alt.empty': 'No Mentions yet.',
    'replay.controls': 'Replay controls',
    'replay.start': 'To the start',
    'replay.back': 'Previous post',
    'replay.play': 'Play',
    'replay.pause': 'Pause',
    'replay.forward': 'Next post',
    'replay.position': '{k} of {n} · #{seq} at {time} (+{minutes} min)',
    'replay.positionEmpty': '0 of {n}',
    'replay.slider': 'Position in the history',
    'replay.live': 'Follow',
    'replay.speed': 'Speed',
    'replay.speedOption': '{speed}×',
    'replay.pacing': 'Pacing',
    'replay.pace.even': 'Even pace',
    'replay.pace.real': 'Real time',
    'replay.offLoading': 'Replay is off until the full Board history has loaded.',
    'replay.offPartial': 'Replay is off: only part of the Board history is loaded.',
    'replay.offEmpty': 'No posts to replay yet.',
    'replay.openPost': 'Open post #{seq} on the Board',
    'graph.systemClose': 'Swarm closed by the system',
    'graph.systemEvent': 'System event',
    'replay.planNote': 'Replaying over the current Plan.',
    'colony.needsYou': 'needs you',
    'colony.noTasks': 'no tasks',
    'colony.zoomGroup': 'Zoom',
    'colony.openMember': 'Open @{name}',
    'colony.tally.threads': '{n} threads',
    'colony.tally.threads.one': '{n} thread',
    'colony.tally.working': '{n} working',
    'colony.tally.waiting': '{n} waiting',
    'colony.tally.done': '{n} done',
    'colony.tally.done.one': '{n} done',
    'colony.legend.swatchWorking': 'Working',
    'colony.legend.swatchWaiting': 'Waiting',
    'colony.legend.swatchDone': 'Done',
    'mentions.hiddenAll': 'All Mentions are hidden by Hide inactive.',
    'mentions.showInactive': 'Show inactive',
  },
  'pt-BR': {
    'graph.posts': '{n} posts',
    'graph.posts.one': '{n} post',
    'graph.inMinutes': 'em {minutes} min',
    'colony.mapLabel': 'Mapa do formigueiro',
    'colony.hubDone': '{done}/{total} concluídas',
    'colony.other': 'Outros',
    'colony.state.working': 'Trabalhando',
    'colony.state.waiting': 'Aguardando',
    'colony.state.resting': 'Descansando',
    'colony.state.done': 'Concluído',
    'colony.zoomIn': 'Aumentar zoom',
    'colony.zoomOut': 'Diminuir zoom',
    'colony.fit': 'Ajustar',
    'colony.fitWhole': 'Ajustar a Colônia inteira',
    'colony.legend.done': 'Tarefas concluídas',
    'colony.legend.beam': 'Mensagem recém-enviada',
    'colony.legend.waiting': 'Aguardando',
    'colony.cardProgress': '{done} de {n} concluídas',
    'colony.cardProgress.one': '{done} de {n} concluída',
    'colony.closeCard': 'Fechar detalhes',
    'colony.waitingOn': 'Aguardando {names}',
    'colony.noMembers': 'Nenhum Membro nesta célula.',
    'colony.noUpdate': 'Nenhuma atualização ainda',
    'graph.views': 'Visualizações do grafo',
    'graph.view.colony': 'Formigueiro',
    'graph.view.mentions': 'Menções',
    'mentions.graphLabel': 'Grafo de menções',
    'mentions.hideInactive': 'Ocultar inativos',
    'mentions.expandAll': 'Expandir @all',
    'mentions.loading': 'Carregando histórico completo do Board…',
    'mentions.partialCap': 'Exibindo histórico parcial: limite de páginas atingido.',
    'mentions.partialError': 'Exibindo histórico parcial: não foi possível carregar posts anteriores.',
    'mentions.loadMore': 'Carregar mais',
    'mentions.retry': 'Tentar novamente',
    'mentions.legend.direct': '@menção, espessura = quantidade',
    'mentions.legend.broadcast': 'via @all',
    'mentions.legend.unmentioned': 'postou sem menção',
    'mentions.legend.allPosts': 'posts para todos',
    'mentions.alt.edgeDirect': '@{from} para @{to}: {n} diretas',
    'mentions.alt.edgeDirect.one': '@{from} para @{to}: {n} direta',
    'mentions.alt.edgeBroadcast': '@{from} para @{to}: {count} via @all',
    'mentions.alt.edgeMixed': '@{from} para @{to}: {count} ({direct} diretas, {broadcast} via @all)',
    'mentions.alt.broadcast': '@{author}: @all {n} posts para todos',
    'mentions.alt.broadcast.one': '@{author}: @all {n} post para todos',
    'mentions.alt.empty': 'Nenhuma menção ainda.',
    'replay.controls': 'Controles do replay',
    'replay.start': 'Início',
    'replay.back': 'Post anterior',
    'replay.play': 'Reproduzir',
    'replay.pause': 'Pausar',
    'replay.forward': 'Próximo post',
    'replay.position': '{k} de {n} · #{seq} às {time} (+{minutes} min)',
    'replay.positionEmpty': '0 de {n}',
    'replay.slider': 'Posição no histórico',
    'replay.live': 'Acompanhar',
    'replay.speed': 'Velocidade',
    'replay.speedOption': '{speed}×',
    'replay.pacing': 'Ritmo',
    'replay.pace.even': 'Ritmo uniforme',
    'replay.pace.real': 'Tempo real',
    'replay.offLoading': 'O replay fica desligado até o histórico completo do Board carregar.',
    'replay.offPartial': 'Replay desligado: só parte do histórico do Board está carregada.',
    'replay.offEmpty': 'Ainda não há posts para reproduzir.',
    'replay.openPost': 'Abrir o post #{seq} no Board',
    'graph.systemClose': 'Swarm encerrado pelo sistema',
    'graph.systemEvent': 'Evento do sistema',
    'replay.planNote': 'Replay sobre o Plano atual.',
    'colony.needsYou': 'precisa de você',
    'colony.noTasks': 'sem tarefas',
    'colony.zoomGroup': 'Zoom',
    'colony.openMember': 'Abrir @{name}',
    'colony.tally.threads': '{n} frentes',
    'colony.tally.threads.one': '{n} frente',
    'colony.tally.working': '{n} trabalhando',
    'colony.tally.waiting': '{n} aguardando',
    'colony.tally.done': '{n} concluídas',
    'colony.tally.done.one': '{n} concluída',
    'colony.legend.swatchWorking': 'Trabalhando',
    'colony.legend.swatchWaiting': 'Aguardando',
    'colony.legend.swatchDone': 'Concluído',
    'mentions.hiddenAll': 'Todas as menções estão ocultas por Ocultar inativos.',
    'mentions.showInactive': 'Mostrar inativos',
  },
})

function colonyResolveZoom(fitRadius, zmax, zoom) {
  const raw = Number.isFinite(Number(zoom)) ? Number(zoom) : 1
  const clamped = Math.max(1, Math.min(zmax, raw))
  const radius = clamped >= zmax ? COLONY_FIT_MAX : Math.min(COLONY_FIT_MAX, fitRadius * clamped)
  if (radius - fitRadius <= COLONY_FIT_SNAP_PX) {
    return { zoom: 1, R: fitRadius }
  }
  return { zoom: clamped, R: radius }
}

/**
 * Pure honeycomb layout for the Colony map: hub at `(0, 0)` and thread cells filling flat-topped
 * rings outward (6 in Ring 1, 12 in Ring 2, and Slot 18 `(0, 3)` for `Other`), spaced by
 * `G = R + gap / 2` in stage coordinates `[0, width] x [0, height]`.
 */
export function colonyLayout(threadIds, width, zoom = 1) {
  const safeWidth = Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : 380
  const input = Array.isArray(threadIds) ? threadIds : []
  const realIds = []
  let hasExplicitOther = false
  for (const raw of input) {
    if (raw === 'other') hasExplicitOther = true
    else if (typeof raw === 'string' && raw) realIds.push(raw)
  }

  const slotSpecs = []
  const slots = [...COLONY_RING1, ...COLONY_RING2, COLONY_SLOT18]
  if (realIds.length > 18) {
    for (let i = 0; i < 18; i += 1) {
      slotSpecs.push({ id: realIds[i], kind: 'thread', overflowIds: [] })
    }
    slotSpecs.push({ id: 'other', kind: 'other', overflowIds: realIds.slice(18) })
  } else {
    for (const id of realIds) slotSpecs.push({ id, kind: 'thread', overflowIds: [] })
    if (hasExplicitOther) slotSpecs.push({ id: 'other', kind: 'other', overflowIds: [] })
  }

  const unitX = (q) => 1.5 * q
  const unitY = (q, r) => COLONY_SQRT3 * (r + q / 2)
  const xs = [0]
  const ys = [0]
  for (let i = 0; i < slotSpecs.length; i += 1) {
    const [q, r] = slots[i]
    xs.push(unitX(q))
    ys.push(unitY(q, r))
  }

  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const spanX = maxX - minX + 2
  const spanY = maxY - minY + 2 * COLONY_K
  const fit = (safeWidth - 8) / spanX
  const gap = fit < 44 ? 3 : 7
  const fitRadius = Math.max(COLONY_FIT_MIN, Math.min(COLONY_FIT_MAX, fit - gap / 2))
  const zmax = COLONY_FIT_MAX / fitRadius
  const { zoom: clampedZoom, R } = colonyResolveZoom(fitRadius, zmax, zoom)
  const cellPitch = R + gap / 2
  const band = R >= 76 ? 'full' : R >= 40 ? 'mid' : 'tiny'
  const mapWidth = Math.max(safeWidth, Math.ceil(spanX * cellPitch + 8))
  const mapHeight = Math.ceil(spanY * cellPitch + 8)
  const fitHeight = Math.ceil(spanY * (fitRadius + gap / 2) + 8)
  const ox = mapWidth / 2 - ((maxX + minX) / 2) * cellPitch
  const oy = 4 + COLONY_K * R - minY * cellPitch

  const cells = slotSpecs.map((spec, index) => {
    const [q, r] = slots[index]
    const ring = index < 6 ? 1 : index < 18 ? 2 : 3
    const ux = unitX(q) || 0
    const uy = unitY(q, r) || 0
    return {
      id: spec.id,
      kind: spec.kind,
      index,
      ring,
      q,
      r,
      ux,
      uy,
      x: ox + ux * cellPitch,
      y: oy + uy * cellPitch,
      overflowIds: spec.overflowIds,
    }
  })

  return {
    fit,
    gap,
    fitRadius,
    zmax,
    zoom: clampedZoom,
    R,
    radius: R,
    G: cellPitch,
    band,
    spanX,
    spanY,
    ox,
    oy,
    width: mapWidth,
    height: mapHeight,
    fitHeight,
    viewBox: { x: 0, y: 0, width: mapWidth, height: mapHeight },
    hub: { id: 'hub', kind: 'hub', q: 0, r: 0, ux: 0, uy: 0, x: ox, y: oy, ring: 0 },
    cells,
  }
}

function colonyClipTitle(text, max) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…` : s
}

/**
 * Greedy word wrap on single spaces, at most two lines of `max` characters. A word that would push the
 * line past `max` opens the next line; a single word longer than `max` is clipped. When words are left
 * over, the second line's last character becomes `…`.
 */
function colonyWrapTitle(text, max) {
  const wrapped = []
  let line = ''
  for (const word of String(text ?? '').split(' ')) {
    const widened = line ? `${line} ${word}` : word
    const fits = !line || widened.length <= max
    if (!fits) wrapped.push(line)
    line = fits ? widened.trim() : word
  }
  if (line) wrapped.push(line)

  const leftOver = wrapped.length > 2
  const kept = wrapped.slice(0, 2).map((keptLine) => (keptLine.length > max ? colonyClipTitle(keptLine, max) : keptLine))
  const second = kept[1]
  if (leftOver && !second.endsWith('…')) {
    // A line that ends in a line break keeps it, as before: only a visible last character is replaced.
    const lastIsBreak = /[\n\r\u2028\u2029]$/.test(second)
    if (!lastIsBreak) kept[1] = `${second.slice(0, -1)}…`
  }
  return kept
}

function colonyNormalizeState(raw) {
  if (raw === 'waiting' || raw === 'needs_attention' || raw === 'review') return 'waiting'
  if (raw === 'working') return 'working'
  if (raw === 'done') return 'done'
  if (raw === 'retired') return 'retired'
  return 'resting'
}

/**
 * Pure per-cell layout for a Colony thread/Other/state cell at hex radius `R`.
 * Returns coordinates relative to the cell centre `(0, 0)`.
 */
export function colonyCellLayout(R, members, title = '', countText = '', options = {}) {
  const band = R >= 76 ? 'full' : R >= 40 ? 'mid' : 'tiny'
  const showNames = R >= 92
  const entryByName = new Map()
  const names = []
  for (const entry of Array.isArray(members) ? members : []) {
    const name = typeof entry === 'string' ? entry : String(entry?.name ?? '')
    const state = colonyNormalizeState(typeof entry === 'string' ? 'resting' : entry?.state)
    entryByName.set(name, { name, state, status: state })
    names.push(name)
  }
  const ranked = colonyRankMembers(names, entryByName).map((name) => entryByName.get(name))

  const done = Number(options?.done) || 0
  const total = Number(options?.total) || 0
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0
  const complete = total > 0 && done >= total
  const urgentState = ranked.some((m) => m.state === 'waiting')
    ? 'waiting'
    : ranked.some((m) => m.state === 'working')
      ? 'working'
      : ''
  const tint =
    band === 'tiny'
      ? urgentState === 'waiting'
        ? { kind: 'waiting', opacity: 0.34 }
        : urgentState === 'working'
          ? { kind: 'working', opacity: 0.22 }
          : complete
            ? { kind: 'done', opacity: 0.26 }
            : null
      : !urgentState && complete
        ? { kind: 'done', opacity: 0.09 }
        : null
  const progress = {
    ratio,
    show: (ratio > 0 && ratio < 1) || (ratio >= 1 && band !== 'tiny'),
    radius: R - 2,
    strokeWidth: 2.5,
  }

  if (band === 'tiny') {
    const pick =
      R >= 18
        ? (ranked.find((m) => m.state === 'waiting') ?? ranked.find((m) => m.state === 'working') ?? null)
        : null
    const ants = pick
      ? [{ name: pick.name, state: pick.state, dx: 0, dy: 0, size: 'colony', width: 22, height: 18, pad: COLONY_PAD.colony }]
      : []
    const hidden = ranked
      .filter((m) => !pick || m.name !== pick.name)
      .map((m) => ({ name: m.name, state: m.state, dx: 0, dy: 0, cell: true, pad: R * 0.5 }))
    return {
      band,
      R,
      showNames: false,
      perRow: 1,
      slotSpacing: 0,
      rowGap: 0,
      ants,
      hidden,
      plusN: null,
      titleLines: [],
      count: null,
      urgentState,
      tint,
      progress,
    }
  }

  if (band === 'mid') {
    const ty = -COLONY_K * R + 15
    const clipped = colonyClipTitle(title, Math.floor((R + 8) / 6.2))
    const titleLines = clipped ? [{ text: clipped, dx: 0, dy: ty, fontSize: 10 }] : []
    const count = { text: String(countText ?? ''), dx: 0, dy: ty + 12, fontSize: 10 }
    const show = ranked.length > 3 ? ranked.slice(0, 2) : ranked
    const rest = ranked.slice(show.length)
    const more = rest.length > 0 ? 1 : 0
    const by = 0.34 * R
    const ants = show.map((m, j) => ({
      name: m.name,
      state: m.state,
      dx: (j - (show.length - 1 + more) / 2) * 24,
      dy: by,
      size: 'colony',
      width: 22,
      height: 18,
      pad: COLONY_PAD.colony,
    }))
    const plusN =
      rest.length > 0 ? { count: rest.length, text: `+${rest.length}`, dx: 24, dy: by, textY: by + 4, fontSize: 10 } : null
    const hidden = rest.map((m) => ({ name: m.name, state: m.state, dx: 24, dy: by, cell: false, pad: COLONY_PAD.colony }))
    return {
      band,
      R,
      showNames: false,
      perRow: 3,
      slotSpacing: 24,
      rowGap: 0,
      ants,
      hidden,
      plusN,
      titleLines,
      count,
      urgentState,
      tint,
      progress,
    }
  }

  // Full band. Heights are relative to the cell centre, down is positive.
  const titleText = colonyWrapTitle(title, R >= 92 ? 15 : 12)
  const linePitch = 14
  const titleTop = -COLONY_K * R + (titleText.length === 2 ? 20 : 26)
  const titleLines = titleText.map((text, lineIndex) => ({ text, dx: 0, dy: titleTop + lineIndex * linePitch, fontSize: 12 }))
  const countLine = titleTop + titleText.length * linePitch
  const count = { text: String(countText ?? ''), dx: 0, dy: countLine, fontSize: 11 }

  // Ant slots: two rows at most; a full cell trades its last slot for the `+N` badge.
  const antsPerRow = Math.min(3, Math.max(2, Math.floor((1.6 * R) / 50)))
  const capacity = 2 * antsPerRow
  const overflowing = ranked.length > capacity
  const shown = overflowing ? ranked.slice(0, capacity - 1) : ranked
  const unseen = overflowing ? ranked.slice(capacity - 1) : []
  const slotSpacing = Math.min(58, (1.66 * R) / antsPerRow)
  const rowPitch = showNames ? 54 : 40
  const rowCount = shown.length > antsPerRow ? 2 : 1

  // The block of rows is centred between the count line and the cell's lower edge, then lifted for names.
  const upperBound = countLine + 8
  const lowerBound = COLONY_K * R - (showNames ? 16 : 6)
  const blockHeight = (rowCount - 1) * rowPitch
  const blockTop = (upperBound + lowerBound) / 2 - blockHeight / 2 - (showNames ? 6 : 0)

  const ants = []
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const rowMembers = shown.slice(rowIndex * antsPerRow, (rowIndex + 1) * antsPerRow)
    const centreSlot = (rowMembers.length - 1) / 2
    for (let slot = 0; slot < rowMembers.length; slot += 1) {
      const member = rowMembers[slot]
      ants.push({
        name: member.name,
        state: member.state,
        dx: (slot - centreSlot) * slotSpacing,
        dy: blockTop + rowIndex * rowPitch,
        size: 'colonyLarge',
        width: 44,
        height: 36,
        pad: COLONY_PAD.colonyLarge,
      })
    }
  }

  // `+N` sits on the last row, half a slot right of its last ant, plus 4 px.
  const lastRowSize = shown.length - (rowCount - 1) * antsPerRow
  const badgeX = (lastRowSize / 2) * slotSpacing + 4
  const badgeY = blockTop + blockHeight
  const plusN = overflowing
    ? { count: unseen.length, text: `+${unseen.length}`, dx: badgeX, dy: badgeY, textY: badgeY + 4, fontSize: 11 }
    : null
  const hidden = unseen.map((member) => ({ name: member.name, state: member.state, dx: badgeX, dy: badgeY, cell: false, pad: COLONY_PAD.colony }))
  return {
    band,
    R,
    showNames,
    perRow: antsPerRow,
    slotSpacing,
    rowGap: rowPitch,
    ants,
    hidden,
    plusN,
    titleLines,
    count,
    urgentState,
    tint,
    progress,
  }
}

/**
 * Pure layout for the Lead's hub cell at hex radius `R`.
 * Returns coordinates relative to the hub centre `(0, 0)`.
 */
export function colonyHubLayout(R, options = {}) {
  const band = R >= 76 ? 'full' : R >= 40 ? 'mid' : 'tiny'
  const done = Number(options?.done) || 0
  const total = Number(options?.total) || 0
  const needsAttention = Boolean(options?.needsAttention)
  const leadLabel = options?.leadLabel ?? 'Coordinator'
  const needsText = options?.needsText ?? 'needs you'
  const fullProgressText = options?.fullProgressText ?? `${done} of ${total} done`
  const size = band === 'full' ? 'colonyQueen' : band === 'mid' ? 'colonyLarge' : R >= 26 ? 'colonyLarge' : 'colony'
  const spec = ANT_SIZES[size]
  const dy = band === 'full' ? -0.12 * R : band === 'mid' ? -6 : 0
  const queen = { dx: 0, dy, size, width: spec.width, height: spec.height, pad: COLONY_PAD[size] }

  const textLines =
    band === 'full'
      ? [
          { kind: 'title', text: leadLabel, dx: 0, dy: 0.44 * R, fontSize: 12, bold: true, warn: false },
          {
            kind: needsAttention ? 'needs' : 'count',
            text: needsAttention ? needsText : fullProgressText,
            dx: 0,
            dy: 0.44 * R + 15,
            fontSize: 11,
            bold: false,
            warn: needsAttention,
          },
        ]
      : band === 'mid'
        ? [
            {
              kind: needsAttention ? 'needs' : 'count',
              text: needsAttention ? needsText : `${done}/${total}`,
              dx: 0,
              dy: 0.62 * R,
              fontSize: 10,
              bold: false,
              warn: needsAttention,
            },
          ]
        : []

  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0
  const progress = {
    ratio,
    show: (ratio > 0 && ratio < 1) || (ratio >= 1 && band !== 'tiny'),
    radius: R - 2,
    strokeWidth: 2.5,
  }
  return { band, R, queen, textLines, mutedBorder: band === 'tiny', progress }
}

function colonyHexVertices(R) {
  const vertices = []
  for (let k = 0; k < 6; k += 1) {
    const angle = (Math.PI / 3) * k
    vertices.push([R * Math.cos(angle), R * Math.sin(angle)])
  }
  return vertices
}

function colonyHexPoints(R) {
  return colonyHexVertices(R)
    .map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`)
    .join(' ')
}

/** Clockwise hex path starting at top-left vertex (v4 -> v5 -> v0 -> v1 -> v2 -> v3 -> v4). */
function colonyProgressPath(R) {
  const v = colonyHexVertices(R)
  const order = [4, 5, 0, 1, 2, 3, 4]
  return order.map((idx, step) => `${step === 0 ? 'M' : 'L'}${v[idx][0].toFixed(2)} ${v[idx][1].toFixed(2)}`).join(' ')
}

/** Unit direction from one point to another, with the distance between them (a zero distance counts as 1). */
function colonyUnit(fromX, fromY, toX, toY) {
  const length = Math.hypot(toX - fromX, toY - fromY) || 1
  return { x: (toX - fromX) / length, y: (toY - fromY) / length, length }
}

/** Evaluator for a quadratic Bezier curve from `(x0, y0)` through `(cx, cy)` to `(x1, y1)`. */
function quadBezier(x0, y0, cx, cy, x1, y1) {
  return (u) => {
    const inv = 1 - u
    return [inv * inv * x0 + 2 * inv * u * cx + u * u * x1, inv * inv * y0 + 2 * inv * u * cy + u * u * y1]
  }
}

/** One coordinate pair with one decimal, the two numbers joined by `separator`. */
function colonyPoint(x, y, separator = ' ') {
  return [x.toFixed(1), y.toFixed(1)].join(separator)
}

/** Filled arrowhead: tip on the target, base centred 10 px behind it, base corners 3.8 px off the axis. */
function colonyArrowPath(fromX, fromY, tipX, tipY) {
  const heading = colonyUnit(fromX, fromY, tipX, tipY)
  const normal = { x: -heading.y, y: heading.x }
  const base = { x: tipX - heading.x * 10, y: tipY - heading.y * 10 }
  const halfWidth = 3.8
  const corner = (sideSign) => colonyPoint(base.x + sideSign * normal.x * halfWidth, base.y + sideSign * normal.y * halfWidth)
  return ['M', colonyPoint(tipX, tipY), 'L', corner(1), 'L', corner(-1), 'Z'].join('')
}

/**
 * A quadratic link between two anchors' clearance circles, bowed sideways, or null when the anchors are
 * too close or this kind already joins the same rounded pair of centres in `drawn`.
 */
function colonyLinkGeometry(source, target, kind, drawn) {
  const heading = colonyUnit(source.x, source.y, target.x, target.y)
  if (heading.length < source.pad + target.pad + 6) return null

  const roundedCentre = (anchor) => [anchor.x.toFixed(0), anchor.y.toFixed(0)].join(',')
  const pairKey = [kind, roundedCentre(source), roundedCentre(target)].join('|')
  if (drawn.has(pairKey)) return null
  drawn.add(pairKey)

  const normal = { x: -heading.y, y: heading.x }
  const start = { x: source.x + heading.x * source.pad, y: source.y + heading.y * source.pad }
  const end = { x: target.x - heading.x * target.pad, y: target.y - heading.y * target.pad }
  const free = heading.length - source.pad - target.pad
  const sag = Math.min(26, 0.2 * free)
  const control = { x: (start.x + end.x) / 2 + normal.x * sag, y: (start.y + end.y) / 2 + normal.y * sag }

  // A long waiting link stops short of its end so the arrowhead does not cover the line.
  const short = free < 30
  const stopBack = kind === 'wait' && !short ? 9 : 0
  const approach = colonyUnit(control.x, control.y, end.x, end.y)
  const stop = { x: end.x - approach.x * stopBack, y: end.y - approach.y * stopBack }

  const pointAt = quadBezier(start.x, start.y, control.x, control.y, stop.x, stop.y)
  const path = ['M', colonyPoint(start.x, start.y), ' Q', colonyPoint(control.x, control.y), ' ', colonyPoint(stop.x, stop.y)].join('')
  return {
    d: path,
    short,
    arrowD: kind === 'wait' && short ? colonyArrowPath(source.x, source.y, end.x, end.y) : null,
    fromStr: colonyPoint(source.x, source.y, ','),
    toStr: colonyPoint(target.x, target.y, ','),
    mid: pointAt(0.5),
    pointAt,
  }
}

function colonyStateBucket(row) {
  const state = colonyNormalizeState(row?.status)
  return state === 'retired' ? 'resting' : state
}

/**
 * Stable sort of cell Member names for crowded slots: waiting (`needs_attention`, `review`) first,
 * then `working`, then all other states. Never mutates `names`.
 */
export function colonyRankMembers(names, overviewByName) {
  if (!Array.isArray(names)) return []
  const rowOf = (name) =>
    typeof overviewByName?.get === 'function'
      ? overviewByName.get(name)
      : overviewByName && typeof overviewByName === 'object'
        ? overviewByName[name]
        : undefined
  const tier = (name) => {
    const bucket = colonyStateBucket(rowOf(name))
    return bucket === 'waiting' ? 0 : bucket === 'working' ? 1 : 2
  }
  return names
    .map((name, index) => ({ name, index, rank: tier(name) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((item) => item.name)
}

function colonyTaskFor(cellTasks, allTasks, name) {
  const owned = (cellTasks ?? []).filter((task) => task.owner === name)
  const fallback = owned.length ? owned : (allTasks ?? []).filter((task) => task.owner === name)
  const chosen = fallback.find((task) => task.status !== 'done') ?? fallback[0]
  if (!chosen || chosen.title === `@${name}`) return ''
  return chosen.title
}

function colonyMemberStateText(memberRec, row, isQueen, leadNeedsAttention, t) {
  if (isKilledMember(memberRec, row)) return t('members.retired')
  if (!row?.replay_state && isQueen && leadNeedsAttention) return t('colony.needsYou')
  return resolveMemberState(memberRec, row, t, { fallbackCode: 'idle', waitingKey: 'colony.waitingOn' }).text
}

function colonyElapsedMinutes(detail, messages, useFirstPost = false) {
  const firstAt = messages[0]?.created_at
  const startAt = useFirstPost && typeof firstAt === 'number' ? firstAt : (detail.swarm?.created_at ?? firstAt)
  const endAt = messages.at(-1)?.created_at ?? detail.swarm?.closed_at ?? detail.swarm?.updated_at ?? startAt
  if (typeof startAt !== 'number' || typeof endAt !== 'number') return 0
  return Math.max(0, Math.round((endAt - startAt) / 60))
}

function colonyBuildModel(detail, t) {
  const overviewRows = shownOverviewRows(detail)
  const baseRoster = detail.members?.length ? detail.members : overviewRows
  const memberByName = new Map()
  for (const entry of baseRoster) {
    if (entry?.name && !memberByName.has(entry.name)) memberByName.set(entry.name, entry)
  }
  for (const row of overviewRows) {
    if (row?.name && !memberByName.has(row.name)) memberByName.set(row.name, row)
  }
  const roster = [...memberByName.values()]
  const overviewByName = new Map(overviewRows.map((row) => [row.name, row]))
  const model = planModel(detail.plan, detail.overview?.members ?? [], roster, detail.swarm?.goal ?? '')

  const isLead = (entry) => entry.name === LEAD_NAME || entry.role === 'coordinator'
  const leadMembers = roster.filter(isLead)
  const workers = roster.filter((entry) => !isLead(entry))

  const hubData = {
    id: 'hub',
    kind: 'hub',
    title: t('role.coordinator'),
    goal: model.goal.title,
    done: model.totals.done,
    total: model.totals.total,
    members: leadMembers.map((entry) => entry.name),
    tasks: model.tasks,
  }

  if (model.threads.length === 0) {
    const byState = Object.fromEntries(COLONY_STATE_IDS.map((id) => [id, []]))
    for (const worker of workers) {
      byState[colonyStateBucket(overviewByName.get(worker.name))].push(worker.name)
    }
    const threadIds = [...COLONY_STATE_IDS]
    const cellData = new Map()
    cellData.set('hub', hubData)
    for (const stateId of COLONY_STATE_IDS) {
      const names = byState[stateId]
      const total = names.length
      const done = stateId === 'done' ? total : 0
      cellData.set(stateId, {
        id: stateId,
        kind: 'state',
        title: labelOf(t, 'colony.state', stateId),
        goal: '',
        done,
        total,
        members: names,
        tasks: model.tasks.filter((task) => task.owner && names.includes(task.owner)),
      })
    }
    return { model, roster, memberByName, overviewByName, threadIds, cellData }
  }

  const visibleThreads = model.threads.slice(0, 18)
  const overflowThreads = model.threads.slice(18)
  const visibleIds = new Set(visibleThreads.map((thread) => thread.id))
  const membersByCell = new Map(visibleThreads.map((thread) => [thread.id, []]))
  const otherMembers = []

  for (const worker of workers) {
    const assigned = model.threadOf(worker.name)
    if (assigned && visibleIds.has(assigned.id)) membersByCell.get(assigned.id).push(worker.name)
    else otherMembers.push(worker.name)
  }

  const needsOther = overflowThreads.length > 0 || otherMembers.length > 0
  const threadIds = model.threads.map((thread) => thread.id)
  if (model.threads.length <= 18 && needsOther) threadIds.push('other')

  const cellData = new Map()
  cellData.set('hub', hubData)
  for (const thread of visibleThreads) {
    cellData.set(thread.id, {
      id: thread.id,
      kind: 'thread',
      title: thread.title || t('overview.untitledThread', { n: thread.index + 1 }),
      goal: thread.goal,
      done: thread.done,
      total: thread.total,
      members: membersByCell.get(thread.id) ?? [],
      tasks: thread.tasks,
    })
  }
  if (needsOther) {
    const overflowTasks = overflowThreads.flatMap((thread) => thread.tasks)
    const threadlessTasks = model.tasks.filter((task) => task.threadId === null)
    const otherTasks = [...overflowTasks, ...threadlessTasks]
    cellData.set('other', {
      id: 'other',
      kind: 'other',
      title: t('colony.other'),
      goal: '',
      done: otherTasks.filter((task) => task.status === 'done').length,
      total: otherTasks.length,
      members: otherMembers,
      tasks: otherTasks,
    })
  }

  return { model, roster, memberByName, overviewByName, threadIds, cellData }
}

function colonyBeamList(messages, roster, positions, beamFrom) {
  if (!(beamFrom > 0)) return []
  const nameByLower = new Map()
  for (const name of positions.keys()) nameByLower.set(name.toLowerCase(), name)
  const drawn = new Set()
  const beams = []
  for (const msg of messages) {
    if (!(msg.seq >= beamFrom)) continue
    const author = nameByLower.get(String(msg.author ?? '').toLowerCase())
    if (!author) continue
    const from = positions.get(author)
    const seen = new Set()
    const pushTarget = (target) => {
      if (!target || target === author || seen.has(target) || !positions.has(target)) return
      seen.add(target)
      const geo = colonyLinkGeometry(from, positions.get(target), 'beam', drawn)
      if (!geo) return
      beams.push({ key: `${author}->${target}`, seq: msg.seq, ...geo })
    }
    for (const recipient of postRecipients(msg)) {
      if (recipient === 'all') {
        for (const entry of roster) {
          if (entry.killed_at != null || entry.run_state === 'killed') continue
          pushTarget(entry.name)
        }
      } else {
        pushTarget(nameByLower.get(recipient))
      }
    }
  }
  return beams
}

function CurveTravelDot({ pointAt, mid, travelKey, seq, shouldAnimate, fill, dataAttr }) {
  const ref = useRef(null)
  const center = mid ?? pointAt(0.5)
  useEffect(() => {
    const dot = ref.current
    if (!shouldAnimate || reducedMotion() || typeof dot?.animate !== 'function') return undefined
    const [mx, my] = center
    const frames = []
    const steps = 8
    for (let i = 0; i <= steps; i += 1) {
      const [px, py] = pointAt(i / steps)
      frames.push({ transform: `translate(${(px - mx).toFixed(2)}px, ${(py - my).toFixed(2)}px)` })
    }
    const animation = dot.animate(frames, { duration: REPLAY_TRAVEL_MS, iterations: 1, easing: 'ease-in-out' })
    return () => animation.cancel()
  }, [shouldAnimate, seq, travelKey])
  return h('circle', {
    ref,
    cx: center[0].toFixed(2),
    cy: center[1].toFixed(2),
    r: 3.5,
    fill,
    [dataAttr]: travelKey,
    pointerEvents: 'none',
  })
}

const GRAPH_ICONS = {
  in: [['path', { d: 'M8 3.5v9M3.5 8h9', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }]],
  out: [['path', { d: 'M3.5 8h9', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }]],
  start: [
    ['path', { d: 'M4 3.5v9', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }],
    ['polygon', { points: '12.5,3.5 6.5,8 12.5,12.5', fill: 'currentColor' }],
  ],
  back: [
    [
      'path',
      { d: 'M10.5 3.5L5.5 8l5 4.5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  ],
  forward: [
    [
      'path',
      { d: 'M5.5 3.5L10.5 8l-5 4.5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  ],
  pause: [['path', { d: 'M5.5 3.5v9M10.5 3.5v9', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }]],
  play: [['polygon', { points: '5,3.5 12.5,8 5,12.5', fill: 'currentColor' }]],
}

function GraphIcon({ kind }) {
  const shapes = GRAPH_ICONS[kind] ?? GRAPH_ICONS.play
  return h(
    'svg',
    { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    ...shapes.map(([tag, props], index) => h(tag, { key: index, ...props })),
  )
}

function graphLegendArrow(stroke, strokeWidth, dash) {
  return h(
    'svg',
    { width: 20, height: 10, viewBox: '0 0 20 10', fill: 'none', 'aria-hidden': 'true' },
    h('line', {
      x1: 1,
      y1: 5,
      x2: 13,
      y2: 5,
      stroke,
      strokeWidth,
      ...(dash ? { strokeDasharray: dash } : { strokeLinecap: 'round' }),
    }),
    h('polygon', { points: '13,2 19,5 13,8', fill: stroke }),
  )
}

function ColonyLegend({ tiny = false, t }) {
  const swatch = (kind, fill, fillOpacity, key) =>
    h(
      'span',
      { key: kind, style: S.graphInlineItem, 'data-colony-legend-swatch': kind },
      h(
        'svg',
        { width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { width: 10, height: 10, rx: 3, fill, fillOpacity }),
      ),
      t(key),
    )
  return h(
    'div',
    { style: S.graphLegend, 'data-colony-legend': '' },
    h(
      'span',
      { style: S.graphInlineItem },
      h(
        'svg',
        { width: 18, height: 10, viewBox: '0 0 18 10', fill: 'none', 'aria-hidden': 'true' },
        h('line', { x1: 1, y1: 5, x2: 17, y2: 5, stroke: 'var(--ui-success)', strokeWidth: 2.2, strokeLinecap: 'round' }),
      ),
      t('colony.legend.done'),
    ),
    ' ',
    h(
      'span',
      { style: S.graphInlineItem },
      h(
        'svg',
        { width: 18, height: 10, viewBox: '0 0 18 10', fill: 'none', 'aria-hidden': 'true' },
        h('line', { x1: 1, y1: 5, x2: 17, y2: 5, stroke: 'var(--ui-accent)', strokeWidth: 2, strokeLinecap: 'round' }),
        h('circle', { cx: 9, cy: 5, r: 2.75, fill: 'var(--ui-accent)' }),
      ),
      t('colony.legend.beam'),
    ),
    ' ',
    h('span', { style: S.graphInlineItem }, graphLegendArrow(ATTENTION, 1.8, '3 2.5'), t('colony.legend.waiting')),
    ...(tiny
      ? [
          ' ',
          swatch('working', 'var(--ui-accent)', 0.4, 'colony.legend.swatchWorking'),
          ' ',
          swatch('waiting', ATTENTION, 0.55, 'colony.legend.swatchWaiting'),
          ' ',
          swatch('done', 'var(--ui-success)', 0.45, 'colony.legend.swatchDone'),
        ]
      : []),
  )
}

function ColonyCard({
  cell,
  memberByName,
  overviewByName,
  allTasks,
  messages,
  isHistorical = false,
  closed = false,
  onOpenMember,
  onClose,
  t,
}) {
  return h(
    'section',
    { style: S.colonyCard, 'data-colony-card': cell.id },
    h(
      'div',
      { style: S.colonyCardHead },
      h('div', { style: S.colonyCardTitle }, cell.title),
      ' ',
      h('span', { style: S.colonyCardMeta }, t('colony.cardProgress', { done: cell.done, n: cell.total })),
      ' ',
      h(
        'button',
        {
          type: 'button',
          'aria-label': t('colony.closeCard'),
          title: t('colony.closeCard'),
          style: S.colonyCloseBtn,
          onClick: onClose,
        },
        '✕',
      ),
    ),
    ' ',
    cell.goal ? h('div', { style: S.colonyCardGoal }, cell.goal) : null,
    ' ',
    cell.members.length
      ? h(
          'div',
          { style: S.colonyCardRows },
          ...cell.members.map((name) => {
            const memberRec = memberByName.get(name)
            const row = overviewByName.get(name)
            const taskTitle = colonyTaskFor(cell.tasks, allTasks, name)
            const waitingOn = Array.isArray(row?.waiting_on) ? row.waiting_on : []
            const waitingText = waitingOn.length
              ? t('colony.waitingOn', { names: waitingOn.map((target) => `@${target}`).join(', ') })
              : ''
            const historical = isHistorical || Boolean(row?.replay_state)
            const previewInfo = waitingText || historical ? null : resolvePreview(row, messages)
            const hasPost = hasAuthoredPost(row)
            const nowText = waitingText || (historical ? (row?.last_post_preview ?? '') : (previewInfo?.text ?? ''))
            const showNoUpdate = Boolean(row) && !waitingText && !hasPost
            const lineText = nowText || (showNoUpdate ? t('colony.noUpdate') : '')
            const lineTitle = waitingText ? waitingText : nowText ? (historical ? nowText : (previewInfo?.raw ?? '')) : undefined
            const view = resolveMemberState(memberRec, row, t, {
              closed,
              fallbackCode: 'idle',
              waitingKey: null,
              keepLegacyRetiredWord: true,
            })
            const statusWord = view.text
            const statusWrap = view.reportedDoneOpen || view.parkedAfterRun
            return h(
              'button',
              {
                key: name,
                type: 'button',
                'data-colony-card-row': name,
                title: t('colony.openMember', { name }),
                style: S.colonyCardRow,
                onClick: () => onOpenMember(name),
              },
              h(Ant, { name, pose: view.pose, markTone: view.markTone, size: 'colonyLarge' }),
              ' ',
              h(
                'span',
                { style: S.colonyCardRowMain },
                h(
                  'span',
                  { style: S.colonyCardRowTop },
                  h('span', { style: S.colonyCardRowHandle }, `@${name}`),
                  taskTitle ? ' ' : null,
                  taskTitle ? h('span', { style: S.colonyCardRowTask, title: taskTitle }, taskTitle) : null,
                ),
                lineText ? ' ' : null,
                lineText
                  ? h(
                      'span',
                      {
                        style: S.colonyCardRowNow,
                        ...(lineTitle ? { title: lineTitle } : {}),
                        ...(showNoUpdate ? { 'data-colony-no-update': '' } : {}),
                      },
                      lineText,
                    )
                  : null,
              ),
              ' ',
              h('span', { style: S.colonyCardRowStatus(view.code, view.verifiedDone, statusWrap) }, statusWord),
            )
          }),
        )
      : h('div', { style: S.colonyCardEmpty }, t('colony.noMembers')),
  )
}

const MENTIONS_NODE_H = 30
const MENTIONS_PAD_X = 12
const MENTIONS_PAD_TOP = 24
const MENTIONS_PAD_BOTTOM = 24
const MENTIONS_GAP_X = 18
const MENTIONS_GAP_Y = 18
const MENTIONS_ROW_STEP = 48
const MENTIONS_BADGE_H = 18
const MENTIONS_PAIR_LANE = 4
const MENTIONS_DOT_RADIUS = 3.5
const MENTIONS_ARROW_SCALE = 8 / 9
const MENTIONS_ARROW_VERTICES = [
  [(0 - 7.5) * MENTIONS_ARROW_SCALE, (1 - 4.5) * MENTIONS_ARROW_SCALE],
  [(8.5 - 7.5) * MENTIONS_ARROW_SCALE, (4.5 - 4.5) * MENTIONS_ARROW_SCALE],
  [(0 - 7.5) * MENTIONS_ARROW_SCALE, (8 - 4.5) * MENTIONS_ARROW_SCALE],
]
const MENTIONS_COUNT_US = [0.5, 0.38, 0.62, 0.28, 0.72, 0.22, 0.78]
const MENTIONS_RING_OFFSETS = [11, -11, 17, -17]

function mentionsBadgeRect(node, layout, count = 1) {
  const width = Math.max(45, 38 + String(count ?? 1).length * 7)
  const height = MENTIONS_BADGE_H
  if (layout.mode === 'rows') {
    const left = Math.max(0, Math.min(layout.width - width, node.x + node.w - width))
    const top = Math.max(0, node.y - (height - 4))
    return { left, top, width, height }
  }
  const cx = layout.width / 2
  const cy =
    layout.nodes.length > 0
      ? (Math.min(...layout.nodes.map((n) => n.y)) + Math.max(...layout.nodes.map((n) => n.y + n.h))) / 2
      : layout.height / 2
  const dx = node.x + node.w / 2 - cx
  const dy = node.y + node.h / 2 - cy
  const top = Math.max(0, Math.min(layout.height - height, Math.round(dy > 2 ? node.y + node.h - 4 : node.y - (height - 4))))
  let rawLeft
  if (Math.abs(dx) < 4) rawLeft = node.x + (node.w - width) / 2
  else if (dx < 0) rawLeft = node.x - MENTIONS_PAD_X
  else rawLeft = node.x + node.w - width + MENTIONS_PAD_X
  const left = Math.max(0, Math.min(layout.width - width, Math.round(rawLeft)))
  return { left, top, width, height }
}

const mentionsIsLead = (entry) => entry?.name === LEAD_NAME || entry?.role === 'coordinator'

const mentionsCompareEnlist = (a, b) => {
  const ta = isNum(a?.created_at) ? a.created_at : Infinity
  const tb = isNum(b?.created_at) ? b.created_at : Infinity
  if (ta !== tb) return ta - tb
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/** Direct `@mention` targets and `@all` broadcast targets of `post` within `rosterByLower`. */
function postRoutedTargets(post, author, rosterByLower) {
  const direct = new Set()
  const broadcast = new Set()
  for (const raw of Array.isArray(post?.mentions) ? post.mentions : []) {
    const targetRec = rosterByLower.get(String(raw ?? '').trim().toLowerCase())
    if (!targetRec || targetRec.name === author) continue
    direct.add(targetRec.name)
  }
  if (post?.mention_all) {
    const hasPostTime = isNum(post.created_at)
    for (const memberRec of rosterByLower.values()) {
      const to = memberRec.name
      if (to === author || direct.has(to)) continue
      if (hasPostTime && isNum(memberRec.created_at) && memberRec.created_at > post.created_at) continue
      const killedAtPost =
        memberRec.killed_at != null
          ? !hasPostTime || !(isNum(memberRec.killed_at) && memberRec.killed_at > post.created_at)
          : memberRec.run_state === 'killed'
      if (killedAtPost) continue
      broadcast.add(to)
    }
  }
  return { direct, broadcast }
}

/**
 * Pure incremental fold of stored Board routing (`mentions`, `mention_all`) into directional pair
 * counts, per-author broadcasts, unmentioned post counts and first-post order. Never mutates inputs
 * or reads `post.text`; keys are sorted so delta and full folds serialize identically.
 */
export function mentionsFold(prev, posts, roster) {
  const rosterByLower = new Map()
  for (const entry of Array.isArray(roster) ? roster : []) {
    if (typeof entry?.name !== 'string' || !entry.name) continue
    const lower = entry.name.toLowerCase()
    if (!rosterByLower.has(lower)) rosterByLower.set(lower, entry)
  }

  let seq = Number.isFinite(prev?.seq) ? prev.seq : 0
  const pairsMap = new Map()
  for (const [key, pair] of Object.entries(prev?.pairs ?? {})) {
    pairsMap.set(key, { from: pair.from, to: pair.to, direct: pair.direct, broadcast: pair.broadcast })
  }
  const broadcastsMap = new Map(Object.entries(prev?.broadcasts ?? {}))
  const unmentionedMap = new Map(Object.entries(prev?.unmentioned ?? {}))
  const firstPostOrder = Array.isArray(prev?.firstPostOrder) ? [...prev.firstPostOrder] : []
  const seenAuthors = new Set(firstPostOrder)

  const incoming = (Array.isArray(posts) ? posts : [])
    .filter((post) => post && isNum(post.seq) && post.seq > seq)
    .sort((a, b) => a.seq - b.seq)

  const getPair = (from, to) => {
    const key = `${from}->${to}`
    let pair = pairsMap.get(key)
    if (!pair) {
      pair = { from, to, direct: 0, broadcast: 0 }
      pairsMap.set(key, pair)
    }
    return pair
  }

  for (const post of incoming) {
    if (post.seq <= seq) continue
    seq = post.seq
    const authorRec = rosterByLower.get(String(post.author ?? '').trim().toLowerCase())
    if (!authorRec) continue
    const author = authorRec.name
    if (!seenAuthors.has(author)) {
      seenAuthors.add(author)
      firstPostOrder.push(author)
    }

    const { direct, broadcast } = postRoutedTargets(post, author, rosterByLower)
    for (const to of direct) getPair(author, to).direct += 1
    if (post.mention_all) {
      broadcastsMap.set(author, (broadcastsMap.get(author) ?? 0) + 1)
      for (const to of broadcast) getPair(author, to).broadcast += 1
    } else if (direct.size === 0) {
      unmentionedMap.set(author, (unmentionedMap.get(author) ?? 0) + 1)
    }
  }

  const pairs = {}
  for (const key of [...pairsMap.keys()].sort()) pairs[key] = pairsMap.get(key)
  const broadcasts = {}
  for (const key of [...broadcastsMap.keys()].sort()) broadcasts[key] = broadcastsMap.get(key)
  const unmentioned = {}
  for (const key of [...unmentionedMap.keys()].sort()) unmentioned[key] = unmentionedMap.get(key)

  return { seq, pairs, broadcasts, unmentioned, firstPostOrder }
}

/**
 * Filter folded Mentions traffic by visibility (`hideInactive`, `keepVisible`) and `@all` expansion.
 */
export function mentionsVisible(folded, roster, { hideInactive = false, expandAll = false, keepVisible } = {}) {
  const posted = new Set(Array.isArray(folded?.firstPostOrder) ? folded.firstPostOrder : [])
  const receivedDirect = new Set()
  for (const pair of Object.values(folded?.pairs ?? {})) {
    if ((pair?.direct ?? 0) > 0 && typeof pair?.to === 'string' && pair.to) {
      receivedDirect.add(pair.to)
    }
  }
  const keep = new Set()
  if (keepVisible) {
    for (const raw of keepVisible) {
      const lower = String(raw ?? '').trim().toLowerCase()
      if (lower) keep.add(lower)
    }
  }

  const entries = []
  const visibleNames = []
  const seen = new Set()
  for (const entry of Array.isArray(roster) ? roster : []) {
    if (typeof entry?.name !== 'string' || !entry.name || seen.has(entry.name)) continue
    seen.add(entry.name)
    entries.push(entry)
    const inactive = isKilledMember(entry) || (!posted.has(entry.name) && !receivedDirect.has(entry.name))
    if (hideInactive && inactive && !keep.has(entry.name.toLowerCase())) continue
    visibleNames.push(entry.name)
  }
  if (hideInactive && visibleNames.length === 0) {
    const lead =
      entries.find((entry) => !isKilledMember(entry) && entry.name === LEAD_NAME) ??
      entries.find((entry) => !isKilledMember(entry) && mentionsIsLead(entry)) ??
      entries.find((entry) => entry.name === LEAD_NAME) ??
      entries.find(mentionsIsLead)
    if (lead) visibleNames.push(lead.name)
  }

  const visibleSet = new Set(visibleNames)
  const edges = []
  for (const [key, pair] of Object.entries(folded?.pairs ?? {})) {
    if (!visibleSet.has(pair.from) || !visibleSet.has(pair.to)) continue
    const direct = pair.direct ?? 0
    const broadcast = pair.broadcast ?? 0
    const count = expandAll ? direct + broadcast : direct
    if (!(count > 0)) continue
    edges.push({
      key,
      from: pair.from,
      to: pair.to,
      direct,
      broadcast,
      count,
      dashed: Boolean(expandAll && direct === 0),
    })
  }

  return { visibleNames, edges }
}

/**
 * Sorted directed pair keys touched by `newPosts` for live Mentions edge pulses: direct `@mention`
 * pairs always, plus `@all` broadcast pairs only when `expandAll` is on.
 */
export function mentionsPulseKeys(newPosts, roster, { expandAll = false } = {}) {
  const folded = mentionsFold(null, newPosts, roster)
  const keys = []
  for (const [key, pair] of Object.entries(folded.pairs)) {
    const count = expandAll ? (pair.direct ?? 0) + (pair.broadcast ?? 0) : (pair.direct ?? 0)
    if (count > 0) keys.push(key)
  }
  return keys.sort()
}

/**
 * Canonical slot order for Mentions nodes: Lead first, authors in first-post order, silent Members
 * in enlist order then name. Once `prev` is non-empty, surviving slots keep their positions and
 * newly enlisted Members append at the end.
 */
export function mentionsSlots(prev, roster, firstPostOrder) {
  const byName = new Map()
  for (const entry of Array.isArray(roster) ? roster : []) {
    if (typeof entry?.name === 'string' && entry.name && !byName.has(entry.name)) byName.set(entry.name, entry)
  }
  const postIndex = new Map()
  for (const name of Array.isArray(firstPostOrder) ? firstPostOrder : []) {
    if (!postIndex.has(name)) postIndex.set(name, postIndex.size)
  }

  const orderFresh = (entries, leadsFirst) => {
    const leads = leadsFirst
      ? entries
          .filter(mentionsIsLead)
          .sort((a, b) => Number(b.name === LEAD_NAME) - Number(a.name === LEAD_NAME) || mentionsCompareEnlist(a, b))
      : []
    const leadSet = new Set(leads.map((e) => e.name))
    const rest = entries.filter((e) => !leadSet.has(e.name))
    const authors = rest.filter((e) => postIndex.has(e.name)).sort((a, b) => postIndex.get(a.name) - postIndex.get(b.name))
    const silent = rest.filter((e) => !postIndex.has(e.name)).sort(mentionsCompareEnlist)
    return [...leads, ...authors, ...silent].map((e) => e.name)
  }

  if (!Array.isArray(prev) || prev.length === 0) {
    return orderFresh([...byName.values()], true)
  }

  const kept = []
  const keptSet = new Set()
  for (const name of prev) {
    if (byName.has(name) && !keptSet.has(name)) {
      keptSet.add(name)
      kept.push(name)
    }
  }
  const added = [...byName.values()].filter((entry) => !keptSet.has(entry.name))
  return [...kept, ...orderFresh(added, false)]
}

/**
 * Deterministic Mentions layout: Lead at the top of an oval ring when all nodes fit without
 * overlap at `width`, falling back to a centered single-column `'rows'` layout with left/right
 * gutters for opposing arcs.
 */
export function mentionsLayout(slots, width) {
  const safeWidth = Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : 380
  const names = Array.isArray(slots) ? slots.filter((name) => typeof name === 'string' && name) : []
  const n = names.length
  if (n === 0) return { mode: 'ring', width: safeWidth, height: 96, nodes: [] }

  const hBox = MENTIONS_NODE_H
  const ringW = Math.round(Math.max(88, Math.min(126, (safeWidth - 2 * MENTIONS_PAD_X) * 0.3)))
  const usableW = Math.min(ringW, Math.max(40, safeWidth - 2 * MENTIONS_PAD_X))

  if (n === 1) {
    const w = Math.min(156, Math.max(usableW, Math.round(safeWidth * 0.36)))
    const clampedW = Math.min(w, Math.max(40, safeWidth - 2 * MENTIONS_PAD_X))
    const x = Math.round((safeWidth - clampedW) / 2)
    return {
      mode: 'ring',
      width: safeWidth,
      height: Math.max(96, MENTIONS_PAD_TOP + hBox + MENTIONS_PAD_BOTTOM),
      nodes: [{ name: names[0], x, y: MENTIONS_PAD_TOP, w: clampedW, h: hBox }],
    }
  }

  const rx = (safeWidth - 2 * MENTIONS_PAD_X - usableW) / 2
  const maxRy = Math.min(240, Math.round(Math.max(96, rx * 1.8)))
  const baseRy = n === 2 ? 72 : Math.max(96, Math.min(168, Math.round(rx * 0.88)))

  if (rx >= 0) {
    const tryRing = (ry) => {
      const cx = safeWidth / 2
      const cy = MENTIONS_PAD_TOP + hBox / 2 + ry
      const placed = names.map((name, index) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * index) / n
        const nx = Math.round(cx + rx * Math.cos(angle) - usableW / 2)
        const ny = Math.round(cy + ry * Math.sin(angle) - hBox / 2)
        return { name, x: nx, y: ny, w: usableW, h: hBox }
      })
      for (const box of placed) {
        if (box.x < MENTIONS_PAD_X - 1 || box.x + box.w > safeWidth - MENTIONS_PAD_X + 1) return null
      }
      for (let i = 0; i < placed.length; i += 1) {
        for (let j = i + 1; j < placed.length; j += 1) {
          const a = placed[i]
          const b = placed[j]
          const overlapX = a.x < b.x + b.w + MENTIONS_GAP_X && b.x < a.x + a.w + MENTIONS_GAP_X
          const overlapY = a.y < b.y + b.h + MENTIONS_GAP_Y && b.y < a.y + a.h + MENTIONS_GAP_Y
          if (overlapX && overlapY) return null
        }
      }
      const maxBottom = Math.max(...placed.map((box) => box.y + box.h))
      return { mode: 'ring', width: safeWidth, height: Math.ceil(maxBottom + MENTIONS_PAD_BOTTOM), nodes: placed }
    }

    for (let ry = baseRy; ry <= maxRy; ry += 6) {
      const candidate = tryRing(ry)
      if (candidate) return candidate
    }
    if (maxRy > baseRy) {
      const candidate = tryRing(maxRy)
      if (candidate) return candidate
    }
  }

  const gutter = Math.max(48, Math.min(110, Math.round(safeWidth * 0.24)))
  const rawRowW = Math.max(96, Math.min(168, safeWidth - 2 * gutter))
  const rowW = Math.min(rawRowW, Math.max(40, safeWidth - 16))
  const rowX = Math.max(0, Math.round((safeWidth - rowW) / 2))
  const nodes = names.map((name, index) => ({
    name,
    x: rowX,
    y: MENTIONS_PAD_TOP + index * MENTIONS_ROW_STEP,
    w: rowW,
    h: hBox,
  }))
  const height = Math.ceil(MENTIONS_PAD_TOP + (n - 1) * MENTIONS_ROW_STEP + hBox + MENTIONS_PAD_BOTTOM)
  return { mode: 'rows', width: safeWidth, height, nodes }
}

function mentionsBoxExit(node, ux, uy, margin = 3, ox = 0, oy = 0) {
  const cx = node.x + node.w / 2
  const cy = node.y + node.h / 2
  const hw = node.w / 2 + margin
  const hh = node.h / 2 + margin
  const sx = Math.max(-hw + 2, Math.min(hw - 2, ox))
  const sy = Math.max(-hh + 2, Math.min(hh - 2, oy))
  const tx = ux > 1e-6 ? (hw - sx) / ux : ux < -1e-6 ? (-hw - sx) / ux : Infinity
  const ty = uy > 1e-6 ? (hh - sy) / uy : uy < -1e-6 ? (-hh - sy) / uy : Infinity
  const t = Math.max(0, Math.min(tx, ty))
  return [cx + sx + ux * t, cy + sy + uy * t]
}

function mentionsEdgeStrokeWidth(count) {
  return Number(Math.min(6, 1 + 1.25 * Math.log2(count)).toFixed(2))
}

function makeMentionsEdgeGeo(x1, y1, cx, cy, x2, y2, normalAt, offsets) {
  return {
    x1,
    y1,
    cx,
    cy,
    x2,
    y2,
    d: `M ${x1.toFixed(2)} ${y1.toFixed(2)} Q ${cx.toFixed(2)} ${cy.toFixed(2)} ${x2.toFixed(2)} ${y2.toFixed(2)}`,
    pointAt: quadBezier(x1, y1, cx, cy, x2, y2),
    normalAt,
    offsets,
  }
}

function quadBezierExtrema1D(p0, p1, p2) {
  let min = Math.min(p0, p2)
  let max = Math.max(p0, p2)
  const denom = p0 - 2 * p1 + p2
  if (Math.abs(denom) > 1e-9) {
    const t = (p0 - p1) / denom
    if (t > 0 && t < 1) {
      const inv = 1 - t
      const value = inv * inv * p0 + 2 * inv * t * p1 + t * t * p2
      min = Math.min(min, value)
      max = Math.max(max, value)
    }
  }
  return [min, max]
}

function mentionsEdgeBounds(geo, strokeWidth) {
  const [curveMinX, curveMaxX] = quadBezierExtrema1D(geo.x1, geo.cx, geo.x2)
  const [curveMinY, curveMaxY] = quadBezierExtrema1D(geo.y1, geo.cy, geo.y2)
  const pad = strokeWidth / 2 + MENTIONS_DOT_RADIUS
  let minX = curveMinX - pad
  let maxX = curveMaxX + pad
  let minY = curveMinY - pad
  let maxY = curveMaxY + pad
  const tan =
    Math.hypot(geo.x2 - geo.cx, geo.y2 - geo.cy) > 1e-9
      ? colonyUnit(geo.cx, geo.cy, geo.x2, geo.y2)
      : colonyUnit(geo.x1, geo.y1, geo.x2, geo.y2)
  for (const [lx, ly] of MENTIONS_ARROW_VERTICES) {
    const wx = geo.x2 + tan.x * lx - tan.y * ly
    const wy = geo.y2 + tan.y * lx + tan.x * ly
    minX = Math.min(minX, wx)
    maxX = Math.max(maxX, wx)
    minY = Math.min(minY, wy)
    maxY = Math.max(maxY, wy)
  }
  return { minX, maxX, minY, maxY }
}

function mentionsFitStage(layout, visibleNodes, edgeGeos) {
  let minX = 0
  let maxX = layout.width
  let minY = 0
  let maxY = layout.height
  for (const { geo, strokeWidth } of edgeGeos) {
    const bounds = mentionsEdgeBounds(geo, strokeWidth)
    minX = Math.min(minX, bounds.minX)
    maxX = Math.max(maxX, bounds.maxX)
    minY = Math.min(minY, bounds.minY)
    maxY = Math.max(maxY, bounds.maxY)
  }
  const shiftX = minX < 0 ? Math.ceil(-minX) : 0
  const shiftY = minY < 0 ? Math.ceil(-minY) : 0
  const width = (maxX > layout.width ? Math.ceil(maxX) : layout.width) + shiftX
  const height = (maxY > layout.height ? Math.ceil(maxY) : layout.height) + shiftY
  if (shiftX === 0 && shiftY === 0 && width === layout.width && height === layout.height) {
    return { layout, visibleNodes, edgeGeos }
  }
  const shiftNode = (node) => ({ ...node, x: node.x + shiftX, y: node.y + shiftY })
  const nextLayout = {
    ...layout,
    width,
    height,
    nodes: shiftX || shiftY ? layout.nodes.map(shiftNode) : layout.nodes,
  }
  const nextVisibleNodes = shiftX || shiftY ? visibleNodes.map(shiftNode) : visibleNodes
  const nextEdgeGeos =
    shiftX || shiftY
      ? edgeGeos.map((item) => ({
          ...item,
          geo: makeMentionsEdgeGeo(
            item.geo.x1 + shiftX,
            item.geo.y1 + shiftY,
            item.geo.cx + shiftX,
            item.geo.cy + shiftY,
            item.geo.x2 + shiftX,
            item.geo.y2 + shiftY,
            item.geo.normalAt,
            item.geo.offsets,
          ),
        }))
      : edgeGeos
  return { layout: nextLayout, visibleNodes: nextVisibleNodes, edgeGeos: nextEdgeGeos }
}

function mentionsEdgeGeometry(edge, nodeByName, indexByName, layout, hasReverse) {
  const fromNode = nodeByName.get(edge.from)
  const toNode = nodeByName.get(edge.to)
  if (!fromNode || !toNode) return null

  if (layout.mode === 'rows') {
    const fromIdx = indexByName.get(edge.from) ?? 0
    const toIdx = indexByName.get(edge.to) ?? 0
    const down = fromIdx < toIdx
    const span = Math.max(1, Math.abs(toIdx - fromIdx))
    const x1 = down ? fromNode.x + fromNode.w + 3 : fromNode.x - 3
    const y1 = fromNode.y + fromNode.h / 2 + (down ? 2 : -2)
    const x2 = down ? toNode.x + toNode.w + 3 : toNode.x - 3
    const y2 = toNode.y + toNode.h / 2 + (down ? -2 : 2)
    const avail = Math.max(12, (down ? layout.width - (fromNode.x + fromNode.w) : fromNode.x) - 10)
    const bulge = Math.min(avail * 1.7, 22 + span * 12)
    const cx = down ? x1 + bulge : x1 - bulge
    const cy = (y1 + y2) / 2
    const normalAt = () => (down ? [1, 0] : [-1, 0])
    return makeMentionsEdgeGeo(x1, y1, cx, cy, x2, y2, normalAt, [10, -10])
  }

  const heading = colonyUnit(
    fromNode.x + fromNode.w / 2,
    fromNode.y + fromNode.h / 2,
    toNode.x + toNode.w / 2,
    toNode.y + toNode.h / 2,
  )
  const shift = hasReverse ? MENTIONS_PAIR_LANE : 0
  const [sx, sy] = mentionsBoxExit(fromNode, heading.x, heading.y, 3, -heading.y * shift, heading.x * shift)
  const [ex, ey] = mentionsBoxExit(toNode, -heading.x, -heading.y, 4, -heading.y * shift, heading.x * shift)
  const chord = colonyUnit(sx, sy, ex, ey)
  const offset = hasReverse ? Math.max(chord.length * 0.16, 6) : chord.length * 0.12
  const cx = (sx + ex) / 2 - chord.y * offset
  const cy = (sy + ey) / 2 + chord.x * offset
  const normalAt = (u) => {
    const tan = colonyUnit(0, 0, 2 * (1 - u) * (cx - sx) + 2 * u * (ex - cx), 2 * (1 - u) * (cy - sy) + 2 * u * (ey - cy))
    return [-tan.y, tan.x]
  }
  return makeMentionsEdgeGeo(sx, sy, cx, cy, ex, ey, normalAt, MENTIONS_RING_OFFSETS)
}

function mentionsPlaceCounts(edgeGeos, visibleNodes, broadcasts, layout) {
  const obstacles = []
  for (const node of visibleNodes) {
    obstacles.push({ left: node.x - 5, right: node.x + node.w + 5, top: node.y - 5, bottom: node.y + node.h + 5 })
    const broadcastCount = broadcasts[node.name] ?? 0
    if (broadcastCount > 0) {
      const badge = mentionsBadgeRect(node, layout, broadcastCount)
      obstacles.push({
        left: badge.left - 2,
        right: badge.left + badge.width + 2,
        top: badge.top - 2,
        bottom: badge.top + badge.height + 2,
      })
    }
  }

  const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  const placedRects = []
  const labels = []

  for (const item of edgeGeos) {
    const text = String(item.edge.count)
    const halfW = Math.max(8, text.length * 4 + 4)
    const halfH = 7.5
    let chosen = null
    for (const u of MENTIONS_COUNT_US) {
      const [px, py] = item.geo.pointAt(u)
      const [nx, ny] = item.geo.normalAt(u)
      for (const offset of item.geo.offsets) {
        const lx = px + nx * offset
        const ly = py + ny * offset
        const rect = { left: lx - halfW, right: lx + halfW, top: ly - halfH, bottom: ly + halfH }
        if (rect.left < 2 || rect.right > layout.width - 2 || rect.top < 2 || rect.bottom > layout.height - 2) continue
        if (obstacles.some((obs) => intersects(rect, obs))) continue
        if (placedRects.some((obs) => intersects(rect, obs))) continue
        chosen = { key: item.edge.key, count: item.edge.count, x: Number(lx.toFixed(1)), y: Number(ly.toFixed(1)), rect }
        break
      }
      if (chosen) break
    }
    if (chosen) {
      placedRects.push({
        left: chosen.rect.left - 2,
        right: chosen.rect.right + 2,
        top: chosen.rect.top - 2,
        bottom: chosen.rect.bottom + 2,
      })
      labels.push({ key: chosen.key, count: chosen.count, x: chosen.x, y: chosen.y })
    }
  }
  return labels
}

function MentionsLegend({ t }) {
  return h(
    'div',
    { style: S.graphLegend, 'data-mentions-legend': '' },
    h('span', { style: S.graphInlineItem }, graphLegendArrow('var(--ui-text-secondary)', 2), t('mentions.legend.direct')),
    ' ',
    h('span', { style: S.graphInlineItem }, graphLegendArrow('var(--ui-text-secondary)', 1.6, '3 2.5'), t('mentions.legend.broadcast')),
    ' ',
    h(
      'span',
      { style: S.graphInlineItem },
      h(
        'svg',
        { width: 20, height: 12, viewBox: '0 0 20 12', fill: 'none', 'aria-hidden': 'true' },
        h('rect', {
          x: 1.5,
          y: 1.5,
          width: 17,
          height: 9,
          rx: 4.5,
          stroke: 'var(--ui-text-secondary)',
          strokeWidth: 1.25,
          strokeDasharray: '1.5 2',
        }),
      ),
      t('mentions.legend.unmentioned'),
    ),
    ' ',
    h(
      'span',
      { style: S.graphInlineItem },
      h('span', { style: S.mentionsLegendBadge, 'aria-hidden': 'true' }, '@all N'),
      ' ',
      t('mentions.legend.allPosts'),
    ),
  )
}

const MENTIONS_PULSE_MS = 850

function MentionsPulsePath({ edgeKey, seq, d, strokeWidth }) {
  const ref = useRef(null)
  useEffect(() => {
    const path = ref.current
    if (reducedMotion() || typeof path?.animate !== 'function') return undefined
    const animation = path.animate(
      [{ strokeOpacity: 0 }, { strokeOpacity: 0.9 }, { strokeOpacity: 0 }],
      { duration: MENTIONS_PULSE_MS, iterations: 1, easing: 'ease-in-out' },
    )
    return () => animation?.cancel?.()
  }, [edgeKey, seq])
  return h('path', {
    ref,
    'data-mentions-pulse': edgeKey,
    d,
    fill: 'none',
    stroke: 'var(--ui-accent)',
    strokeOpacity: 0,
    strokeWidth,
    strokeLinecap: 'round',
    pointerEvents: 'none',
  })
}

function MentionsView({
  detail,
  messages,
  roster,
  memberByName,
  stageWidth,
  slotsRef,
  hideInactive,
  setHideInactive,
  expandAll,
  setExpandAll,
  isHistoryComplete,
  historyStopped,
  onReload,
  onNodeClick,
  replay = null,
  t,
}) {
  const arrowMarkerId = React.useId()
  const foldRef = useRef({ firstSeq: null, lastSeq: 0, count: 0, rosterKey: '', folded: null })
  const pulseRef = useRef(null)

  const isHistorical = replay !== null
  const isComplete = isHistorical ? true : isHistoryComplete
  const stopped = isHistorical ? null : historyStopped
  const mentionsReady = isHistorical || isHistoryComplete || historyStopped != null
  const isLoading = !isComplete && stopped == null
  const latestSeq = messages.at(-1)?.seq ?? 0

  let folded
  let visible
  let layout
  if (isHistorical) {
    const { frame, frozen, checkpoints } = replay
    folded = frame.fold
    const slots = mentionsSlots([], frozen.roster, checkpoints.fullFold.firstPostOrder)
    visible = mentionsVisible(folded, roster, { hideInactive, expandAll })
    layout = mentionsLayout(slots, stageWidth)
  } else {
    const firstSeq = messages[0]?.seq ?? null
    const rosterKey = roster.map((m) => `${m.name}:${m.created_at ?? ''}:${m.killed_at ?? ''}:${m.run_state ?? ''}`).sort().join('\0')
    const cache = foldRef.current
    if (cache.firstSeq === firstSeq && cache.rosterKey === rosterKey && cache.lastSeq === latestSeq && cache.count === messages.length && cache.folded) {
      folded = cache.folded
    } else if (cache.firstSeq === firstSeq && cache.rosterKey === rosterKey && latestSeq >= cache.lastSeq && messages.length >= cache.count && (cache.count === 0 || messages[cache.count - 1]?.seq === cache.lastSeq) && cache.folded) {
      folded = mentionsFold(cache.folded, messages, roster)
      foldRef.current = { firstSeq, lastSeq: latestSeq, count: messages.length, rosterKey, folded }
    } else {
      folded = mentionsFold(null, messages, roster)
      foldRef.current = { firstSeq, lastSeq: latestSeq, count: messages.length, rosterKey, folded }
    }
    const slots = mentionsReady ? mentionsSlots(slotsRef.current, roster, folded.firstPostOrder) : []
    if (mentionsReady) slotsRef.current = slots
    visible = mentionsVisible(folded, roster, { hideInactive, expandAll })
    layout = mentionsLayout(slots, stageWidth)
  }

  const edgeKeys = new Set(visible.edges.map((edge) => edge.key))
  let pulse = null
  if (!isHistorical && mentionsReady) {
    const firstSeq = messages[0]?.seq ?? null
    const prev = pulseRef.current
    const sameHead =
      prev !== null &&
      (prev.count === 0 || (prev.firstSeq === firstSeq && messages.length >= prev.count && messages[prev.count - 1]?.seq === prev.lastSeq))
    const togglesChanged = prev !== null && (prev.hideInactive !== hideInactive || prev.expandAll !== expandAll)
    if (sameHead && messages.length > prev.count && latestSeq > prev.lastSeq) {
      if (togglesChanged || reducedMotion()) {
        pulse = null
      } else {
        const keys = mentionsPulseKeys(messages.slice(prev.count), roster, { expandAll }).filter((key) => edgeKeys.has(key))
        pulse = keys.length ? { seq: latestSeq, keys } : null
      }
    } else if (sameHead && messages.length === prev.count && latestSeq === prev.lastSeq) {
      pulse = togglesChanged || reducedMotion() ? null : prev.pulse
    } else {
      pulse = null
    }
    pulseRef.current = {
      firstSeq,
      count: messages.length,
      lastSeq: latestSeq,
      hideInactive,
      expandAll,
      pulse,
    }
  } else if (pulseRef.current !== null) {
    pulseRef.current = null
  }

  const replayView = isHistorical
    ? { seq: replay.frame.seq, author: replay.frame.author, recipients: replay.frame.recipients, animate: replay.animate }
    : null

  const visibleSet = new Set(visible.visibleNames)
  const baseVisibleNodes = layout.nodes.filter((node) => visibleSet.has(node.name))
  const nodeByName = new Map(baseVisibleNodes.map((node) => [node.name, node]))
  const indexByName = new Map(layout.nodes.map((node, index) => [node.name, index]))
  const currentRecipients = new Set(replayView?.seq != null ? (replayView.recipients ?? []) : [])
  const currentNodes = new Set()
  if (replayView?.seq != null) {
    if (replayView.author) currentNodes.add(replayView.author)
    for (const recipient of currentRecipients) currentNodes.add(recipient)
  }
  const currentMarkerId = `${arrowMarkerId}-current`

  const baseEdgeGeos = []
  for (const edge of visible.edges) {
    const geo = mentionsEdgeGeometry(edge, nodeByName, indexByName, layout, edgeKeys.has(`${edge.to}->${edge.from}`))
    if (geo) {
      const current = Boolean(replayView?.seq != null && edge.from === replayView.author && currentRecipients.has(edge.to))
      baseEdgeGeos.push({ edge, geo, current, strokeWidth: mentionsEdgeStrokeWidth(edge.count) })
    }
  }
  const stage = mentionsFitStage(layout, baseVisibleNodes, baseEdgeGeos)
  const stageLayout = stage.layout
  const visibleNodes = stage.visibleNodes
  const edgeGeos = stage.edgeGeos
  const counts = isLoading ? [] : mentionsPlaceCounts(edgeGeos, visibleNodes, folded.broadcasts, stageLayout)

  const broadcastRows = visible.visibleNames
    .filter((name) => (folded.broadcasts[name] ?? 0) > 0)
    .map((name) => ({ author: name, n: folded.broadcasts[name] }))
  const hasVisibleTraffic = visible.edges.length > 0 || broadcastRows.length > 0
  let allHiddenByHideInactive = false
  if (hideInactive && !hasVisibleTraffic) {
    const unfiltered = mentionsVisible(folded, roster, { hideInactive: false, expandAll })
    allHiddenByHideInactive =
      unfiltered.edges.length > 0 || unfiltered.visibleNames.some((name) => (folded.broadcasts[name] ?? 0) > 0)
  }

  const formatAltEdge = (edge) => {
    if (expandAll && edge.direct > 0 && edge.broadcast > 0) {
      return t('mentions.alt.edgeMixed', {
        from: edge.from,
        to: edge.to,
        count: edge.count,
        direct: edge.direct,
        broadcast: edge.broadcast,
      })
    }
    if (edge.dashed) return t('mentions.alt.edgeBroadcast', { from: edge.from, to: edge.to, count: edge.count })
    return t('mentions.alt.edgeDirect', { from: edge.from, to: edge.to, n: edge.count })
  }

  const arrowMarker = (id, fill, fillOpacity) =>
    h(
      'marker',
      { id, viewBox: '0 0 9 9', refX: 7.5, refY: 4.5, markerUnits: 'userSpaceOnUse', markerWidth: 8, markerHeight: 8, orient: 'auto' },
      h('polygon', { points: '0,1 8.5,4.5 0,8', fill, fillOpacity }),
    )
  const switches = [
    ['hide-inactive', hideInactive, setHideInactive, t('mentions.hideInactive')],
    ['expand-all', expandAll, setExpandAll, t('mentions.expandAll')],
  ]

  return h(
    React.Fragment,
    null,
    h(
      'div',
      { style: S.mentionsControls },
      ...switches.flatMap(([name, on, toggle, label], idx) => {
        const btn = h(
          'button',
          {
            key: name,
            type: 'button',
            role: 'switch',
            'aria-checked': on ? 'true' : 'false',
            'data-mentions-toggle': name,
            style: S.mentionsSwitch,
            onClick: () => toggle((cur) => !cur),
          },
          h('span', { style: S.mentionsSwitchTrack(on), 'aria-hidden': 'true' }, h('span', { style: S.mentionsSwitchThumb(on) })),
          label,
        )
        return idx ? [' ', btn] : [btn]
      }),
    ),
    isLoading
      ? h('div', { role: 'status', style: S.mentionsStatus, 'data-mentions-status': '' }, t('mentions.loading'))
      : null,
    !isLoading && !isComplete
      ? h(
          'div',
          { role: 'status', style: S.mentionsStatus, 'data-mentions-status': '' },
          h('span', null, stopped === 'cap' ? t('mentions.partialCap') : t('mentions.partialError')),
          ' ',
          h(
            'button',
            { type: 'button', style: S.mentionsStatusBtn, onClick: () => onReload(detail.id) },
            stopped === 'cap' ? t('mentions.loadMore') : t('mentions.retry'),
          ),
        )
      : null,
    !isLoading
      ? h(
          React.Fragment,
          null,
          h(
            'div',
            {
              'data-mentions-graph': '',
              'data-layout': stageLayout.mode,
              'data-partial': isComplete ? undefined : 'true',
              role: 'region',
              'aria-label': t('mentions.graphLabel'),
              style: S.mentionsStage(stageLayout.height, stageLayout.width > layout.width ? stageLayout.width : null),
            },
            h(
              'svg',
              {
                width: stageLayout.width,
                height: stageLayout.height,
                viewBox: `0 0 ${stageLayout.width} ${stageLayout.height}`,
                'aria-hidden': 'true',
                style: S.graphSvg(true),
              },
              h(
                'defs',
                null,
                arrowMarker(arrowMarkerId, 'var(--ui-text-secondary)', 0.72),
                replay ? arrowMarker(currentMarkerId, 'var(--ui-text-primary)', 1) : null,
              ),
              ...edgeGeos.map(({ edge, geo, current, strokeWidth }) =>
                h('path', {
                  key: `edge-${edge.key}`,
                  'data-mentions-edge': edge.key,
                  'data-current': current ? 'true' : undefined,
                  d: geo.d,
                  fill: 'none',
                  stroke: current ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
                  strokeOpacity: current ? 1 : edge.dashed ? 0.52 : 0.48,
                  strokeWidth,
                  strokeDasharray: edge.dashed ? '4 3.5' : undefined,
                  strokeLinecap: 'round',
                  markerEnd: `url(#${current ? currentMarkerId : arrowMarkerId})`,
                }),
              ),
              ...(pulse?.keys?.length && pulse.seq != null
                ? (() => {
                    const pulseSet = new Set(pulse.keys)
                    return edgeGeos
                      .filter(({ edge }) => pulseSet.has(edge.key))
                      .map(({ edge, geo, strokeWidth }) =>
                        h(MentionsPulsePath, {
                          key: `pulse-${edge.key}#${pulse.seq}`,
                          edgeKey: edge.key,
                          seq: pulse.seq,
                          d: geo.d,
                          strokeWidth: Number((strokeWidth + 2).toFixed(2)),
                        }),
                      )
                  })()
                : []),
              ...(replayView?.seq != null && replayView.animate
                ? edgeGeos
                    .filter((item) => item.current)
                    .map(({ edge, geo }) =>
                      h(CurveTravelDot, {
                        key: `rdot-${edge.key}#${replayView.seq}`,
                        pointAt: geo.pointAt,
                        travelKey: edge.key,
                        seq: replayView.seq,
                        shouldAnimate: true,
                        fill: 'var(--ui-text-primary)',
                        dataAttr: 'data-replay-dot',
                      }),
                    )
                : []),
              ...visibleNodes.map((node) =>
                h('rect', {
                  key: `mask-${node.name}`,
                  x: node.x,
                  y: node.y,
                  width: node.w,
                  height: node.h,
                  rx: node.h / 2,
                  fill: STAGE_BG,
                  stroke: 'none',
                }),
              ),
              ...visibleNodes
                .filter((node) => (folded.unmentioned[node.name] ?? 0) > 0)
                .map((node) =>
                  h('rect', {
                    key: `unm-${node.name}`,
                    'data-mentions-unmentioned': node.name,
                    x: node.x - 4,
                    y: node.y - 4,
                    width: node.w + 8,
                    height: node.h + 8,
                    rx: (node.h + 8) / 2,
                    fill: 'none',
                    stroke: 'var(--ui-text-secondary)',
                    strokeWidth: 1.25,
                    strokeDasharray: '1.5 2.5',
                    strokeOpacity: 0.8,
                  }),
                ),
              ...visibleNodes
                .filter((node) => (folded.broadcasts[node.name] ?? 0) > 0)
                .map((node) => {
                  const badge = mentionsBadgeRect(node, stageLayout, folded.broadcasts[node.name])
                  return h('rect', {
                    key: `bmask-${node.name}`,
                    x: badge.left,
                    y: badge.top,
                    width: badge.width,
                    height: badge.height,
                    rx: badge.height / 2,
                    fill: STAGE_BG,
                    stroke: 'none',
                  })
                }),
              ...counts.map((label) =>
                h(
                  'text',
                  {
                    key: `count-${label.key}`,
                    'data-mentions-count': label.key,
                    x: label.x,
                    y: label.y,
                    textAnchor: 'middle',
                    dominantBaseline: 'central',
                    fontSize: 11,
                    fontWeight: 500,
                    fill: 'var(--ui-text-primary)',
                    paintOrder: 'stroke',
                    stroke: STAGE_BG,
                    strokeWidth: 3.5,
                    strokeLinejoin: 'round',
                  },
                  String(label.count),
                ),
              ),
            ),
            ...visibleNodes.flatMap((node) => {
              const memberRec = memberByName.get(node.name) ?? roster.find((m) => m.name === node.name)
              const retired = isKilledMember(memberRec)
              const current = currentNodes.has(node.name)
              const broadcastCount = folded.broadcasts[node.name] ?? 0
              const items = [
                h(
                  'button',
                  {
                    key: node.name,
                    type: 'button',
                    'data-mentions-node': node.name,
                    'data-current': current ? 'true' : undefined,
                    'aria-label': `@${node.name}`,
                    title: node.name,
                    style: current ? { ...S.mentionsNode(node, retired), ...S.replayNodeCurrent(retired) } : S.mentionsNode(node, retired),
                    onClick: () => onNodeClick(node.name),
                  },
                  h(Ant, { name: node.name, pose: retired ? 'retired' : 'still', size: 'chip' }),
                  h('span', { style: S.mentionsNodeName(retired) }, node.name),
                ),
              ]
              if (broadcastCount > 0) {
                const badge = mentionsBadgeRect(node, stageLayout, broadcastCount)
                items.push(
                  h(
                    'span',
                    {
                      key: `all-${node.name}`,
                      'data-mentions-broadcast': node.name,
                      'aria-hidden': 'true',
                      style: S.mentionsBroadcastBadge(badge.left, badge.top),
                    },
                    `@all ${broadcastCount}`,
                  ),
                )
              }
              return items
            }),
          ),
          allHiddenByHideInactive
            ? h(
                'div',
                { role: 'status', style: S.mentionsStatus, 'data-mentions-hidden': '' },
                h('span', null, t('mentions.hiddenAll')),
                ' ',
                h(
                  'button',
                  {
                    type: 'button',
                    style: S.mentionsStatusBtn,
                    'data-mentions-show-inactive': '',
                    onClick: () => setHideInactive(false),
                  },
                  t('mentions.showInactive'),
                ),
              )
            : null,
          h(
            'div',
            { 'data-mentions-alt': '', style: S.srOnly },
            hasVisibleTraffic
              ? h(
                  'ul',
                  null,
                  ...visible.edges.map((edge) => h('li', { key: `e-${edge.key}` }, formatAltEdge(edge))),
                  ...broadcastRows.map((row) =>
                    h('li', { key: `b-${row.author}` }, t('mentions.alt.broadcast', { author: row.author, n: row.n })),
                  ),
                )
              : allHiddenByHideInactive
                ? t('mentions.hiddenAll')
                : t('mentions.alt.empty'),
          ),
          h(MentionsLegend, { t }),
        )
      : null,
  )
}

export const REPLAY_EVEN_MS = 1400
export const REPLAY_HOLD_MS = 300
export const REPLAY_TRAVEL_MS = 850
export const REPLAY_CHECKPOINT_EVERY = 100
export const REPLAY_SPEEDS = [0.5, 1, 2, 4, 8]

const REPLAY_REAL_MIN_MS = 150
const REPLAY_REAL_MAX_MS = 2000
const REPLAY_MENTION_WINDOW_S = 45 * 60
const REPLAY_ASK_WINDOW_S = 6 * 3600
const REPLAY_RECENT_WINDOW_S = 4 * 60
const REPLAY_RECENT_POST_SPAN = 3
const REPLAY_ASK_TEXT_LIMIT = 400
const REPLAY_ASK_RE = /\?|could you|can you|please|ping me|waiting on/i
const replayLatestCache = new WeakMap()

function replayPostsOf(frozen) {
  if (Array.isArray(frozen?.posts)) return frozen.posts
  if (Array.isArray(frozen?.messages)) return frozen.messages
  return []
}

function replayRosterOf(frozen) {
  const source = Array.isArray(frozen?.roster)
    ? frozen.roster
    : Array.isArray(frozen?.members)
      ? frozen.members
      : Array.isArray(frozen?.detail?.members)
        ? frozen.detail.members
        : []
  const seen = new Set()
  const out = []
  for (const entry of source) {
    if (typeof entry?.name === 'string' && entry.name && !seen.has(entry.name)) {
      seen.add(entry.name)
      out.push(entry)
    }
  }
  return out
}

function replayRosterMap(roster) {
  const byLower = new Map()
  for (const entry of roster) {
    const lower = entry.name.toLowerCase()
    if (!byLower.has(lower)) byLower.set(lower, entry)
  }
  return byLower
}

function replayRunsByLower(frozen) {
  if (frozen?.runsByLower instanceof Map) return frozen.runsByLower
  const source = Array.isArray(frozen?.runs)
    ? frozen.runs
    : Array.isArray(frozen?.detail?.runs)
      ? frozen.detail.runs
      : []
  const map = new Map()
  for (const run of source) {
    const key = String(run?.member ?? '').trim().toLowerCase()
    if (!key) continue
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(run)
  }
  return map
}

function cloneReplayState(src) {
  return {
    latest: new Map(src?.latest ?? []),
    memberPostCount: src?.memberPostCount ?? 0,
    clock: src?.clock ?? null,
    ownMemberPost: new Map(src?.ownMemberPost ?? []),
    namedByMember: new Map(src?.namedByMember ?? []),
  }
}

function replayFrameLatestPost(frame, posts, memberLower) {
  const cached = frame ? replayLatestCache.get(frame) : null
  if (!cached || cached.posts !== posts) return null
  const idx = cached.latest.get(memberLower)
  return idx != null ? (posts[idx] ?? null) : null
}

function replayFrameHadRun(frame, memberLower) {
  return Boolean(frame && replayLatestCache.get(frame)?.hadRun?.has(memberLower))
}

function replayFrameRunOpen(frame, memberLower) {
  return Boolean(frame && replayLatestCache.get(frame)?.openRun?.has(memberLower))
}

function replayFrameRoster(frozen, frame) {
  return frozen.roster.map((m) => {
    const st = frame.members[m.name] ?? 'resting'
    return st === 'retired'
      ? { ...m, run_state: 'killed' }
      : {
          ...m,
          killed_at: null,
          run_state: st === 'working' || (st === 'done' && replayFrameRunOpen(frame, m.name.toLowerCase())) ? 'running' : 'stopped',
        }
  })
}

/** Delay in ms before stepping from `fromPost` to `toPost` (`null` `fromPost` holds the empty frame). */
export function replayDelay(fromPost, toPost, { pacing = 'even', speed = 1 } = {}) {
  if (!fromPost) return REPLAY_HOLD_MS
  const safeSpeed = Number.isFinite(Number(speed)) && Number(speed) > 0 ? Number(speed) : 1
  if (pacing === 'real') {
    const fromAt = isNum(fromPost.created_at) ? fromPost.created_at : 0
    const toAt = isNum(toPost?.created_at) ? toPost.created_at : fromAt
    const raw = ((toAt - fromAt) * 1000) / 60
    return Math.min(REPLAY_REAL_MAX_MS, Math.max(REPLAY_REAL_MIN_MS, raw)) / safeSpeed
  }
  return REPLAY_EVEN_MS / safeSpeed
}

/** One pass over `frozen.posts`, keeping Mentions folds and post-rule indices every `every` posts. */
export function replayCheckpoints(frozen, every = REPLAY_CHECKPOINT_EVERY) {
  const posts = replayPostsOf(frozen)
  const roster = replayRosterOf(frozen)
  const rosterByLower = replayRosterMap(roster)
  const step = Number.isInteger(every) && every > 0 ? every : REPLAY_CHECKPOINT_EVERY
  let fold = mentionsFold(null, [], roster)
  const state = cloneReplayState()
  const entries = [{ k: 0, fold, ...cloneReplayState(state) }]
  let chunkStart = 0
  for (let i = 0; i < posts.length; i += 1) {
    replayFoldPost(state, posts[i], i, rosterByLower)
    const k = i + 1
    if (k % step === 0) {
      fold = mentionsFold(fold, posts.slice(chunkStart, k), roster)
      chunkStart = k
      entries.push({ k, fold, ...cloneReplayState(state) })
    }
  }
  const fullFold = chunkStart < posts.length ? mentionsFold(fold, posts.slice(chunkStart), roster) : fold
  return { every: step, postsLength: posts.length, entries, fullFold }
}

/** Fold one post into `latest` (all kinds) and the post-rule index (Member posts only). */
function replayFoldPost(state, post, index, rosterByLower) {
  const authorRec = rosterByLower.get(String(post?.author ?? '').trim().toLowerCase())
  if (!authorRec) return
  const authorLower = authorRec.name.toLowerCase()
  state.latest.set(authorLower, index)
  const kind = String(post?.kind ?? '').trim().toLowerCase()
  if (kind === 'system' || kind === 'control') return
  state.memberPostCount += 1
  state.clock = isNum(post.created_at) ? post.created_at : null
  let firstNamed = null
  if (!post.mention_all && Array.isArray(post.mentions)) {
    const seen = new Set()
    for (const raw of post.mentions) {
      const targetRec = rosterByLower.get(String(raw ?? '').trim().toLowerCase())
      if (!targetRec) continue
      const targetLower = targetRec.name.toLowerCase()
      if (targetLower === authorLower || seen.has(targetLower)) continue
      seen.add(targetLower)
      if (firstNamed === null) firstNamed = targetLower
      state.namedByMember.set(targetLower, index)
    }
  }
  state.ownMemberPost.set(authorLower, { idx: index, ord: state.memberPostCount, firstNamed })
}

const OPENING_MARKER_RE = /^\s*(\*\*|[*_`]|)(\[(?:done|checkpoint)\])\1(?![A-Za-z0-9*_`(\[])/i

/** Lowercased `[done]` or `[checkpoint]` when it opens `text` (after optional mentions/wrapper), else `null`. */
export function openingMarker(text) {
  let rest = String(text ?? '')
  for (;;) {
    const mention = LEADING_MENTION_RE.exec(rest)
    if (!mention) break
    rest = rest.slice(mention[0].length)
  }
  const match = OPENING_MARKER_RE.exec(rest)
  return match ? match[2].toLowerCase() : null
}

/** Pure Replay state at position `k` (`0..posts.length`) of `frozen`, using `prevStep` or `checkpoints`. */
export function replayStateAt(frozen, k, checkpoints = null, prevStep = null) {
  const posts = replayPostsOf(frozen)
  const roster = replayRosterOf(frozen)
  const rosterByLower = replayRosterMap(roster)
  const runsByLower = replayRunsByLower(frozen)
  const clampedK = Math.max(0, Math.min(posts.length, Number.isFinite(Number(k)) ? Math.trunc(Number(k)) : 0))

  let fold
  let state
  const prevCached = prevStep ? replayLatestCache.get(prevStep) : null
  if (prevStep && prevStep.k === clampedK - 1 && clampedK >= 1 && prevCached && prevCached.posts === posts) {
    const post = posts[clampedK - 1]
    fold = mentionsFold(prevStep.fold, [post], roster)
    state = cloneReplayState(prevCached)
    replayFoldPost(state, post, clampedK - 1, rosterByLower)
  } else if (checkpoints && Array.isArray(checkpoints.entries) && checkpoints.entries.length > 0) {
    let cp = checkpoints.entries[0]
    const guess = Math.min(checkpoints.entries.length - 1, Math.floor(clampedK / (checkpoints.every || REPLAY_CHECKPOINT_EVERY)))
    if (checkpoints.entries[guess]?.k <= clampedK) {
      cp = checkpoints.entries[guess]
    } else {
      for (let i = checkpoints.entries.length - 1; i >= 0; i -= 1) {
        if (checkpoints.entries[i].k <= clampedK) {
          cp = checkpoints.entries[i]
          break
        }
      }
    }
    fold = clampedK > cp.k ? mentionsFold(cp.fold, posts.slice(cp.k, clampedK), roster) : cp.fold
    state = cloneReplayState(cp)
    for (let i = cp.k; i < clampedK; i += 1) replayFoldPost(state, posts[i], i, rosterByLower)
  } else {
    fold = mentionsFold(null, posts.slice(0, clampedK), roster)
    state = cloneReplayState()
    for (let i = 0; i < clampedK; i += 1) replayFoldPost(state, posts[i], i, rosterByLower)
  }

  const currentPost = clampedK > 0 ? posts[clampedK - 1] : null
  const seq = currentPost ? currentPost.seq : null
  const authorRec = currentPost ? rosterByLower.get(String(currentPost.author ?? '').trim().toLowerCase()) : null
  const author = authorRec ? authorRec.name : null
  const mentionAll = currentPost ? Boolean(currentPost.mention_all) : false
  const { direct, broadcast } = currentPost ? postRoutedTargets(currentPost, author, rosterByLower) : { direct: [], broadcast: [] }
  const recipients = [...direct, ...broadcast].sort()

  const cutoff = currentPost
    ? currentPost.created_at
    : (posts[0]?.created_at ?? frozen?.swarm?.created_at ?? frozen?.detail?.swarm?.created_at ?? 0)
  const hasCutoff = isNum(cutoff)
  const members = {}
  const hadRun = new Set()
  const openRun = new Set()
  for (const m of roster) {
    const mLower = m.name.toLowerCase()
    if (hasCutoff && isNum(m.created_at) && m.created_at > cutoff) {
      members[m.name] = 'notEnlisted'
      continue
    }
    if (hasCutoff && m.killed_at != null && isNum(m.killed_at) && m.killed_at <= cutoff) {
      members[m.name] = 'retired'
      continue
    }
    const isLead = mentionsIsLead(m)
    const mRuns = runsByLower.get(mLower) ?? []
    const memberRunOpen =
      !isLead &&
      hasCutoff &&
      mRuns.some(
        (r) => isNum(r.started_at) && r.started_at <= cutoff && (r.ended_at == null || (isNum(r.ended_at) && r.ended_at > cutoff)),
      )
    if (memberRunOpen) openRun.add(mLower)
    const latestIdx = state.latest.get(mLower)
    const latestPost = latestIdx != null ? posts[latestIdx] : null
    if (
      !isLead &&
      latestPost &&
      latestPost.kind !== 'brief' &&
      openingMarker(latestPost.text) === '[done]'
    ) {
      const postAt = isNum(latestPost.created_at) ? latestPost.created_at : null
      const invalidated =
        postAt != null && mRuns.some((r) => isNum(r.started_at) && (!hasCutoff || r.started_at <= cutoff) && r.started_at > postAt)
      if (!invalidated) {
        members[m.name] = 'done'
        continue
      }
    }
    const memberHadRun = hasCutoff && mRuns.some((r) => isNum(r.started_at) && r.started_at <= cutoff)
    if (memberHadRun) hadRun.add(mLower)
    if (!isLead && memberHadRun) {
      members[m.name] = memberRunOpen ? 'working' : 'resting'
      continue
    }
    const clock = state.clock
    if (clock == null) {
      members[m.name] = 'resting'
      continue
    }
    const own = state.ownMemberPost.get(mLower) ?? null
    const ownIdx = own ? own.idx : -1
    const namedIdx = state.namedByMember.get(mLower) ?? -1
    if (namedIdx > ownIdx) {
      const namedAt = posts[namedIdx]?.created_at
      if (isNum(namedAt) && clock - namedAt < REPLAY_MENTION_WINDOW_S) {
        members[m.name] = 'working'
        continue
      }
    }
    if (own) {
      const ownPost = posts[own.idx]
      const ownAt = ownPost?.created_at
      if (isNum(ownAt)) {
        const age = clock - ownAt
        if (own.firstNamed != null && age < REPLAY_ASK_WINDOW_S) {
          const targetOwn = state.ownMemberPost.get(own.firstNamed)
          if ((targetOwn ? targetOwn.idx : -1) <= own.idx) {
            let askText = String(ownPost.text ?? '')
            askText = askText.replace(/^\s*(?:#+|\d+\.|[-*])\s+/gm, '')
            askText = askText.replace(/\*\*([^*]+)\*\*/g, '$1')
            askText = askText.replace(/\s+/g, ' ').trim().slice(0, REPLAY_ASK_TEXT_LIMIT)
            if (REPLAY_ASK_RE.test(askText)) {
              members[m.name] = 'resting'
              continue
            }
          }
        }
        if (state.memberPostCount - own.ord < REPLAY_RECENT_POST_SPAN && age < REPLAY_RECENT_WINDOW_S) {
          members[m.name] = 'working'
          continue
        }
      }
    }
    members[m.name] = 'resting'
  }

  const result = { k: clampedK, seq, author, recipients, mentionAll, fold, members }
  replayLatestCache.set(result, { posts, ...state, hadRun, openRun })
  return result
}

function ReplayTransport({
  isLive,
  playing,
  replayOff,
  offReasonText,
  k,
  total,
  valueText,
  onStart,
  onBack,
  onTogglePlay,
  onForward,
  onSlider,
  onLive,
  t,
}) {
  const atStart = replayOff || (!isLive && k <= 0)
  const controls = [
    ['start', 'start', t('replay.start'), atStart, onStart],
    ['back', 'back', t('replay.back'), atStart, onBack],
    ['play', playing ? 'pause' : 'play', playing ? t('replay.pause') : t('replay.play'), replayOff, onTogglePlay],
    ['forward', 'forward', t('replay.forward'), replayOff || isLive || k >= total, onForward],
  ]

  return h(
    React.Fragment,
    null,
    h(
      'div',
      { role: 'group', 'aria-label': t('replay.controls'), 'data-replay-transport': '', style: S.replayTransport },
      ...controls.flatMap(([name, icon, label, disabled, onClick]) => [
        h(
          Tip,
          { key: name, label },
          h(
            'button',
            {
              type: 'button',
              'data-replay-control': name,
              'aria-label': label,
              'aria-disabled': disabled ? 'true' : undefined,
              style: S.replayBtn(disabled),
              onClick: () => {
                if (!disabled) onClick()
              },
            },
            h(GraphIcon, { kind: icon }),
            h('span', { style: S.srOnly }, label),
          ),
        ),
        ' ',
      ]),
      h('input', {
        type: 'range',
        'data-replay-slider': '',
        min: 0,
        max: replayOff ? 0 : total,
        step: 1,
        value: replayOff ? 0 : k,
        disabled: replayOff,
        'aria-label': t('replay.slider'),
        'aria-valuetext': valueText,
        style: S.replaySlider(replayOff),
        onChange: onSlider,
        onInput: onSlider,
      }),
      ' ',
      h(
        'button',
        {
          type: 'button',
          'data-replay-control': 'live',
          'aria-pressed': isLive ? 'true' : 'false',
          style: S.replayLiveBtn(isLive),
          onClick: onLive,
        },
        h('span', { style: S.replayLiveDot(isLive), 'aria-hidden': 'true' }),
        t('replay.live'),
      ),
    ),
    offReasonText ? ' ' : null,
    offReasonText ? h('div', { role: 'status', 'data-replay-off': '', style: S.replayNote }, offReasonText) : null,
  )
}

function ReplayOptions({ speed, pacing, onSpeed, onPacing, t }) {
  const selects = [
    [
      'data-replay-speed',
      t('replay.speed'),
      String(speed),
      (v) => onSpeed(Number(v)),
      REPLAY_SPEEDS.map((opt) => [String(opt), t('replay.speedOption', { speed: opt })]),
    ],
    [
      'data-replay-pacing',
      t('replay.pacing'),
      pacing,
      onPacing,
      [
        ['even', t('replay.pace.even')],
        ['real', t('replay.pace.real')],
      ],
    ],
  ]
  return h(
    'div',
    { 'data-replay-options': '', style: S.replayOptions },
    ...selects.flatMap(([attr, label, value, onChange, options], idx) => {
      const item = h(
        'div',
        { key: attr, style: S.replayOptionLabel },
        h('span', { 'aria-hidden': 'true' }, label),
        ' ',
        h(
          'select',
          {
            [attr]: '',
            'aria-label': label,
            value,
            style: S.replaySelect,
            onChange: (event) => onChange(event.target.value),
          },
          ...options.map(([val, text]) => h('option', { key: val, value: val }, text)),
        ),
      )
      return idx ? [' ', item] : [item]
    }),
  )
}

function ReplayCaption({ post, swarmId, language, onOpenPost, systemKind = null, t }) {
  const recipients = postRecipients(post)
  const bodyText = stripLeadingMentions(post.text, post)
  const clock = formatClock(post.created_at, language)
  const authorLabel =
    systemKind === 'close'
      ? t('graph.systemClose')
      : systemKind === 'system'
        ? t('graph.systemEvent')
        : `@${post.author}`
  return h(
    'section',
    { style: S.replayCaption, 'data-replay-caption': '', 'data-seq': String(post.seq) },
    h(
      'div',
      { style: S.replayCaptionHead },
      h('span', { style: S.rowTitle }, authorLabel),
      recipients.length ? ' ' : null,
      recipients.length
        ? h('span', { style: S.postRouting, 'data-post-routing': '' }, `→ ${recipients.map((name) => `@${name}`).join(', ')}`)
        : null,
      ' ',
      h(
        'span',
        { style: S.replayCaptionStamp },
        h(
          'button',
          {
            type: 'button',
            style: S.seqChip,
            'data-replay-caption-seq': '',
            'aria-label': t('replay.openPost', { seq: post.seq }),
            onClick: () => onOpenPost(swarmId, post.seq),
          },
          `#${post.seq}`,
        ),
        clock ? ` · ${clock}` : null,
      ),
    ),
    ' ',
    h(
      'div',
      { style: S.replayCaptionBody },
      ...postSegments(bodyText).map((segment, i) => {
        if (segment.mention) return h('span', { key: i, style: S.mention, 'data-mention': segment.mention }, segment.text)
        if (segment.seq) {
          return h(
            'button',
            {
              key: `seg-${i}`,
              type: 'button',
              style: S.seqChip,
              'data-seq-ref': String(segment.seq),
              'aria-label': t('replay.openPost', { seq: segment.seq }),
              onClick: () => onOpenPost(swarmId, segment.seq),
            },
            `#${segment.seq}`,
          )
        }
        return segment.text
      }),
    ),
  )
}

function replayHasPlanContent(plan, model, roster) {
  if (model.threads.length > 0) return true
  const rawTasks = plan && typeof plan === 'object' && !Array.isArray(plan) ? plan.tasks : null
  if (Array.isArray(rawTasks)) {
    if (planModel({ tasks: rawTasks }, [], [], '').tasks.length > 0) return true
    const rosterNames = new Set((Array.isArray(roster) ? roster : []).map((entry) => entry?.name).filter(Boolean))
    return rawTasks.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof entry.owner === 'string' &&
        rosterNames.has(entry.owner),
    )
  }
  if (rawTasks && typeof rawTasks === 'object') {
    return planModel({ tasks: rawTasks }, [], [], '').tasks.length > 0
  }
  return false
}

const LIVE_REPLAY = { mode: 'live', k: 0, playing: false, frozen: null, checkpoints: null }

function isReplayFrameClosed(frozen, k, currentPost) {
  if (frozen?.swarm?.state !== 'closed') return false
  const len = frozen?.posts?.length ?? 0
  if (len === 0) return true
  if (k <= 0) return false
  if (k >= len) return true
  return isNum(frozen.swarm.closed_at) && isNum(currentPost?.created_at) && currentPost.created_at >= frozen.swarm.closed_at
}

function ColonyView({
  detail,
  messages,
  activeColony,
  layout,
  enlistedRosterAtT,
  stageWidth,
  language,
  selectedId,
  setZoom,
  setSelectedId,
  activeBeam,
  replay,
  captionEl,
  onOpenMember,
  t,
}) {
  const scrollRef = useRef(null)
  const pendingFocusRef = useRef(null)
  const dragRef = useRef(null)
  const movedRef = useRef(false)
  const colonyBtnRefs = useRef(new Map())
  const colonyDrawRef = useRef({ zoom: null, width: null, key: null, element: null })
  const colonyAntOrderRef = useRef([])
  const colonyHandlersRef = useRef(null)
  const waitMarkerId = React.useId()
  const [focusedId, setFocusedId] = useState(null)

  const isHistorical = replay !== null
  const closed = isHistorical ? Boolean(replay.closed) : detail.swarm?.state === 'closed'
  const { model, roster, memberByName, overviewByName, cellData } = activeColony
  const R = layout.R
  const effectiveZoom = layout.zoom
  const zoomed = effectiveZoom > 1
  const fitStep = colonyResolveZoom(layout.fitRadius, layout.zmax, COLONY_ZOOM_FACTOR)
  const canStepAtFit = fitStep.R - layout.fitRadius >= COLONY_ZOOM_STEP_MIN_PX
  const canZoom = canStepAtFit && layout.band !== 'full'
  const winH =
    typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 768
  const scrollBoxHeight = Math.max(320, Math.min(layout.fitHeight, winH - 160))

  useLayoutEffect(() => {
    const viewEl = scrollRef.current
    if (!viewEl) return
    if (!zoomed) {
      movedRef.current = false
      pendingFocusRef.current = null
      if (dragRef.current) {
        dragRef.current = null
        viewEl.style.userSelect = ''
      }
      viewEl.scrollLeft = 0
      viewEl.scrollTop = 0
      return
    }
    const vw = viewEl.clientWidth || stageWidth
    const vh = viewEl.clientHeight || scrollBoxHeight
    const maxL = Math.max(0, layout.width - vw)
    const maxT = Math.max(0, layout.height - vh)
    const focus = pendingFocusRef.current
    if (focus) {
      pendingFocusRef.current = null
      viewEl.scrollLeft = Math.max(0, Math.min(maxL, layout.ox + focus.u * layout.G - vw / 2))
      viewEl.scrollTop = Math.max(0, Math.min(maxT, layout.oy + focus.v * layout.G - vh / 2))
    } else {
      viewEl.scrollLeft = Math.max(0, Math.min(maxL, viewEl.scrollLeft))
      viewEl.scrollTop = Math.max(0, Math.min(maxT, viewEl.scrollTop))
    }
  }, [zoomed, effectiveZoom, stageWidth, layout.width, layout.height, layout.ox, layout.oy, layout.G, scrollBoxHeight])

  const hexPoints = colonyHexPoints(R)
  const focusHexPoints = colonyHexPoints(Math.max(4, R - 4))
  const selectionHexPoints = colonyHexPoints(R + 1.5)
  const progressPath = colonyProgressPath(Math.max(2, R - 2))
  const allLayoutCells = [layout.hub, ...layout.cells]
  const allTasks = isHistorical ? (cellData.get('hub')?.tasks ?? []) : model.tasks

  const hubInfo = cellData.get('hub')
  const leadMember = memberByName.get(LEAD_NAME) ?? null
  const leadRow = overviewByName.get(LEAD_NAME) ?? null
  const leadNeedsAttention = !isHistorical && leadRow?.status === 'needs_attention'
  const leadPresent = !isHistorical || replay.frame.members[LEAD_NAME] !== 'notEnlisted'
  const hubLayout = colonyHubLayout(R, {
    done: hubInfo.done,
    total: hubInfo.total,
    needsAttention: leadNeedsAttention,
    leadLabel: hubInfo.title,
    fullProgressText: t('colony.cardProgress', { done: hubInfo.done, n: hubInfo.total }),
    needsText: t('colony.needsYou'),
  })

  const positions = new Map()
  const drawnAntsByName = new Map()
  const hubQueenPos = {
    x: layout.hub.x + hubLayout.queen.dx,
    y: layout.hub.y + hubLayout.queen.dy,
    pad: hubLayout.queen.pad,
  }
  if (leadPresent) {
    positions.set(LEAD_NAME, hubQueenPos)
    const stateText =
      (!isHistorical ? closedLeadLabel(leadMember, leadRow, detail.swarm?.state, t) : null) ??
      colonyMemberStateText(leadMember, leadRow, true, leadNeedsAttention, t)
    const tip = `@${LEAD_NAME}${stateText ? ` · ${stateText}` : ''}`
    drawnAntsByName.set(LEAD_NAME, {
      name: LEAD_NAME,
      cellId: 'hub',
      geo: layout.hub,
      x: hubQueenPos.x,
      y: hubQueenPos.y,
      size: hubLayout.queen.size,
      width: hubLayout.queen.width,
      height: hubLayout.queen.height,
      pose: antPose(leadMember, leadRow, { closed }),
      markTone: antMarkTone(leadMember, leadRow, { closed }),
      replayState: isHistorical ? replay.frame.members[LEAD_NAME] : undefined,
      showName: false,
      tip,
    })
  }
  for (const name of hubInfo.members) {
    if (!positions.has(name)) positions.set(name, hubQueenPos)
  }

  const cellEntries = layout.cells.map((geo) => {
    const info = cellData.get(geo.id) ?? {
      id: geo.id,
      kind: geo.kind,
      title: geo.id,
      goal: '',
      done: 0,
      total: 0,
      members: [],
      tasks: [],
    }
    const cellMembers = info.members.map((name) => ({
      name,
      state: colonyStateBucket(overviewByName.get(name)),
    }))
    const countText = info.kind === 'state' ? String(info.members.length) : `${info.done}/${info.total}`
    const cellRes = colonyCellLayout(R, cellMembers, info.title, countText, { done: info.done, total: info.total })
    for (const ant of cellRes.ants) {
      const ax = geo.x + ant.dx
      const ay = geo.y + ant.dy
      positions.set(ant.name, { x: ax, y: ay, pad: ant.pad })
      const memberRec = memberByName.get(ant.name)
      const row = overviewByName.get(ant.name)
      const taskTitle = colonyTaskFor(info.tasks, allTasks, ant.name)
      const stateText = colonyMemberStateText(memberRec, row, false, false, t)
      const tip = `@${ant.name}${taskTitle ? ` · ${taskTitle}` : ''}${stateText ? ` · ${stateText}` : ''}`
      drawnAntsByName.set(ant.name, {
        name: ant.name,
        cellId: geo.id,
        geo,
        x: ax,
        y: ay,
        size: ant.size,
        width: ant.width,
        height: ant.height,
        pose: antPose(memberRec, row, { closed }),
        markTone: antMarkTone(memberRec, row, { closed }),
        replayState: isHistorical ? replay.frame.members[ant.name] : undefined,
        showName: cellRes.showNames,
        tip,
      })
    }
    for (const hidden of cellRes.hidden) {
      positions.set(hidden.name, { x: geo.x + hidden.dx, y: geo.y + hidden.dy, pad: hidden.pad })
    }
    return { geo, info, cellRes }
  })
  const cellResById = new Map(cellEntries.map((entry) => [entry.geo.id, entry.cellRes]))

  const orderedDrawnAnts = []
  const nextAntOrder = []
  const seenAntNames = new Set()
  for (const name of colonyAntOrderRef.current) {
    const ant = drawnAntsByName.get(name)
    if (!ant) continue
    seenAntNames.add(name)
    orderedDrawnAnts.push(ant)
    nextAntOrder.push(name)
  }
  for (const [name, ant] of drawnAntsByName) {
    if (seenAntNames.has(name)) continue
    seenAntNames.add(name)
    orderedDrawnAnts.push(ant)
    nextAntOrder.push(name)
  }
  colonyAntOrderRef.current = nextAntOrder

  const selectedGeo = selectedId ? (allLayoutCells.find((geo) => geo.id === selectedId) ?? null) : null
  const selectedCell = selectedGeo ? (cellData.get(selectedGeo.id) ?? null) : null
  const selectedMembers = selectedCell ? new Set(selectedCell.members) : null

  const waitingLinks = []
  if (!isHistorical) {
    const drawnWait = new Set()
    const seenPairs = new Set()
    const allowAll = !selectedCell && layout.cells.length <= 18
    for (const row of detail.overview?.members ?? []) {
      const from = positions.get(row.name)
      if (!from) continue
      for (const target of row.waiting_on ?? []) {
        if (!target || target === row.name) continue
        const to = positions.get(target)
        if (!to) continue
        if (!allowAll && !(selectedMembers && (selectedMembers.has(row.name) || selectedMembers.has(target)))) continue
        const key = `${row.name}->${target}`
        if (seenPairs.has(key)) continue
        seenPairs.add(key)
        const geo = colonyLinkGeometry(from, to, 'wait', drawnWait)
        if (!geo) continue
        waitingLinks.push({ key, ...geo })
      }
    }
  }

  const beams = isHistorical
    ? replay.post
      ? colonyBeamList([replay.post], enlistedRosterAtT, positions, replay.post.seq)
      : []
    : colonyBeamList(messages, roster, positions, activeBeam.beamFrom)

  const onPointerDown = (event) => {
    movedRef.current = false
    if (!zoomed) return
    if (event.button !== undefined && event.button !== 0) return
    const viewEl = scrollRef.current
    if (!viewEl) return
    dragRef.current = {
      id: event.pointerId,
      target: viewEl,
      startX: event.clientX,
      startY: event.clientY,
      origScrollLeft: viewEl.scrollLeft,
      origScrollTop: viewEl.scrollTop,
      moved: false,
      captured: false,
    }
  }
  const onPointerMove = (event) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) return
    if (event.buttons === 0) {
      endDrag(event)
      return
    }
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 5) return
      drag.moved = true
      movedRef.current = true
      drag.target.style.cursor = 'grabbing'
      drag.target.style.userSelect = 'none'
      if (typeof drag.target?.setPointerCapture === 'function') {
        try {
          drag.target.setPointerCapture(drag.id)
          drag.captured = true
        } catch {
          // pointer capture may be unavailable or refused
        }
      }
    }
    drag.target.scrollLeft = drag.origScrollLeft - dx
    drag.target.scrollTop = drag.origScrollTop - dy
  }
  const endDrag = (event) => {
    const drag = dragRef.current
    if (!drag || (event.pointerId !== undefined && drag.id !== event.pointerId)) return
    dragRef.current = null
    if (drag.moved) {
      drag.target.style.cursor = drag.target.getAttribute('data-zoomed') === 'true' ? 'grab' : ''
      drag.target.style.userSelect = ''
    }
    if (drag.captured && typeof drag.target?.releasePointerCapture === 'function') {
      try {
        if (drag.target.hasPointerCapture?.(drag.id) ?? true) {
          drag.target.releasePointerCapture(drag.id)
        }
      } catch {
        // pointer capture may already be released
      }
    }
  }

  const zoomToTarget = (nextZoom, focusPoint = null) => {
    movedRef.current = false
    const { zoom: clamped } = colonyResolveZoom(layout.fitRadius, layout.zmax, nextZoom)
    if (focusPoint) {
      pendingFocusRef.current = focusPoint
    } else if (clamped > 1) {
      const anchor = selectedGeo ?? layout.hub
      pendingFocusRef.current = { u: anchor.ux, v: anchor.uy }
    } else {
      pendingFocusRef.current = null
    }
    setZoom(clamped)
  }

  const toggleCell = (id) => {
    setSelectedId((cur) => (cur === id ? null : id))
  }
  const onCellPointerClick = (geo, event) => {
    event?.stopPropagation?.()
    if (movedRef.current) {
      movedRef.current = false
      return
    }
    if (layout.band === 'tiny') {
      if (canZoom) {
        zoomToTarget(Math.max(effectiveZoom * COLONY_ZOOM_FACTOR, 96 / layout.fitRadius), { u: geo.ux, v: geo.uy })
      }
      return
    }
    if (geo.id === 'hub') {
      if (selectedId !== null) setSelectedId(null)
      return
    }
    toggleCell(geo.id)
  }
  const onAntPointerClick = (name, geo, event) => {
    event?.stopPropagation?.()
    if (event?.detail !== 0 && movedRef.current) {
      movedRef.current = false
      return
    }
    if (layout.band === 'tiny') {
      if (canZoom) {
        zoomToTarget(Math.max(effectiveZoom * COLONY_ZOOM_FACTOR, 96 / layout.fitRadius), { u: geo.ux, v: geo.uy })
      }
      return
    }
    onOpenMember(name)
  }
  const onEmptyMapClick = () => {
    if (movedRef.current) {
      movedRef.current = false
      return
    }
    if (selectedId !== null) setSelectedId(null)
  }
  colonyHandlersRef.current = { onCellPointerClick, onAntPointerClick, onEmptyMapClick }

  const bindColonyBtn = (id) => (el) => {
    if (el) colonyBtnRefs.current.set(id, el)
    else colonyBtnRefs.current.delete(id)
  }
  const onCellBtnFocus = (geo) => {
    setFocusedId(geo.id)
    const viewEl = scrollRef.current
    if (!viewEl || !zoomed) return
    const vw = viewEl.clientWidth || stageWidth
    const vh = viewEl.clientHeight || scrollBoxHeight
    const maxL = Math.max(0, layout.width - vw)
    const maxT = Math.max(0, layout.height - vh)
    if (geo.x - R < viewEl.scrollLeft || geo.x + R > viewEl.scrollLeft + vw) {
      viewEl.scrollLeft = Math.max(0, Math.min(maxL, geo.x - vw / 2))
    }
    if (geo.y - R < viewEl.scrollTop || geo.y + R > viewEl.scrollTop + vh) {
      viewEl.scrollTop = Math.max(0, Math.min(maxT, geo.y - vh / 2))
    }
  }
  const closeColonyCard = () => {
    const id = selectedId
    setSelectedId(null)
    if (id) colonyBtnRefs.current.get(id)?.focus?.()
  }

  const zoomIn = () => zoomToTarget(effectiveZoom * COLONY_ZOOM_FACTOR)
  const zoomOut = () => zoomToTarget(effectiveZoom / COLONY_ZOOM_FACTOR)
  const fitMap = () => zoomToTarget(1)

  const hubSelected = selectedId === 'hub'
  const isReduced = reducedMotion()
  const showTally = layout.cells.length > 18
  const showZoomBar = zoomed || canStepAtFit
  const tallyWorking = showTally ? cellEntries.filter((e) => e.cellRes.urgentState === 'working').length : 0
  const tallyWaiting = showTally ? cellEntries.filter((e) => e.cellRes.urgentState === 'waiting').length : 0
  const tallyDone = showTally
    ? cellEntries.filter((e) => !e.cellRes.urgentState && e.info.total > 0 && e.info.done >= e.info.total).length
    : 0

  const tintFillOf = (kind) => (kind === 'waiting' ? ATTENTION : kind === 'working' ? 'var(--ui-accent)' : 'var(--ui-success)')
  const colonyKey = [
    detail.id,
    language,
    stageWidth,
    effectiveZoom.toFixed(6),
    selectedId ?? '',
    focusedId ?? '',
    isHistorical ? `h:${replay.k}:${replay.animate ? 1 : 0}:${replay.closed ? 1 : 0}` : `live:${closed ? 1 : 0}`,
    isReduced ? 'rm1' : 'rm0',
    `${hubInfo.title}|${hubInfo.done}|${hubInfo.total}|${leadNeedsAttention ? 1 : 0}|${leadPresent ? 1 : 0}`,
    cellEntries
      .map(
        ({ geo, info, cellRes }) =>
          `${geo.id}:${info.kind}:${info.title}:${info.done}/${info.total}:${cellRes.urgentState}:${cellRes.tint?.kind ?? ''}:${info.members.join(',')}`,
      )
      .join(';'),
    orderedDrawnAnts
      .map(
        (a) =>
          `${a.name}@${a.cellId}:${a.x.toFixed(1)},${a.y.toFixed(1)}:${a.size}:${a.pose}:${a.markTone ?? ''}:${a.replayState ?? ''}:${a.tip}`,
      )
      .join(';'),
    waitingLinks.map((l) => `${l.key}:${l.short ? 1 : 0}:${l.d}:${l.arrowD ?? ''}`).join(';'),
    beams
      .map((b) => `${b.key}#${b.seq}:${isHistorical ? replay.animate : b.seq >= activeBeam.liveFrom}:${b.d}`)
      .join(';'),
  ].join('\0')

  const buildColonyMap = (glide) => {
    const viewBox = `0 0 ${layout.width} ${layout.height}`
    const hubTooltip = `${hubInfo.title} · ${t('colony.cardProgress', { done: hubInfo.done, n: hubInfo.total })}${leadNeedsAttention ? ` · ${t('colony.needsYou')}` : ''}`
    const renderHexCell = ({ geo, selected, tint, cursor, fill, fillOpacity, stroke, strokeOpacity, progress, tooltip }) =>
      h(
        'g',
        {
          key: geo.id,
          'data-colony-cell': geo.id,
          'data-selected': selected ? 'true' : undefined,
          'data-colony-tint': tint ? tint.kind : undefined,
          transform: `translate(${geo.x}, ${geo.y})`,
          style: cursor ? { cursor } : undefined,
          onClick: (event) => colonyHandlersRef.current.onCellPointerClick(geo, event),
        },
        h('polygon', {
          points: hexPoints,
          fill,
          fillOpacity,
          stroke,
          strokeWidth: 1,
          strokeOpacity,
        }),
        selected
          ? h('polygon', {
              points: hexPoints,
              fill: 'var(--ui-accent)',
              fillOpacity: 0.09,
              stroke: 'none',
              pointerEvents: 'none',
            })
          : tint
            ? h('polygon', {
                points: hexPoints,
                fill: tintFillOf(tint.kind),
                fillOpacity: tint.opacity,
                stroke: 'none',
                pointerEvents: 'none',
              })
            : null,
        focusedId === geo.id
          ? h('polygon', {
              'data-colony-focus': geo.id,
              points: focusHexPoints,
              fill: 'none',
              stroke: 'var(--portal-text-brand, var(--ui-accent))',
              strokeWidth: 2,
              pointerEvents: 'none',
            })
          : null,
        h('path', {
          d: progressPath,
          pathLength: 1,
          fill: 'none',
          stroke: 'var(--ui-success)',
          strokeWidth: 2.5,
          strokeLinejoin: 'round',
          strokeLinecap: progress.show ? 'round' : 'butt',
          strokeDasharray: progress.show ? `${Math.min(1, progress.ratio).toFixed(3)} 1` : '0 1',
          strokeOpacity: progress.show ? 1 : 0,
          pointerEvents: 'none',
          'data-colony-progress': geo.id,
          'data-progress-ratio': String(progress.ratio),
        }),
        h('title', null, tooltip),
      )
    return h(
      'div',
      {
        'data-colony-map': '',
        'data-colony-band': layout.band,
        'data-colony-radius': String(Number(R.toFixed(2))),
        style: S.colonyMap(layout.width, layout.height),
      },
      h(
        'svg',
        {
          'data-colony-svg': '',
          role: 'img',
          'aria-label': t('colony.mapLabel'),
          viewBox,
          style: S.graphSvg(false),
          onClick: () => colonyHandlersRef.current.onEmptyMapClick(),
        },
        h(
          'defs',
          null,
          h(
            'marker',
            {
              id: waitMarkerId,
              viewBox: '0 0 10 8',
              refX: 1,
              refY: 4,
              markerWidth: 10,
              markerHeight: 8,
              markerUnits: 'userSpaceOnUse',
              orient: 'auto',
            },
            h('polygon', { points: '0,0.2 10,4 0,7.8', fill: ATTENTION }),
          ),
        ),
        renderHexCell({
          geo: layout.hub,
          selected: hubSelected,
          tint: null,
          cursor: layout.band === 'tiny' && canZoom ? 'zoom-in' : undefined,
          fill: COLONY_HUB_TINT,
          fillOpacity: 0.55,
          stroke: hubLayout.mutedBorder ? 'var(--ui-text-secondary)' : 'var(--ui-stroke-primary)',
          strokeOpacity: hubLayout.mutedBorder ? 0.75 : 0.45,
          progress: hubLayout.progress,
          tooltip: hubTooltip,
        }),
        ...cellEntries.map(({ geo, info, cellRes }) => {
          const countPart =
            info.kind === 'state'
              ? String(info.members.length)
              : info.total > 0
                ? t('colony.hubDone', { done: info.done, total: info.total })
                : t('colony.noTasks')
          const memberPart = info.members.length
            ? ` · ${info.members
                .slice(0, 6)
                .map((n) => `@${n}`)
                .join(', ')}${info.members.length > 6 ? ` +${info.members.length - 6}` : ''}`
            : ''
          const tinyStatePart =
            layout.band === 'tiny' && cellRes.tint ? ` · ${t(`colony.state.${cellRes.tint.kind}`)}` : ''
          return renderHexCell({
            geo,
            selected: selectedId === geo.id,
            tint: cellRes.tint,
            cursor: layout.band === 'tiny' ? (canZoom ? 'zoom-in' : undefined) : 'pointer',
            fill: CARD_BG,
            fillOpacity: 0.45,
            stroke: 'var(--ui-stroke-primary)',
            strokeOpacity: 0.45,
            progress: cellRes.progress,
            tooltip: `${info.title} · ${countPart}${memberPart}${tinyStatePart}`,
          })
        }),
        selectedGeo
          ? h('polygon', {
              'data-colony-selection': selectedGeo.id,
              transform: `translate(${selectedGeo.x}, ${selectedGeo.y})`,
              points: selectionHexPoints,
              fill: 'none',
              stroke: 'var(--ui-accent)',
              strokeWidth: 2.5,
              strokeLinejoin: 'round',
              pointerEvents: 'none',
            })
          : null,
        ...waitingLinks.map((link) =>
          link.short
            ? h('path', {
                key: link.key,
                'data-waiting-link': link.key,
                'data-waiting-short': 'true',
                'data-link-from': link.fromStr,
                'data-link-to': link.toStr,
                d: link.arrowD,
                fill: ATTENTION,
                pointerEvents: 'none',
              })
            : h('path', {
                key: link.key,
                'data-waiting-link': link.key,
                'data-link-from': link.fromStr,
                'data-link-to': link.toStr,
                d: link.d,
                fill: 'none',
                stroke: ATTENTION,
                strokeWidth: 1.8,
                strokeDasharray: '4 3.5',
                markerEnd: `url(#${waitMarkerId})`,
                pointerEvents: 'none',
              }),
        ),
        ...beams.map((beam) =>
          h(
            'g',
            {
              key: `${beam.key}#${beam.seq}`,
              'data-beam': beam.key,
              'data-beam-seq': String(beam.seq),
              'data-link-from': beam.fromStr,
              'data-link-to': beam.toStr,
              pointerEvents: 'none',
            },
            h('path', {
              d: beam.d,
              fill: 'none',
              stroke: 'var(--ui-accent)',
              strokeWidth: 2,
              strokeLinecap: 'round',
            }),
            h(CurveTravelDot, {
              pointAt: beam.pointAt,
              mid: beam.mid,
              travelKey: beam.key,
              seq: beam.seq,
              shouldAnimate: isHistorical ? replay.animate : beam.seq >= activeBeam.liveFrom,
              fill: 'var(--ui-accent)',
              dataAttr: 'data-beam-dot',
            }),
          ),
        ),
        h(
          'g',
          { 'data-colony-labels': '', pointerEvents: 'none' },
          h(
            'g',
            { key: 'hub', 'data-colony-label': 'hub', transform: `translate(${layout.hub.x}, ${layout.hub.y})` },
            ...hubLayout.textLines.map((line, idx) =>
              h(
                'text',
                {
                  key: `${line.kind}-${idx}`,
                  x: line.dx.toFixed(1),
                  y: line.dy.toFixed(1),
                  'data-colony-title': line.kind === 'title' ? '' : undefined,
                  'data-colony-count': line.kind !== 'title' ? '' : undefined,
                  style: line.bold ? S.colonySvgTitle(line.fontSize) : S.colonySvgCount(line.fontSize, line.warn),
                },
                line.text,
              ),
            ),
          ),
          ...cellEntries.map(({ geo, cellRes }) =>
            h(
              'g',
              { key: geo.id, 'data-colony-label': geo.id, transform: `translate(${geo.x}, ${geo.y})` },
              ...cellRes.titleLines.map((line, idx) =>
                h(
                  'text',
                  {
                    key: `t-${idx}`,
                    x: line.dx.toFixed(1),
                    y: line.dy.toFixed(1),
                    'data-colony-title': '',
                    style: S.colonySvgTitle(line.fontSize),
                  },
                  line.text,
                ),
              ),
              cellRes.count
                ? h(
                    'text',
                    {
                      key: 'count',
                      x: cellRes.count.dx.toFixed(1),
                      y: cellRes.count.dy.toFixed(1),
                      'data-colony-count': '',
                      style: S.colonySvgCount(cellRes.count.fontSize, false),
                    },
                    cellRes.count.text,
                  )
                : null,
              cellRes.plusN
                ? h(
                    'text',
                    {
                      key: 'plusN',
                      x: cellRes.plusN.dx.toFixed(1),
                      y: cellRes.plusN.textY.toFixed(1),
                      'data-colony-overflow': '',
                      'data-anchor-x': (geo.x + cellRes.plusN.dx).toFixed(1),
                      'data-anchor-y': (geo.y + cellRes.plusN.dy).toFixed(1),
                      style: S.colonySvgCount(cellRes.plusN.fontSize, false),
                    },
                    cellRes.plusN.text,
                  )
                : null,
            ),
          ),
        ),
      ),
      h(
        'div',
        { 'data-colony-ants': '', style: S.colonyAntLayer },
        ...orderedDrawnAnts.map((ant) =>
          h(
            'button',
            {
              key: ant.name,
              type: 'button',
              'data-colony-ant': ant.name,
              'data-colony-ant-cell': ant.cellId,
              'data-replay-state': ant.replayState,
              title: ant.tip,
              'aria-label': ant.tip,
              style: S.colonyAntBtn(ant.x, ant.y, ant.width, ant.height, glide),
              onClick: (event) => colonyHandlersRef.current.onAntPointerClick(ant.name, ant.geo, event),
            },
            h(Ant, { name: ant.name, pose: ant.pose, markTone: ant.markTone, size: ant.size }),
            ant.showName
              ? h('span', { 'data-colony-handle': ant.name, style: S.colonyAntName }, ant.name)
              : null,
          ),
        ),
      ),
    )
  }

  let colonyMapEl
  const prevDraw = colonyDrawRef.current
  if (prevDraw.key === colonyKey && prevDraw.element !== null) {
    colonyMapEl = prevDraw.element
  } else {
    const isFirstDraw = prevDraw.key === null
    const zoomChanged = prevDraw.zoom !== effectiveZoom
    const widthChanged = prevDraw.width !== stageWidth
    const glide = !isFirstDraw && !zoomChanged && !widthChanged && !isReduced
    colonyMapEl = buildColonyMap(glide)
    colonyDrawRef.current = {
      zoom: effectiveZoom,
      width: stageWidth,
      key: colonyKey,
      element: colonyMapEl,
    }
  }

  const zoomInDisabled = effectiveZoom > layout.zmax - 0.001
  const zoomOutDisabled = !zoomed

  return h(
    React.Fragment,
    null,
    isHistorical && replayHasPlanContent(replay.frozen.plan, model, replay.frozen.roster)
      ? h('div', { style: S.replayNote, 'data-replay-plan-note': '' }, t('replay.planNote'))
      : null,
    ' ',
    h(
      'div',
      { 'data-colony-stage': '', style: S.colonyStage, onPointerUp: endDrag, onPointerCancel: endDrag },
      showTally || showZoomBar
        ? h(
            'div',
            { style: S.colonyTopBar },
            showTally
              ? h(
                  'div',
                  { 'data-colony-tally': '', style: S.colonyTally },
                  h('span', { style: S.graphInlineItem }, h('strong', null, t('colony.tally.threads', { n: layout.cells.length }))),
                  ...[
                    ['working', tallyWorking, t('colony.tally.working', { n: tallyWorking })],
                    ['waiting', tallyWaiting, t('colony.tally.waiting', { n: tallyWaiting })],
                    ['done', tallyDone, t('colony.tally.done', { n: tallyDone })],
                  ].map(([kind, count, label]) =>
                    count > 0
                      ? h(
                          'span',
                          { key: kind, style: S.graphInlineItem },
                          h('i', { style: S.colonyTallyDot(kind), 'aria-hidden': 'true' }),
                          label,
                        )
                      : null,
                  ),
                )
              : null,
            showZoomBar
              ? h(
                  'div',
                  { role: 'group', 'aria-label': t('colony.zoomGroup'), 'data-colony-zoom': '', style: S.colonyZoomBar },
                  ...[
                    ['out', t('colony.zoomOut'), t('colony.zoomOut'), zoomOutDisabled, false, zoomOut],
                    ['in', t('colony.zoomIn'), t('colony.zoomIn'), zoomInDisabled, true, zoomIn],
                    ['fit', t('colony.fit'), t('colony.fitWhole'), zoomOutDisabled, true, fitMap],
                  ].map(([kind, label, tipLabel, disabled, bordered, onClick]) => {
                    const isFit = kind === 'fit'
                    return h(
                      Tip,
                      { key: kind, label: tipLabel },
                      h(
                        'button',
                        {
                          type: 'button',
                          disabled,
                          'aria-label': tipLabel,
                          style: S.colonyZoomBtn(bordered, disabled, isFit),
                          onClick,
                        },
                        ...(isFit ? [label] : [h(GraphIcon, { kind }), h('span', { style: S.srOnly }, label)]),
                      ),
                    )
                  }),
                )
              : null,
          )
        : null,
      h(
        'div',
        {
          ref: scrollRef,
          'data-colony-scroll': '',
          'data-zoomed': zoomed ? 'true' : 'false',
          style: S.colonyScroll(zoomed, scrollBoxHeight),
          onPointerDown,
          onPointerMove,
        },
        colonyMapEl,
      ),
      h(
        'div',
        { style: S.srOnly },
        ...allLayoutCells.map((geo) => {
          const info = cellData.get(geo.id)
          const cellRes = cellResById.get(geo.id)
          const baseLabel = info ? `${info.title} (${info.done}/${info.total})` : geo.id
          const label =
            layout.band === 'tiny' && cellRes?.tint ? `${baseLabel} · ${t(`colony.state.${cellRes.tint.kind}`)}` : baseLabel
          return h(
            'button',
            {
              key: geo.id,
              ref: bindColonyBtn(geo.id),
              type: 'button',
              'data-colony-cell-btn': geo.id,
              'aria-pressed': selectedId === geo.id ? 'true' : 'false',
              onFocus: () => onCellBtnFocus(geo),
              onBlur: () => setFocusedId((cur) => (cur === geo.id ? null : cur)),
              onClick: () => toggleCell(geo.id),
            },
            label,
          )
        }),
      ),
    ),
    ' ',
    h(ColonyLegend, { tiny: layout.band === 'tiny', t }),
    captionEl ? ' ' : null,
    captionEl,
    ' ',
    selectedCell
      ? h(ColonyCard, {
          cell: selectedCell,
          memberByName,
          overviewByName,
          allTasks,
          messages: isHistorical ? null : detail.messages,
          isHistorical,
          closed,
          onOpenMember,
          onClose: closeColonyCard,
          t,
        })
      : null,
  )
}

function GraphSwarm({ detail, stageWidth }) {
  const { app, state, language, t } = useBoard()
  const replayFrameRef = useRef({ frozen: null, frame: null })
  const beamRef = useRef(null)
  const mentionsSlotsRef = useRef([])
  const replayTravelRef = useRef(true)

  const [view, setView] = useState('colony')
  const [hideInactive, setHideInactive] = useState(false)
  const [expandAll, setExpandAll] = useState(false)
  const [colonyState, setColonyState] = useState({ zoom: 1, selectedId: null })
  const [speed, setSpeed] = useState(1)
  const [pacing, setPacing] = useState('even')
  const [replay, setReplay] = useState(LIVE_REPLAY)
  const speedRef = useRef(speed)
  speedRef.current = speed
  const pacingRef = useRef(pacing)
  pacingRef.current = pacing
  const onScreen = paneOnScreen(state)
  const replayStepDelay = (posts, k) =>
    replayDelay(k > 0 ? posts[k - 1] : null, posts[k], { pacing: pacingRef.current, speed: speedRef.current })

  useEffect(() => {
    if (replay.mode !== 'historical' || !replay.playing || !replay.frozen) return undefined
    if (!onScreen) {
      setReplay((cur) => (cur.playing ? { ...cur, playing: false } : cur))
      return undefined
    }
    const { frozen } = replay
    const posts = frozen.posts
    let currentK = replay.k
    if (currentK >= posts.length) {
      setReplay((cur) => (cur.playing ? { ...cur, playing: false } : cur))
      return undefined
    }
    let cancelled = false
    let cancelTimer = null
    const schedule = () => {
      if (cancelled || currentK >= posts.length) return
      const delay = replayStepDelay(posts, currentK)
      replayTravelRef.current = delay >= REPLAY_TRAVEL_MS
      cancelTimer = app.after(() => {
        cancelTimer = null
        if (cancelled) return
        currentK += 1
        if (currentK >= posts.length) {
          setReplay((cur) =>
            cur.mode === 'historical' && cur.frozen === frozen ? { ...cur, k: posts.length, playing: false } : cur,
          )
          return
        }
        schedule()
        setReplay((cur) => (cur.mode === 'historical' && cur.frozen === frozen ? { ...cur, k: currentK } : cur))
      }, delay)
    }
    schedule()
    return () => {
      cancelled = true
      cancelTimer?.()
    }
  }, [replay.mode, replay.playing, replay.frozen, onScreen])

  useEffect(() => {
    if (!historyComplete(detail, app.store.get().history)) {
      app.loadFullHistory(detail.id)
    }
  }, [detail.id])

  const hist = state.history?.id === detail.id ? state.history : null
  const isHistoryComplete = historyComplete(detail, hist)
  const historyStopped = !isHistoryComplete ? (hist?.stopped ?? null) : null
  const messages = boardMessages(detail, state.history)
  const latestSeq = messages.at(-1)?.seq ?? 0
  if (beamRef.current === null || latestSeq < beamRef.current.seenSeq) {
    beamRef.current = { seenSeq: latestSeq, beamFrom: latestSeq, liveFrom: Infinity }
  } else if (latestSeq > beamRef.current.seenSeq) {
    const firstNew = messages.find((m) => m.seq > beamRef.current.seenSeq)?.seq ?? latestSeq
    beamRef.current = { seenSeq: latestSeq, beamFrom: firstNew, liveFrom: firstNew }
  }
  const activeBeam = beamRef.current

  const isHistorical = replay.mode === 'historical' && replay.frozen !== null
  const replayOffReason = isHistorical
    ? null
    : !isHistoryComplete
      ? historyStopped == null
        ? 'loading'
        : 'partial'
      : messages.length === 0
        ? 'empty'
        : null
  const replayOff = replayOffReason !== null
  const replayOffText =
    replayOffReason === 'loading'
      ? t('replay.offLoading')
      : replayOffReason === 'partial'
        ? t('replay.offPartial')
        : replayOffReason === 'empty'
          ? t('replay.offEmpty')
          : null

  let replayFrame = null
  if (isHistorical) {
    const prev = replayFrameRef.current
    if (prev.frozen === replay.frozen && prev.frame?.k === replay.k) {
      replayFrame = prev.frame
    } else {
      const prevStep = prev.frozen === replay.frozen && prev.frame?.k === replay.k - 1 ? prev.frame : null
      replayFrame = replayStateAt(replay.frozen, replay.k, replay.checkpoints, prevStep)
      replayFrameRef.current = { frozen: replay.frozen, frame: replayFrame }
    }
  } else if (replayFrameRef.current.frame !== null) {
    replayFrameRef.current = { frozen: null, frame: null }
  }

  let activeColony
  let enlistedRosterAtT = null
  if (isHistorical) {
    const { frozen } = replay
    const frameRoster = replayFrameRoster(frozen, replayFrame)
    const frameRows = frozen.roster.map((m, index) => {
      const st = replayFrame.members[m.name] ?? 'resting'
      const mLower = m.name.toLowerCase()
      const status =
        st === 'working'
          ? 'working'
          : st === 'done' || st === 'retired'
            ? 'done'
            : st === 'resting' && replayFrameHadRun(replayFrame, mLower)
              ? 'idle'
              : 'queued'
      const lastPost = replayFrameLatestPost(replayFrame, frozen.posts, mLower)
      return {
        name: m.name,
        role: m.role,
        run_state: frameRoster[index].run_state,
        status,
        replay_state: st,
        rule: '',
        unread_mentions: 0,
        last_post_seq: lastPost ? lastPost.seq : null,
        waiting_on: [],
        last_post_preview: lastPost ? String(lastPost.text ?? '').slice(0, 120) : null,
      }
    })
    const frameDetail = {
      ...frozen.detail,
      plan: frozen.plan,
      members: frameRoster,
      overview: { ...(frozen.detail.overview ?? {}), members: frameRows },
    }
    activeColony = colonyBuildModel(frameDetail, t)
    const enlistedSet = new Set(frozen.roster.filter((m) => replayFrame.members[m.name] !== 'notEnlisted').map((m) => m.name))
    enlistedRosterAtT = frameRoster.filter((m) => enlistedSet.has(m.name))
    const taskCounted = (task) => !task.owner || enlistedSet.has(task.owner)
    for (const cell of activeColony.cellData.values()) {
      const filtered = cell.members.filter((name) => enlistedSet.has(name))
      cell.members = filtered
      cell.tasks = cell.tasks.filter(taskCounted)
      if (cell.kind === 'state') {
        cell.total = filtered.length
        cell.done = cell.id === 'done' ? filtered.length : 0
      } else {
        cell.total = cell.tasks.length
        cell.done = cell.tasks.filter((task) => task.status === 'done').length
      }
    }
  } else {
    activeColony = colonyBuildModel(detail, t)
  }

  const { roster, memberByName, threadIds } = activeColony
  const layout = colonyLayout(threadIds, stageWidth, colonyState.zoom)
  const effectiveZoom = layout.zoom
  const setZoom = (value) => setColonyState((cur) => (value === cur.zoom ? cur : { ...cur, zoom: value }))

  useLayoutEffect(() => {
    if (Math.abs(effectiveZoom - colonyState.zoom) > 1e-6) {
      setZoom(effectiveZoom)
    }
  }, [effectiveZoom, colonyState.zoom])

  const currentReplayPost = isHistorical && replay.k >= 1 ? replay.frozen.posts[replay.k - 1] : null
  const replayAnimate = !reducedMotion() && (!replay.playing || replayTravelRef.current)

  const postCount = isHistoryComplete ? messages.length : (detail.headSeq ?? messages.length)
  const elapsedMin = colonyElapsedMinutes(detail, messages, isHistoryComplete)
  const replayTotal = isHistorical ? replay.frozen.posts.length : messages.length
  const replayK = isHistorical ? replay.k : replayTotal
  const replayPositionText = isHistorical
    ? currentReplayPost
      ? t('replay.position', {
          k: replay.k,
          n: replayTotal,
          seq: currentReplayPost.seq,
          time: formatClock(currentReplayPost.created_at, language),
          minutes: colonyElapsedMinutes(replay.frozen.detail, [replay.frozen.posts[0], currentReplayPost], true),
        })
      : t('replay.positionEmpty', { n: replayTotal })
    : `${t('graph.posts', { n: postCount })} ${t('graph.inMinutes', { minutes: elapsedMin })}`

  const buildFrozen = () => {
    const frozen = {
      posts: messages,
      roster,
      runs: detail.runs ?? [],
      plan: detail.plan,
      swarm: detail.swarm,
      detail,
    }
    frozen.runsByLower = replayRunsByLower(frozen)
    frozen.closeSeq = acceptedCloseOf(frozen.swarm?.state, frozen.posts)?.seq ?? null
    return { frozen, checkpoints: replayCheckpoints(frozen) }
  }
  const freezeFrom = (cur) =>
    cur.mode === 'historical' && cur.frozen ? { frozen: cur.frozen, checkpoints: cur.checkpoints } : buildFrozen()

  const onReplayStart = () => {
    if (replayOff) return
    setReplay((cur) => ({ mode: 'historical', k: 0, playing: false, ...freezeFrom(cur) }))
  }
  const onReplayBack = () => {
    if (replayOff) return
    setReplay((cur) => {
      const { frozen, checkpoints } = freezeFrom(cur)
      const nextK = Math.max(0, (cur.mode === 'historical' ? cur.k : frozen.posts.length) - 1)
      return { mode: 'historical', k: nextK, playing: false, frozen, checkpoints }
    })
  }
  const onReplayForward = () => {
    if (replayOff) return
    setReplay((cur) =>
      cur.mode !== 'historical' || !cur.frozen || cur.k >= cur.frozen.posts.length
        ? cur
        : { ...cur, k: Math.min(cur.frozen.posts.length, cur.k + 1), playing: false },
    )
  }
  const onReplayTogglePlay = () => {
    if (replayOff) return
    setReplay((cur) => {
      if (cur.mode === 'historical' && cur.playing) return { ...cur, playing: false }
      const { frozen, checkpoints } = freezeFrom(cur)
      const startK = cur.mode !== 'historical' || cur.k >= frozen.posts.length ? 0 : cur.k
      if (startK < frozen.posts.length) {
        replayTravelRef.current = replayStepDelay(frozen.posts, startK) >= REPLAY_TRAVEL_MS
      }
      return { mode: 'historical', k: startK, playing: startK < frozen.posts.length, frozen, checkpoints }
    })
  }
  const onReplaySlider = (event) => {
    if (replayOff) return
    const raw = Number(event.target.value)
    setReplay((cur) => {
      const { frozen, checkpoints } = freezeFrom(cur)
      const nextK = Math.max(0, Math.min(frozen.posts.length, Number.isFinite(raw) ? Math.trunc(raw) : 0))
      return { mode: 'historical', k: nextK, playing: false, frozen, checkpoints }
    })
  }
  const onReplayLive = () => {
    setReplay((cur) => (cur.mode === 'live' ? cur : LIVE_REPLAY))
  }
  const onSpeedChange = (next) => {
    if (!Number.isFinite(next) || next <= 0) return
    speedRef.current = next
    setSpeed(next)
  }
  const onPacingChange = (next) => {
    const valid = next === 'real' ? 'real' : 'even'
    pacingRef.current = valid
    setPacing(valid)
  }

  const openColonyMember = (name) => {
    app.store.set({ tab: 'members', focusMember: name })
  }
  const onMentionsNodeClick = (name) => {
    const entry = memberByName.get(name)
    if (mentionsIsLead(entry ?? { name }) && app.canOpenSession() && detail.swarm?.lead_session_id) {
      app.openLead(detail.swarm.lead_session_id)
      return
    }
    app.store.set({ tab: 'members', focusMember: name })
  }
  const setSelectedId = (next) =>
    setColonyState((cur) => {
      const value = typeof next === 'function' ? next(cur.selectedId) : next
      return value === cur.selectedId ? cur : { ...cur, selectedId: value }
    })

  const replayTransportEl = h(ReplayTransport, {
    isLive: !isHistorical,
    playing: isHistorical && replay.playing,
    replayOff,
    offReasonText: replayOffText,
    k: replayK,
    total: replayTotal,
    valueText: replayPositionText,
    onStart: onReplayStart,
    onBack: onReplayBack,
    onTogglePlay: onReplayTogglePlay,
    onForward: onReplayForward,
    onSlider: onReplaySlider,
    onLive: onReplayLive,
    t,
  })

  const replayOptionsEl = h(ReplayOptions, {
    speed,
    pacing,
    onSpeed: onSpeedChange,
    onPacing: onPacingChange,
    t,
  })

  const replaySystemKind = !currentReplayPost
    ? null
    : replay.frozen?.closeSeq != null && currentReplayPost.seq === replay.frozen.closeSeq
      ? 'close'
      : currentReplayPost.author === 'system'
        ? 'system'
        : null
  const replayCaptionEl = currentReplayPost
    ? h(ReplayCaption, {
        post: currentReplayPost,
        swarmId: detail.id,
        language,
        onOpenPost: app.showPost,
        systemKind: replaySystemKind,
        t,
      })
    : null

  const graphHeader = h(
    'div',
    { style: S.mentionsHeader },
    h(
      'div',
      {
        style: S.graphSummary,
        'data-graph-summary': '',
        'data-replay-position': isHistorical ? String(replay.k) : undefined,
      },
      isHistorical
        ? replayPositionText
        : [
            h('strong', { key: 'posts', style: S.graphSummaryStrong }, t('graph.posts', { n: postCount })),
            ' ',
            t('graph.inMinutes', { minutes: elapsedMin }),
          ],
    ),
    ' ',
    h(
      'div',
      { role: 'group', 'aria-label': t('graph.views'), style: S.mentionsSegmentGroup },
      ...[
        ['colony', t('graph.view.colony')],
        ['mentions', t('graph.view.mentions')],
      ].flatMap(([id, label], index) => [
        index > 0 ? ' ' : null,
        h(
          'button',
          {
            key: id,
            type: 'button',
            'data-graph-view': id,
            'aria-pressed': view === id ? 'true' : 'false',
            style: S.mentionsSegment(view === id),
            onClick: () => setView(id),
          },
          label,
        ),
      ]),
    ),
  )

  const replayClosed = isHistorical && isReplayFrameClosed(replay.frozen, replay.k, currentReplayPost)
  const replayProp = isHistorical
    ? {
        k: replay.k,
        frozen: replay.frozen,
        checkpoints: replay.checkpoints,
        frame: replayFrame,
        post: currentReplayPost,
        animate: replayAnimate,
        closed: replayClosed,
      }
    : null

  return h(
    React.Fragment,
    null,
    replayTransportEl,
    ' ',
    graphHeader,
    ' ',
    replayOptionsEl,
    ' ',
    view === 'mentions'
      ? h(MentionsView, {
          detail,
          messages,
          roster: isHistorical ? enlistedRosterAtT : roster,
          memberByName: isHistorical ? new Map(enlistedRosterAtT.map((m) => [m.name, m])) : memberByName,
          stageWidth,
          slotsRef: mentionsSlotsRef,
          hideInactive,
          setHideInactive,
          expandAll,
          setExpandAll,
          isHistoryComplete,
          historyStopped,
          onReload: app.loadFullHistory,
          onNodeClick: onMentionsNodeClick,
          replay: replayProp,
          t,
        })
      : h(ColonyView, {
          detail,
          messages,
          activeColony,
          layout,
          enlistedRosterAtT,
          stageWidth,
          language,
          selectedId: colonyState.selectedId,
          setZoom,
          setSelectedId,
          activeBeam,
          replay: replayProp,
          captionEl: replayCaptionEl,
          onOpenMember: openColonyMember,
          t,
        }),
    view === 'mentions' && replayCaptionEl ? ' ' : null,
    view === 'mentions' ? replayCaptionEl : null,
  )
}

function GraphTab({ detail }) {
  const stageRef = useRef(null)
  const [stageWidth, setStageWidth] = useState(380)

  useEffect(() => {
    const el = stageRef.current
    if (!el) return undefined
    const measure = (width) => {
      const next = Math.round(Number(width) || 0)
      if (next > 0) setStageWidth((prev) => (prev === next ? prev : next))
    }
    measure(el.clientWidth || el.getBoundingClientRect?.().width)
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width ?? el.clientWidth
      measure(width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return h(
    'div',
    { ref: stageRef, style: S.graphRoot, 'data-graph-tab': '' },
    h(GraphSwarm, { key: detail.id, detail, stageWidth }),
  )
}
